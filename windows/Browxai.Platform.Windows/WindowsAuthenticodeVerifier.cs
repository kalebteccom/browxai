#nullable enable

using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using Browxai.Core;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

public enum AuthenticodeTrustOutcome
{
    Verified,
    Revoked,
    RevocationCheckIncomplete,
    SignatureNotChecked,
    UnsignedOrInvalid,
}

public sealed record AuthenticodeVerificationResult(
    AuthenticodeTrustOutcome Outcome,
    DesktopAppSigner Signer,
    int HResult,
    bool UsedCatalog = false,
    string? DisplayName = null);

/// <summary>
/// Single-handle, TOCTOU-free Windows Authenticode verifier and PE version-info reader
/// (RFC 0028 W2d security items 1, 2, and delta items 2, 3, 4, 5):
/// - Opens the target executable ONCE with <c>CreateFileW(GENERIC_READ, FILE_SHARE_READ)</c>
///   (blocking all writers while verifying).
/// - Reads <c>FileDescription</c>/<c>ProductName</c> via <see cref="PeVersionInfoReader"/> from
///   that exact locked handle (zero path-based <c>FileVersionInfo.GetVersionInfo</c>).
/// - Passes that exact open handle as <c>hFile</c> / <c>hMemberFile</c> to <c>WinVerifyTrust</c>
///   with <c>WTD_REVOKE_WHOLECHAIN</c> + <c>WTD_CACHE_ONLY_URL_RETRIEVAL</c> (zero network I/O).
/// - Resolves catalog-signed Windows binaries (such as <c>System32\notepad.exe</c>) via
///   <c>CryptCATAdminAcquireContext2</c> + <c>CryptCATAdminCalcHashFromFileHandle2</c> +
///   <c>CryptCATAdminEnumCatalogFromHash</c> + <c>WINTRUST_CATALOG_INFO</c> on the same open handle.
/// - Inspects <c>WTHelperProvDataFromStateData</c> -&gt; <c>WTHelperGetProvSignerFromChain</c> -&gt;
///   <c>pChainContext-&gt;TrustStatus.dwErrorStatus</c> BEFORE <c>WTD_STATEACTION_CLOSE</c> so
///   revoked certs map to <see cref="DesktopAppSigner.Revoked"/> and untrusted-root / expired /
///   bad-digest chain errors ALWAYS take precedence over cache-only revocation-incomplete errors.
/// - Extracts the signer certificate directly from the still-open verified trust state via
///   <c>WTHelperGetProvCertFromChain</c> -&gt; <c>CertGetNameStringW</c> (zero <c>CryptQueryObject</c>).
/// - Maps cold-cache revocation errors (<c>CERT_E_REVOCATION_FAILURE</c>,
///   <c>CRYPT_E_NO_REVOCATION_CHECK</c>, <c>CRYPT_E_REVOCATION_OFFLINE</c>) with an otherwise valid
///   chain honestly to <see cref="DesktopAppSigner.RevocationIncomplete"/> (never verified signer line).
///
/// Security boundary: the verified signer line and display name prove the signer and metadata of
/// the bytes at that path at verification time, NOT what the daemon later launches.
/// </summary>
public static class WindowsAuthenticodeVerifier
{
    public const int ErrorSuccess = 0;
    public const int TrustENoSignature = unchecked((int)0x800B0100);
    public const int CertERevoked = unchecked((int)0x800B010C);
    public const int CertERevocationFailure = unchecked((int)0x800B010E);
    public const int TrustEBadDigest = unchecked((int)0x80096010);
    public const int CryptENoRevocationCheck = unchecked((int)0x80092012);
    public const int CryptERevocationOffline = unchecked((int)0x80092013);

    public const uint CertTrustIsNotTimeValid = 0x00000001;
    public const uint CertTrustIsRevoked = 0x00000004;
    public const uint CertTrustIsNotSignatureValid = 0x00000008;
    public const uint CertTrustIsUntrustedRoot = 0x00000020;
    public const uint CertTrustRevocationStatusUnknown = 0x00000040;
    public const uint CertTrustIsPartialChain = 0x00010000;
    public const uint CertTrustIsOfflineRevocation = 0x01000000;
    private const uint RevocationIncompleteOnlyMask =
        CertTrustRevocationStatusUnknown | CertTrustIsOfflineRevocation;

    private const uint GenericRead = 0x80000000;
    private const uint FileShareRead = 0x00000001;
    private const uint OpenExisting = 3;
    private const uint FileAttributeDirectory = 0x00000010;
    private const uint FileAttributeNormal = 0x00000080;
    private const uint FileAttributeReparsePoint = 0x00000400;
    private const uint FileFlagOpenReparsePoint = 0x00200000;
    private const uint FileNameNormalized = 0x0;
    private const uint VolumeNameDos = 0x0;
    private const uint FileBegin = 0;

