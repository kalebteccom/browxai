#nullable enable

using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;
using Browxai.Platform.Windows;

namespace Browxai.App.Host;

/// <summary>
/// Resolves canonical Windows desktop app display name, executable path, and verified
/// Authenticode signer facts for <see cref="OperatorPromptFlow"/> (RFC 0028 section 4.1, S1, S2).
///
/// Security invariants:
/// - Always resolves NTFS junctions and symlinks through <see cref="WindowsPathResolver.Default"/>
///   (<c>GetFinalPathNameByHandle</c>) and refuses UNC/ADS/reserved/8.3 paths before reading.
/// - Verifies Authenticode signatures via <c>WinVerifyTrust</c> (<c>WINTRUST_ACTION_GENERIC_VERIFY_V2</c>)
///   before treating any publisher as signed; any verification error fails closed to
///   <see cref="DesktopAppSigner.Unsigned"/> (which keeps Always Allow hidden).
/// - Downstream display-name sanitization happens in <see cref="OperatorPromptModel"/> (bidi/control/60-char cap).
/// </summary>
public static class DesktopAppFactsResolver
{
    private const uint WtdUiNone = 2;
    private const uint WtdRevocationNone = 0;
    private const uint WtdChoiceFile = 1;
    private const uint WtdStateActionVerify = 1;
    private const uint WtdStateActionClose = 2;
    private const uint WtdCacheOnlyUrlRetrieval = 0x00001000;

    private const uint CertQueryObjectFile = 1;
    private const uint CertQueryContentFlagPkcs7SignedEmbedded = 1 << 10;
    private const uint CertQueryFormatFlagBinary = 1 << 1;
    private const uint CryptMsgSignerCertInfoParam = 7;

    private static readonly Guid WinTrustActionGenericVerifyV2 = new("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");

    public static Task<DesktopAppFacts> ResolveAsync(string rawAppIdentity, CancellationToken ct = default) =>
        Task.Run(() => Resolve(rawAppIdentity), ct);

    public static DesktopAppFacts Resolve(string rawAppIdentity)
    {
        var parsed = OperatorChannelProtocol.TryParseWindowsDesktopIdentity(rawAppIdentity);
        if (parsed is null)
        {
            return DesktopAppFacts.Empty;
        }

        if (parsed.Form == WindowsDesktopIdentityForm.Aumid)
        {
            var canonical = OperatorPromptModel.FormatWindowsCanonicalIdentity(rawAppIdentity);
            // Unverified MSIX publisher lookup fails closed to Unsigned in v1 until Store package lookup lands.
            return new DesktopAppFacts(
                DisplayName: canonical,
                Signer: DesktopAppSigner.Unsigned,
                BundleOrExecutablePath: null);
        }

        // Resolve NTFS junctions/symlinks via GetFinalPathNameByHandle before touching PE metadata or trust APIs.
        var resolved = WindowsPathResolver.Default.ResolveFinalCanonicalPath(parsed.CanonicalValue);
        if (!resolved.Ok || string.IsNullOrEmpty(resolved.CanonicalPath) || !File.Exists(resolved.CanonicalPath))
        {
            return new DesktopAppFacts(
                DisplayName: OperatorPromptModel.FormatWindowsCanonicalIdentity(rawAppIdentity),
                Signer: DesktopAppSigner.Unsigned,
                BundleOrExecutablePath: null);
        }

        var canonicalPath = resolved.CanonicalPath;
        var displayName = ReadDisplayName(canonicalPath) ?? Path.GetFileNameWithoutExtension(canonicalPath);
        var signer = VerifyAuthenticodeSigner(canonicalPath);

        return new DesktopAppFacts(
            DisplayName: displayName,
            Signer: signer,
            BundleOrExecutablePath: canonicalPath);
    }

    private static string? ReadDisplayName(string executablePath)
    {
        try
        {
            var info = FileVersionInfo.GetVersionInfo(executablePath);
            if (!string.IsNullOrWhiteSpace(info.FileDescription))
            {
                return info.FileDescription;
            }
            if (!string.IsNullOrWhiteSpace(info.ProductName))
            {
                return info.ProductName;
            }
        }
        catch
        {
            // Fall back cleanly to filename stem.
        }
        return null;
    }

    private static DesktopAppSigner VerifyAuthenticodeSigner(string executablePath)
    {
        try
        {
            if (!VerifyWinTrust(executablePath))
            {
                return DesktopAppSigner.Unsigned;
            }

            using var cert = TryReadEmbeddedSignerCertificate(executablePath);
            if (cert is null)
            {
                return DesktopAppSigner.Unsigned;
            }

            var publisher = cert.GetNameInfo(X509NameType.SimpleName, forIssuer: false);
            var safePublisher = OperatorPromptModel.SanitizeOneLine(publisher, OperatorPromptModel.DeveloperNameMaxChars);
            var thumbprint = cert.GetCertHashString(HashAlgorithmName.SHA256).ToLowerInvariant();
            if (string.IsNullOrWhiteSpace(safePublisher) || string.IsNullOrWhiteSpace(thumbprint))
            {
                return DesktopAppSigner.Unsigned;
            }
            return DesktopAppSigner.Authenticode(safePublisher, thumbprint);
        }
        catch
        {
            return DesktopAppSigner.Unsigned;
        }
    }