    private const uint WtdUiNone = 2;
    private const uint WtdRevokeWholeChain = 1;
    private const uint WtdChoiceFile = 1;
    private const uint WtdChoiceCatalog = 2;
    private const uint WtdStateActionVerify = 1;
    private const uint WtdStateActionClose = 2;
    private const uint WtdCacheOnlyUrlRetrieval = 0x00001000;

    private const uint CertNameSimpleDisplayType = 4;

    private static readonly Guid WinTrustActionGenericVerifyV2 = new("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
    private static readonly Guid DriverActionVerify = new("F750E6C3-38EE-11D1-85E5-00C04FC295EE");

    /// <summary>
    /// Pure classifier mapping a <c>WinVerifyTrust</c> HRESULT, certificate chain trust error mask,
    /// signer error, and catalog-lookup status into a fail-closed <see cref="AuthenticodeTrustOutcome"/>.
    /// Revoked takes top precedence; untrusted-root / expired / bad-signature / partial-chain errors
    /// ALWAYS take precedence over cache-only revocation-incomplete errors.
    /// </summary>
    public static AuthenticodeTrustOutcome ClassifyTrustStatus(
        int hresult,
        bool catalogResolutionFailed = false,
        uint chainErrorStatus = 0,
        int signerError = 0)
    {
        if (hresult == CertERevoked
            || signerError == CertERevoked
            || (chainErrorStatus & CertTrustIsRevoked) != 0)
        {
            return AuthenticodeTrustOutcome.Revoked;
        }

        // Untrusted-root, partial-chain, expired, or any non-revocation chain error ALWAYS wins
        // before classifying a revocation error as RevocationCheckIncomplete!
        if ((chainErrorStatus & ~RevocationIncompleteOnlyMask) != 0)
        {
            return AuthenticodeTrustOutcome.UnsignedOrInvalid;
        }

        if (signerError != 0
            && signerError is not (CertERevocationFailure or CryptENoRevocationCheck or CryptERevocationOffline))
        {
            return AuthenticodeTrustOutcome.UnsignedOrInvalid;
        }

        if (hresult == ErrorSuccess)
        {
            return chainErrorStatus == 0
                ? AuthenticodeTrustOutcome.Verified
                : AuthenticodeTrustOutcome.RevocationCheckIncomplete;
        }

        if (hresult is CertERevocationFailure or CryptENoRevocationCheck or CryptERevocationOffline)
        {
            return AuthenticodeTrustOutcome.RevocationCheckIncomplete;
        }

        if (catalogResolutionFailed)
        {
            return AuthenticodeTrustOutcome.SignatureNotChecked;
        }

        return AuthenticodeTrustOutcome.UnsignedOrInvalid;
    }

    /// <summary>
    /// Returns true only for accepted SHA-256+ catalog hash algorithm identifiers.
    /// Legacy SHA-1, MD5, null, empty, and unknown values are rejected fail-closed.
    /// </summary>
    public static bool IsAcceptedCatalogHashAlgorithm(string? hashAlgorithm)
    {
        if (string.IsNullOrWhiteSpace(hashAlgorithm))
        {
            return false;
        }
        return string.Equals(hashAlgorithm, "SHA256", StringComparison.OrdinalIgnoreCase)
            || string.Equals(hashAlgorithm, "SHA384", StringComparison.OrdinalIgnoreCase)
            || string.Equals(hashAlgorithm, "SHA512", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// Verify the Authenticode signature of <paramref name="canonicalExecutablePath"/> using
    /// a single <c>FILE_SHARE_READ</c> handle and extract the verified signer certificate
    /// directly from <c>WTHelper*</c> trust state.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static AuthenticodeVerificationResult VerifyFile(string canonicalExecutablePath) =>
        VerifyFileInternal(canonicalExecutablePath, onHandleLockedBeforeVerify: null);

    [SupportedOSPlatform("windows")]
    internal static AuthenticodeVerificationResult VerifyFileInternal(
        string canonicalExecutablePath,
        Action<SafeFileHandle>? onHandleLockedBeforeVerify)
    {
        if (!OperatingSystem.IsWindows() || string.IsNullOrWhiteSpace(canonicalExecutablePath))
        {
            return new AuthenticodeVerificationResult(
                AuthenticodeTrustOutcome.SignatureNotChecked,
                DesktopAppSigner.SignatureNotChecked,
                unchecked((int)0x80004001));
        }

        // Open ONCE with GENERIC_READ, FILE_SHARE_READ ONLY (blocks concurrent writers while verifying),
        // and FILE_FLAG_OPEN_REPARSE_POINT so symlinks/reparse points cannot be traversed silently.
        using var fileHandle = CreateFileW(
            canonicalExecutablePath,
            GenericRead,
            FileShareRead,
            IntPtr.Zero,
            OpenExisting,
            FileAttributeNormal | FileFlagOpenReparsePoint,
            IntPtr.Zero);

        if (fileHandle.IsInvalid)
        {
            return new AuthenticodeVerificationResult(
                AuthenticodeTrustOutcome.SignatureNotChecked,
                DesktopAppSigner.SignatureNotChecked,
                Marshal.GetHRForLastWin32Error());
        }

        // Verify the locked handle is a regular non-reparse file AND still resolves to canonicalExecutablePath.
        if (!WindowsSecurityPrimitives.NativeMethods.GetFileInformationByHandle(
                fileHandle.DangerousGetHandle(),
                out var fileInfo)
            || (fileInfo.dwFileAttributes & FileAttributeReparsePoint) != 0
            || (fileInfo.dwFileAttributes & FileAttributeDirectory) != 0)
        {
            return new AuthenticodeVerificationResult(
                AuthenticodeTrustOutcome.SignatureNotChecked,
                DesktopAppSigner.SignatureNotChecked,
                unchecked((int)0x80070005));
        }

        var expectedCanonical = OperatorChannelProtocol.CanonicalizeWindowsPath(canonicalExecutablePath)
            ?? canonicalExecutablePath;
        if (!HandleMatchesCanonicalPath(fileHandle, expectedCanonical))
        {
            return new AuthenticodeVerificationResult(
                AuthenticodeTrustOutcome.SignatureNotChecked,
                DesktopAppSigner.SignatureNotChecked,
                unchecked((int)0x80070005));
        }

        onHandleLockedBeforeVerify?.Invoke(fileHandle);

        // Read PE VS_VERSION_INFO display name directly from the same locked FILE_SHARE_READ handle
        // via RandomAccess.Read (no path re-open, no FileVersionInfo.GetVersionInfo TOCTOU).
        var displayName = PeVersionInfoReader.TryReadDisplayName(fileHandle);

        // 1. Try embedded PE signature directly on the open file handle.
        var embedded = VerifyEmbeddedSignatureOnHandle(canonicalExecutablePath, fileHandle);
        if (embedded.Outcome != AuthenticodeTrustOutcome.UnsignedOrInvalid || embedded.HResult != TrustENoSignature)
        {
            return embedded with { DisplayName = displayName };
        }

        // 2. Embedded signature absent: rewind handle to byte 0 and resolve Windows catalog signature
        //    on the exact same open handle (SHA-256 only; legacy SHA-1 catalog fallback removed).
        _ = SetFilePointerEx(fileHandle.DangerousGetHandle(), 0, IntPtr.Zero, FileBegin);
        return VerifyCatalogSignatureOnHandle(canonicalExecutablePath, fileHandle, hashAlgorithm: "SHA256") with
        {
            DisplayName = displayName,
        };
    }

    [SupportedOSPlatform("windows")]
    private static bool HandleMatchesCanonicalPath(SafeFileHandle fileHandle, string expectedCanonicalPath)
    {
        var required = GetFinalPathNameByHandleW(
            fileHandle.DangerousGetHandle(),
            null,
            0,
            FileNameNormalized | VolumeNameDos);
        if (required == 0 || required > 32_768)
        {
            return false;
        }
        var buffer = new char[required];
        var written = GetFinalPathNameByHandleW(
            fileHandle.DangerousGetHandle(),
            buffer,
            (uint)buffer.Length,
            FileNameNormalized | VolumeNameDos);
        if (written == 0 || written >= buffer.Length)
        {
            return false;
        }
        var finalRaw = new string(buffer, 0, (int)written);
        var normalized = WindowsPathResolver.NormalizeKernelFinalPath(finalRaw, traversedReparsePoint: false);
        return normalized.Ok
            && !string.IsNullOrEmpty(normalized.CanonicalPath)
            && string.Equals(normalized.CanonicalPath, expectedCanonicalPath, StringComparison.OrdinalIgnoreCase);
    }

    [SupportedOSPlatform("windows")]
    private static AuthenticodeVerificationResult VerifyEmbeddedSignatureOnHandle(
        string canonicalExecutablePath,
        SafeFileHandle fileHandle)
    {
        var filePathPtr = IntPtr.Zero;
        var fileInfoPtr = IntPtr.Zero;
        var action = WinTrustActionGenericVerifyV2;
        var data = default(WINTRUST_DATA);
        var stateOpened = false;
        try
        {
            filePathPtr = Marshal.StringToCoTaskMemUni(canonicalExecutablePath);
            var fileInfo = new WINTRUST_FILE_INFO
            {
                cbStruct = (uint)Marshal.SizeOf<WINTRUST_FILE_INFO>(),
                pcwszFilePath = filePathPtr,
                hFile = fileHandle.DangerousGetHandle(),
                pgKnownSubject = IntPtr.Zero,
            };
            fileInfoPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf<WINTRUST_FILE_INFO>());
            Marshal.StructureToPtr(fileInfo, fileInfoPtr, fDeleteOld: false);

            data = new WINTRUST_DATA
            {
                cbStruct = (uint)Marshal.SizeOf<WINTRUST_DATA>(),
                pPolicyCallbackData = IntPtr.Zero,
                pSIPClientData = IntPtr.Zero,
                dwUIChoice = WtdUiNone,
                fdwRevocationChecks = WtdRevokeWholeChain,
                dwUnionChoice = WtdChoiceFile,
                pUnion = fileInfoPtr,
                dwStateAction = WtdStateActionVerify,
                hWVTStateData = IntPtr.Zero,
                pwszURLReference = IntPtr.Zero,
                dwProvFlags = WtdCacheOnlyUrlRetrieval,
                dwUIContext = 0,
                pSignatureSettings = IntPtr.Zero,
            };

            var status = WinVerifyTrust(new IntPtr(-1), ref action, ref data);
            stateOpened = data.hWVTStateData != IntPtr.Zero;
            return InterpretVerifiedState(status, data.hWVTStateData, usedCatalog: false, catalogResolutionFailed: false);
        }
        finally
        {
            if (stateOpened)
            {
                data.dwStateAction = WtdStateActionClose;
                _ = WinVerifyTrust(new IntPtr(-1), ref action, ref data);
            }
            if (fileInfoPtr != IntPtr.Zero)
            {
                Marshal.FreeCoTaskMem(fileInfoPtr);
            }
            if (filePathPtr != IntPtr.Zero)
            {
                Marshal.FreeCoTaskMem(filePathPtr);
            }
        }
    }

    [SupportedOSPlatform("windows")]
    private static AuthenticodeVerificationResult VerifyCatalogSignatureOnHandle(
        string canonicalExecutablePath,
        SafeFileHandle fileHandle,
        string hashAlgorithm)
    {
        if (!IsAcceptedCatalogHashAlgorithm(hashAlgorithm))
        {
            return new AuthenticodeVerificationResult(
                AuthenticodeTrustOutcome.SignatureNotChecked,
                DesktopAppSigner.SignatureNotChecked,
                unchecked((int)0x80070057), // E_INVALIDARG
                UsedCatalog: true);
        }

        var catAdmin = IntPtr.Zero;
        var catInfoHandle = IntPtr.Zero;
        var driverAction = DriverActionVerify;
        try
        {
            var acquired = CryptCATAdminAcquireContext2(out catAdmin, ref driverAction, hashAlgorithm, IntPtr.Zero, 0);
            if (!acquired)
            {
                return new AuthenticodeVerificationResult(
                    AuthenticodeTrustOutcome.SignatureNotChecked,
                    DesktopAppSigner.SignatureNotChecked,
                    Marshal.GetHRForLastWin32Error(),
                    UsedCatalog: true);
            }

            uint hashLen = 0;
            _ = CryptCATAdminCalcHashFromFileHandle2(catAdmin, fileHandle.DangerousGetHandle(), ref hashLen, null, 0);
            if (hashLen == 0 || hashLen > 128)
            {
                return new AuthenticodeVerificationResult(
                    AuthenticodeTrustOutcome.SignatureNotChecked,
                    DesktopAppSigner.SignatureNotChecked,
                    Marshal.GetHRForLastWin32Error(),
                    UsedCatalog: true);
            }

            var hashBytes = new byte[hashLen];
            if (!CryptCATAdminCalcHashFromFileHandle2(catAdmin, fileHandle.DangerousGetHandle(), ref hashLen, hashBytes, 0))
            {
                return new AuthenticodeVerificationResult(
                    AuthenticodeTrustOutcome.SignatureNotChecked,
                    DesktopAppSigner.SignatureNotChecked,
                    Marshal.GetHRForLastWin32Error(),
                    UsedCatalog: true);
            }

            var memberTag = Convert.ToHexString(hashBytes, 0, checked((int)hashLen));
            var prevCtx = IntPtr.Zero;
            AuthenticodeVerificationResult? lastResult = null;
            while (true)
            {
                catInfoHandle = CryptCATAdminEnumCatalogFromHash(catAdmin, hashBytes, hashLen, 0, ref prevCtx);
                if (catInfoHandle == IntPtr.Zero)
                {
                    break;
                }

                var catalogInfo = new CATALOG_INFO
                {
                    cbStruct = (uint)Marshal.SizeOf<CATALOG_INFO>(),
                    wszCatalogFile = string.Empty,
                };
                if (!CryptCATCatalogInfoFromContext(catInfoHandle, ref catalogInfo, 0)
                    || string.IsNullOrWhiteSpace(catalogInfo.wszCatalogFile))
                {
                    lastResult = new AuthenticodeVerificationResult(
                        AuthenticodeTrustOutcome.SignatureNotChecked,
                        DesktopAppSigner.SignatureNotChecked,
                        Marshal.GetHRForLastWin32Error(),
                        UsedCatalog: true);
                }
                else
                {
                    _ = SetFilePointerEx(fileHandle.DangerousGetHandle(), 0, IntPtr.Zero, FileBegin);
                    var attempt = VerifyCatalogTrustOnHandle(
                        catAdmin,
                        catalogInfo.wszCatalogFile,
                        memberTag,
                        canonicalExecutablePath,
                        fileHandle,
                        hashBytes,
                        hashLen);
                    if (attempt.Outcome == AuthenticodeTrustOutcome.Verified
                        || attempt.Outcome == AuthenticodeTrustOutcome.RevocationCheckIncomplete)
                    {
                        return attempt;
                    }
                    lastResult = attempt;
                }

                prevCtx = catInfoHandle;
                catInfoHandle = IntPtr.Zero;
            }

            // Note: CryptCATAdminEnumCatalogFromHash always releases the incoming prevCtx when returning
            // NULL at end-of-enumeration, so only an unconsumed catInfoHandle (on early return) is freed in finally.
            if (lastResult is not null)
            {
                return lastResult;
            }

            // Genuine unsigned file: not signed embedded and no matching Windows catalog entry.
            return new AuthenticodeVerificationResult(
                AuthenticodeTrustOutcome.UnsignedOrInvalid,
                DesktopAppSigner.Unsigned,
                TrustENoSignature,
                UsedCatalog: false);
        }
        finally
        {
            if (catAdmin != IntPtr.Zero && catInfoHandle != IntPtr.Zero)
            {
                _ = CryptCATAdminReleaseCatalogContext(catAdmin, catInfoHandle, 0);
            }
            if (catAdmin != IntPtr.Zero)
            {
                _ = CryptCATAdminReleaseContext(catAdmin, 0);
            }
        }
    }

    [SupportedOSPlatform("windows")]
    private static AuthenticodeVerificationResult VerifyCatalogTrustOnHandle(
        IntPtr catAdmin,
        string catalogFilePath,
        string memberTag,
        string memberFilePath,
        SafeFileHandle memberFileHandle,
        byte[] hashBytes,
        uint hashLen)
    {
        var catPathPtr = IntPtr.Zero;
        var memberTagPtr = IntPtr.Zero;
        var memberPathPtr = IntPtr.Zero;
        var hashPtr = IntPtr.Zero;
        var catInfoPtr = IntPtr.Zero;
        var action = WinTrustActionGenericVerifyV2;
        var data = default(WINTRUST_DATA);
        var stateOpened = false;
        try
        {
            catPathPtr = Marshal.StringToCoTaskMemUni(catalogFilePath);
            memberTagPtr = Marshal.StringToCoTaskMemUni(memberTag);
            memberPathPtr = Marshal.StringToCoTaskMemUni(memberFilePath);
            hashPtr = Marshal.AllocCoTaskMem(checked((int)hashLen));
            Marshal.Copy(hashBytes, 0, hashPtr, checked((int)hashLen));

            var wtCatInfo = new WINTRUST_CATALOG_INFO
            {
                cbStruct = (uint)Marshal.SizeOf<WINTRUST_CATALOG_INFO>(),
                dwCatalogVersion = 0,
                pcwszCatalogFilePath = catPathPtr,
                pcwszMemberTag = memberTagPtr,
                pcwszMemberFilePath = memberPathPtr,
                hMemberFile = memberFileHandle.DangerousGetHandle(),
                pbCalculatedFileHash = hashPtr,
                cbCalculatedFileHash = hashLen,
                pcCatalogContext = IntPtr.Zero,
                hCatAdmin = catAdmin,
            };
            catInfoPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf<WINTRUST_CATALOG_INFO>());
            Marshal.StructureToPtr(wtCatInfo, catInfoPtr, fDeleteOld: false);

            data = new WINTRUST_DATA
            {
                cbStruct = (uint)Marshal.SizeOf<WINTRUST_DATA>(),
                pPolicyCallbackData = IntPtr.Zero,
                pSIPClientData = IntPtr.Zero,
                dwUIChoice = WtdUiNone,
                fdwRevocationChecks = WtdRevokeWholeChain,
                dwUnionChoice = WtdChoiceCatalog,
                pUnion = catInfoPtr,
                dwStateAction = WtdStateActionVerify,
                hWVTStateData = IntPtr.Zero,
                pwszURLReference = IntPtr.Zero,
                dwProvFlags = WtdCacheOnlyUrlRetrieval,
                dwUIContext = 0,
                pSignatureSettings = IntPtr.Zero,
            };

            var status = WinVerifyTrust(new IntPtr(-1), ref action, ref data);
            stateOpened = data.hWVTStateData != IntPtr.Zero;
            return InterpretVerifiedState(status, data.hWVTStateData, usedCatalog: true, catalogResolutionFailed: false);
        }
        finally
        {
            if (stateOpened)
            {
                data.dwStateAction = WtdStateActionClose;
                _ = WinVerifyTrust(new IntPtr(-1), ref action, ref data);
            }
            if (catInfoPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(catInfoPtr);
            if (hashPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(hashPtr);
            if (memberPathPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(memberPathPtr);
            if (memberTagPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(memberTagPtr);
            if (catPathPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(catPathPtr);
        }
    }

    [SupportedOSPlatform("windows")]
    private static AuthenticodeVerificationResult InterpretVerifiedState(
        int status,
        IntPtr stateData,
        bool usedCatalog,
        bool catalogResolutionFailed)
    {
        var (hasChainContext, chainErrorStatus, signerError) = ExtractChainDiagnosticsFromState(stateData);
        var outcome = ClassifyTrustStatus(status, catalogResolutionFailed, chainErrorStatus, signerError);

        // Fail closed: never report RevocationCheckIncomplete unless WinVerifyTrust actually produced
        // a signer chain context confirming zero untrusted-root / expiry / signature errors.
        if (outcome == AuthenticodeTrustOutcome.RevocationCheckIncomplete && !hasChainContext)
        {
            outcome = AuthenticodeTrustOutcome.UnsignedOrInvalid;
        }

        switch (outcome)
        {
            case AuthenticodeTrustOutcome.Verified:
            {
                var signer = ExtractSignerFromVerifiedState(stateData);
                if (signer is null)
                {
                    return new AuthenticodeVerificationResult(
                        AuthenticodeTrustOutcome.SignatureNotChecked,
                        DesktopAppSigner.SignatureNotChecked,
                        status,
                        UsedCatalog: usedCatalog);
                }
                return new AuthenticodeVerificationResult(
                    AuthenticodeTrustOutcome.Verified,
                    signer,
                    status,
                    UsedCatalog: usedCatalog);
            }

            case AuthenticodeTrustOutcome.Revoked:
                return new AuthenticodeVerificationResult(
                    AuthenticodeTrustOutcome.Revoked,
                    DesktopAppSigner.Revoked,
                    status,
                    UsedCatalog: usedCatalog);

            case AuthenticodeTrustOutcome.RevocationCheckIncomplete:
                return new AuthenticodeVerificationResult(
                    AuthenticodeTrustOutcome.RevocationCheckIncomplete,
                    DesktopAppSigner.RevocationIncomplete,
                    status,
                    UsedCatalog: usedCatalog);

            case AuthenticodeTrustOutcome.SignatureNotChecked:
                return new AuthenticodeVerificationResult(
                    AuthenticodeTrustOutcome.SignatureNotChecked,
                    DesktopAppSigner.SignatureNotChecked,
                    status,
                    UsedCatalog: usedCatalog);

            default:
                return new AuthenticodeVerificationResult(
                    AuthenticodeTrustOutcome.UnsignedOrInvalid,
                    DesktopAppSigner.Unsigned,
                    status,
                    UsedCatalog: usedCatalog);
        }
    }

    [SupportedOSPlatform("windows")]
    private static (bool HasChainContext, uint ChainErrorStatus, int SignerError) ExtractChainDiagnosticsFromState(IntPtr stateData)
    {
        if (stateData == IntPtr.Zero)
        {
            return (false, 0, 0);
        }
        var provData = WTHelperProvDataFromStateData(stateData);
        if (provData == IntPtr.Zero)
        {
            return (false, 0, 0);
        }
        var provSignerPtr = WTHelperGetProvSignerFromChain(provData, idxSigner: 0, fCounterSigner: false, idxCounterSigner: 0);
        if (provSignerPtr == IntPtr.Zero)
        {
            return (false, 0, 0);
        }

        var minSgnrSize = (uint)Marshal.SizeOf<CRYPT_PROVIDER_SGNR>();
        var cbStruct = unchecked((uint)Marshal.ReadInt32(provSignerPtr));
        if (cbStruct < minSgnrSize)
        {
            return (false, 0, 0);
        }

        var provSigner = Marshal.PtrToStructure<CRYPT_PROVIDER_SGNR>(provSignerPtr);
        var signerError = unchecked((int)provSigner.dwError);
        if (provSigner.pChainContext == IntPtr.Zero)
        {
            return (false, 0, signerError);
        }

        var minChainSize = (uint)Marshal.SizeOf<CERT_CHAIN_CONTEXT>();
        var cbChain = unchecked((uint)Marshal.ReadInt32(provSigner.pChainContext));
        if (cbChain < minChainSize)
        {
            return (false, 0, signerError);
        }

        var chainCtx = Marshal.PtrToStructure<CERT_CHAIN_CONTEXT>(provSigner.pChainContext);
        return (true, chainCtx.TrustStatus.dwErrorStatus, signerError);
    }

    [SupportedOSPlatform("windows")]
    private static DesktopAppSigner? ExtractSignerFromVerifiedState(IntPtr stateData)
    {
        if (stateData == IntPtr.Zero)
        {
            return null;
        }
        var provData = WTHelperProvDataFromStateData(stateData);
        if (provData == IntPtr.Zero)
        {
            return null;
        }
        var provSigner = WTHelperGetProvSignerFromChain(provData, idxSigner: 0, fCounterSigner: false, idxCounterSigner: 0);
        if (provSigner == IntPtr.Zero)
        {
            return null;
        }
        var provCertPtr = WTHelperGetProvCertFromChain(provSigner, idxCert: 0);
        if (provCertPtr == IntPtr.Zero)
        {
            return null;
        }

        var minCertSize = (uint)Marshal.SizeOf<CRYPT_PROVIDER_CERT>();
        var cbCertStruct = unchecked((uint)Marshal.ReadInt32(provCertPtr));
        if (cbCertStruct < minCertSize)
        {
            return null;
        }

        var provCert = Marshal.PtrToStructure<CRYPT_PROVIDER_CERT>(provCertPtr);
        if (provCert.cbStruct < minCertSize || provCert.pCert == IntPtr.Zero)
        {
            return null;
        }

        var nameChars = CertGetNameStringW(provCert.pCert, CertNameSimpleDisplayType, 0, IntPtr.Zero, null, 0);
        if (nameChars <= 1 || nameChars > 512)
        {
            return null;
        }
        var nameBuf = new char[nameChars];
        var written = CertGetNameStringW(provCert.pCert, CertNameSimpleDisplayType, 0, IntPtr.Zero, nameBuf, nameChars);
        if (written <= 1)
        {
            return null;
        }
        var rawName = new string(nameBuf, 0, checked((int)written - 1));
        var safePublisher = OperatorPromptModel.SanitizeOneLine(rawName, OperatorPromptModel.DeveloperNameMaxChars);
        if (string.IsNullOrWhiteSpace(safePublisher))
        {
            return null;
        }

        var certCtx = Marshal.PtrToStructure<CERT_CONTEXT>(provCert.pCert);
        if (certCtx.pbCertEncoded == IntPtr.Zero || certCtx.cbCertEncoded == 0 || certCtx.cbCertEncoded > 1024 * 1024)
        {
            return null;
        }
        var encoded = new byte[certCtx.cbCertEncoded];
        Marshal.Copy(certCtx.pbCertEncoded, encoded, 0, checked((int)certCtx.cbCertEncoded));
        var sha256Thumbprint = Convert.ToHexStringLower(SHA256.HashData(encoded));
        return DesktopAppSigner.Authenticode(safePublisher, sha256Thumbprint);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WINTRUST_FILE_INFO
    {
        public uint cbStruct;
        public IntPtr pcwszFilePath;
        public IntPtr hFile;
        public IntPtr pgKnownSubject;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WINTRUST_CATALOG_INFO
    {
        public uint cbStruct;
        public uint dwCatalogVersion;
        public IntPtr pcwszCatalogFilePath;
        public IntPtr pcwszMemberTag;
        public IntPtr pcwszMemberFilePath;
        public IntPtr hMemberFile;
        public IntPtr pbCalculatedFileHash;
        public uint cbCalculatedFileHash;
        public IntPtr pcCatalogContext;
        public IntPtr hCatAdmin;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct WINTRUST_DATA
    {
        public uint cbStruct;
        public IntPtr pPolicyCallbackData;
        public IntPtr pSIPClientData;
        public uint dwUIChoice;
        public uint fdwRevocationChecks;
        public uint dwUnionChoice;
        public IntPtr pUnion;
        public uint dwStateAction;
        public IntPtr hWVTStateData;
        public IntPtr pwszURLReference;
        public uint dwProvFlags;
        public uint dwUIContext;
        public IntPtr pSignatureSettings;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct CATALOG_INFO
    {
        public uint cbStruct;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
        public string wszCatalogFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME
    {
        public uint dwLowDateTime;
        public uint dwHighDateTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CRYPT_PROVIDER_SGNR
    {
        public uint cbStruct;
        public FILETIME sftVerifyAsOf;
        public uint csCertChain;
        public IntPtr pasCertChain;
        public uint dwSignerType;
        public IntPtr psSigner;
        public uint dwError;
        public uint csCounterSigners;
        public IntPtr pasCounterSigners;
        public IntPtr pChainContext;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CERT_TRUST_STATUS
    {
        public uint dwErrorStatus;
        public uint dwInfoStatus;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CERT_CHAIN_CONTEXT
    {
        public uint cbSize;
        public CERT_TRUST_STATUS TrustStatus;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CRYPT_PROVIDER_CERT
    {
        public uint cbStruct;
        public IntPtr pCert;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct CERT_CONTEXT
    {
        public uint dwCertEncodingType;
        public IntPtr pbCertEncoded;
        public uint cbCertEncoded;
        public IntPtr pCertInfo;
        public IntPtr hCertStore;
    }

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern SafeFileHandle CreateFileW(
        string lpFileName,
        uint dwDesiredAccess,
        uint dwShareMode,
        IntPtr lpSecurityAttributes,
        uint dwCreationDisposition,
        uint dwFlagsAndAttributes,
        IntPtr hTemplateFile);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetFilePointerEx(
        IntPtr hFile,
        long liDistanceToMove,
        IntPtr lpNewFilePointer,
        uint dwMoveMethod);

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern uint GetFinalPathNameByHandleW(
        IntPtr hFile,
        [Out] char[]? lpszFilePath,
        uint cchFilePath,
        uint dwFlags);

    [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = true)]
    private static extern int WinVerifyTrust(IntPtr hwnd, ref Guid pgActionID, ref WINTRUST_DATA pWVTData);

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern IntPtr WTHelperProvDataFromStateData(IntPtr hStateData);

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern IntPtr WTHelperGetProvSignerFromChain(
        IntPtr pProvData,
        uint idxSigner,
        [MarshalAs(UnmanagedType.Bool)] bool fCounterSigner,
        uint idxCounterSigner);

    [DllImport("wintrust.dll", ExactSpelling = true)]
    private static extern IntPtr WTHelperGetProvCertFromChain(IntPtr pSgnr, uint idxCert);

    [DllImport("crypt32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern uint CertGetNameStringW(
        IntPtr pCertContext,
        uint dwType,
        uint dwFlags,
        IntPtr pvTypePara,
        [Out] char[]? pszNameString,
        uint cchNameString);

    [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptCATAdminAcquireContext2(
        out IntPtr phCatAdmin,
        ref Guid pgSubsystem,
        string pwszHashAlgorithm,
        IntPtr pStrongHashPolicy,
        uint dwFlags);

    [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptCATAdminReleaseContext(IntPtr hCatAdmin, uint dwFlags);

    [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptCATAdminCalcHashFromFileHandle2(
        IntPtr hCatAdmin,
        IntPtr hFile,
        ref uint pcbHash,
        [Out] byte[]? pbHash,
        uint dwFlags);

    [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CryptCATAdminEnumCatalogFromHash(
        IntPtr hCatAdmin,
        byte[] pbHash,
        uint cbHash,
        uint dwFlags,
        ref IntPtr phPrevCatInfo);

    [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptCATCatalogInfoFromContext(
        IntPtr hCatInfo,
        ref CATALOG_INFO psCatInfo,
        uint dwFlags);

    [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptCATAdminReleaseCatalogContext(
        IntPtr hCatAdmin,
        IntPtr hCatInfo,
        uint dwFlags);
}