    private static bool VerifyWinTrust(string executablePath)
    {
        var filePathPtr = IntPtr.Zero;
        var fileInfoPtr = IntPtr.Zero;
        try
        {
            filePathPtr = Marshal.StringToCoTaskMemUni(executablePath);
            var fileInfo = new WINTRUST_FILE_INFO
            {
                cbStruct = (uint)Marshal.SizeOf<WINTRUST_FILE_INFO>(),
                pcwszFilePath = filePathPtr,
                hFile = IntPtr.Zero,
                pgKnownSubject = IntPtr.Zero,
            };
            fileInfoPtr = Marshal.AllocCoTaskMem(Marshal.SizeOf<WINTRUST_FILE_INFO>());
            Marshal.StructureToPtr(fileInfo, fileInfoPtr, fDeleteOld: false);

            var data = new WINTRUST_DATA
            {
                cbStruct = (uint)Marshal.SizeOf<WINTRUST_DATA>(),
                pPolicyCallbackData = IntPtr.Zero,
                pSIPClientData = IntPtr.Zero,
                dwUIChoice = WtdUiNone,
                fdwRevocationChecks = WtdRevocationNone,
                dwUnionChoice = WtdChoiceFile,
                pFile = fileInfoPtr,
                dwStateAction = WtdStateActionVerify,
                hWVTStateData = IntPtr.Zero,
                pwszURLReference = IntPtr.Zero,
                dwProvFlags = WtdCacheOnlyUrlRetrieval,
                dwUIContext = 0,
                pSignatureSettings = IntPtr.Zero,
            };

            var action = WinTrustActionGenericVerifyV2;
            var status = WinVerifyTrust(new IntPtr(-1), ref action, ref data);

            data.dwStateAction = WtdStateActionClose;
            _ = WinVerifyTrust(new IntPtr(-1), ref action, ref data);

            return status == 0;
        }
        finally
        {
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

    private static X509Certificate2? TryReadEmbeddedSignerCertificate(string executablePath)
    {
        var storeHandle = IntPtr.Zero;
        var msgHandle = IntPtr.Zero;
        var signerInfoBuf = IntPtr.Zero;
        var certContext = IntPtr.Zero;
        try
        {
            var ok = CryptQueryObject(
                CertQueryObjectFile,
                executablePath,
                CertQueryContentFlagPkcs7SignedEmbedded,
                CertQueryFormatFlagBinary,
                0,
                out _,
                out _,
                out _,
                out storeHandle,
                out msgHandle,
                IntPtr.Zero);
            if (!ok || storeHandle == IntPtr.Zero || msgHandle == IntPtr.Zero)
            {
                return null;
            }

            uint cbData = 0;
            if (!CryptMsgGetParam(msgHandle, CryptMsgSignerCertInfoParam, 0, IntPtr.Zero, ref cbData) || cbData == 0)
            {
                return null;
            }

            signerInfoBuf = Marshal.AllocCoTaskMem(checked((int)cbData));
            if (!CryptMsgGetParam(msgHandle, CryptMsgSignerCertInfoParam, 0, signerInfoBuf, ref cbData))
            {
                return null;
            }

            certContext = CertFindCertificateInStore(
                storeHandle,
                0x00010001, // X509_ASN_ENCODING | PKCS_7_ASN_ENCODING
                0,
                0x000B0000, // CERT_FIND_SUBJECT_CERT
                signerInfoBuf,
                IntPtr.Zero);
            if (certContext == IntPtr.Zero)
            {
                return null;
            }

            return new X509Certificate2(certContext);
        }
        finally
        {
            if (certContext != IntPtr.Zero)
            {
                _ = CertFreeCertificateContext(certContext);
            }
            if (signerInfoBuf != IntPtr.Zero)
            {
                Marshal.FreeCoTaskMem(signerInfoBuf);
            }
            if (msgHandle != IntPtr.Zero)
            {
                _ = CryptMsgClose(msgHandle);
            }
            if (storeHandle != IntPtr.Zero)
            {
                _ = CertCloseStore(storeHandle, 0);
            }
        }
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
    private struct WINTRUST_DATA
    {
        public uint cbStruct;
        public IntPtr pPolicyCallbackData;
        public IntPtr pSIPClientData;
        public uint dwUIChoice;
        public uint fdwRevocationChecks;
        public uint dwUnionChoice;
        public IntPtr pFile;
        public uint dwStateAction;
        public IntPtr hWVTStateData;
        public IntPtr pwszURLReference;
        public uint dwProvFlags;
        public uint dwUIContext;
        public IntPtr pSignatureSettings;
    }

    [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = true)]
    private static extern int WinVerifyTrust(IntPtr hwnd, ref Guid pgActionID, ref WINTRUST_DATA pWVTData);

    [DllImport("crypt32.dll", ExactSpelling = true, SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptQueryObject(
        uint dwObjectType,
        string pvObject,
        uint dwExpectedContentTypeFlags,
        uint dwExpectedFormatTypeFlags,
        uint dwFlags,
        out uint pdwMsgAndCertEncodingType,
        out uint pdwContentType,
        out uint pdwFormatType,
        out IntPtr phCertStore,
        out IntPtr phMsg,
        IntPtr ppvContext);

    [DllImport("crypt32.dll", ExactSpelling = true, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptMsgGetParam(
        IntPtr hCryptMsg,
        uint dwParamType,
        uint dwIndex,
        IntPtr pvData,
        ref uint pcbData);

    [DllImport("crypt32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern IntPtr CertFindCertificateInStore(
        IntPtr hCertStore,
        uint dwCertEncodingType,
        uint dwFindFlags,
        uint dwFindType,
        IntPtr pvFindPara,
        IntPtr pPrevCertContext);

    [DllImport("crypt32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CertFreeCertificateContext(IntPtr pCertContext);

    [DllImport("crypt32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptMsgClose(IntPtr hCryptMsg);

    [DllImport("crypt32.dll", ExactSpelling = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CertCloseStore(IntPtr hCertStore, uint dwFlags);
}
