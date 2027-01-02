#nullable enable

using System;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace Browxai.Platform.Windows;

public sealed record PeerProcessIdentity(
    uint ProcessId,
    ulong CreationTime100ns,
    string UserSid,
    uint IntegrityLevelRid);

public sealed record PeerVerificationResult(
    bool Ok,
    PeerProcessIdentity? Identity = null,
    string? ErrorCode = null)
{
    public static PeerVerificationResult Success(PeerProcessIdentity identity) => new(true, identity, null);
    public static PeerVerificationResult Failure(string errorCode) => new(false, null, errorCode);
}

/// <summary>
/// Safe wrapper for memory allocated by Win32 <c>LocalAlloc</c> (such as SDDL
/// security descriptors and converted SID strings) freed with <c>LocalFree</c>.
/// </summary>
internal sealed class SafeLocalAllocHandle : SafeHandleZeroOrMinusOneIsInvalid
{
    private SafeLocalAllocHandle() : base(ownsHandle: true) { }

    internal SafeLocalAllocHandle(IntPtr preexistingHandle) : base(ownsHandle: true)
    {
        SetHandle(preexistingHandle);
    }

    protected override bool ReleaseHandle()
    {
        if (handle != IntPtr.Zero)
        {
            WindowsSecurityPrimitives.NativeMethods.LocalFree(handle);
        }
        return true;
    }
}

/// <summary>
/// Win32 SID, protected owner-only <c>D:P</c> SDDL, peer process/token verification,
/// and reparse-rejecting atomic private NTFS file helpers matching
/// <c>helpers/desktop/crates/backend-windows/src/pipe.rs</c> and
/// <c>endpoint.rs</c> (RFC 0028 sections 4.3, 5.1, 5.2; S7, S12, S13).
/// </summary>
public static class WindowsSecurityPrimitives
{
    public const int PipeSidHashHexLen = 16;
    public const int PipeNonceHexLen = 32;
    public const string PipePrefix = @"\\.\pipe\";

    /// <summary>
    /// Narrowed single-instance named-pipe access mask (<c>0x0012019b</c>:
    /// <c>SYNCHRONIZE | READ_CONTROL | FILE_READ_DATA | FILE_WRITE_DATA | FILE_READ_EA |
    /// FILE_WRITE_EA | FILE_READ_ATTRIBUTES | FILE_WRITE_ATTRIBUTES</c>), omitting
    /// <c>FILE_CREATE_PIPE_INSTANCE</c> (<c>0x4</c>), <c>DELETE</c>, <c>WRITE_DAC</c>,
    /// and <c>WRITE_OWNER</c> (matches Rust <c>PIPE_SINGLE_INSTANCE_ACCESS_SDDL</c>).
    /// </summary>
    public const string PipeSingleInstanceAccessSddl = "0x0012019b";

    /// <summary>
    /// Narrowed multi-instance named-pipe access mask (<c>0x0012019f</c>:
    /// adds <c>FILE_CREATE_PIPE_INSTANCE</c> to <see cref="PipeSingleInstanceAccessSddl"/>)
    /// while still omitting <c>DELETE</c>, <c>WRITE_DAC</c>, and <c>WRITE_OWNER</c>
    /// (matches Rust <c>PIPE_MULTI_INSTANCE_ACCESS_SDDL</c>).
    /// </summary>
    public const string PipeMultiInstanceAccessSddl = "0x0012019f";

    /// <summary>Owner-only protected mutex access mask (<c>MUTEX_ALL_ACCESS</c>).</summary>
    public const string MutexOwnerAccessSddl = "0x001f0001";

    internal const uint PipeSingleInstanceAccessMask = 0x0012019Bu;
    internal const uint PipeMultiInstanceAccessMask = 0x0012019Fu;
    internal const uint FsGenericAllAccessMask = 0x10000000u;
    internal const uint FsFileAllAccessMask = 0x001F01FFu;

    public const uint SecurityMandatoryUntrustedRid = 0x0000;
    public const uint SecurityMandatoryLowRid = 0x1000;
    public const uint SecurityMandatoryMediumRid = 0x2000;
    public const uint SecurityMandatoryHighRid = 0x3000;

    /// <summary>Strict string SID validator preventing SDDL ACE injection.</summary>
    public static bool IsValidSid(string? sid)
    {
        if (string.IsNullOrWhiteSpace(sid))
        {
            return false;
        }
        var parts = sid.Split('-');
        if (parts.Length < 4)
        {
            return false;
        }
        if (!string.Equals(parts[0], "S", StringComparison.OrdinalIgnoreCase) || parts[1] != "1")
        {
            return false;
        }
        for (var i = 2; i < parts.Length; i++)
        {
            var seg = parts[i];
            if (seg.Length == 0 || seg.Length > 15 || !seg.All(c => c >= '0' && c <= '9'))
            {
                return false;
            }
        }
        return true;
    }

    /// <summary>
    /// First 16 lowercase hex chars of <c>SHA-256(canonical_user_sid)</c>
    /// (exact parity with Rust <c>pipe::sid_hash</c>).
    /// </summary>
    public static string ComputeSidHash(string userSid)
    {
        var trimmed = userSid.Trim();
        if (!IsValidSid(trimmed))
        {
            throw new ArgumentException("Invalid Windows SID.", nameof(userSid));
        }
        var canonical = trimmed.ToUpperInvariant();
        var digest = SHA256.HashData(Encoding.UTF8.GetBytes(canonical));
        return Convert.ToHexStringLower(digest)[..PipeSidHashHexLen];
    }

    /// <summary>Build <c>\\.\pipe\browxai-&lt;role&gt;-&lt;sid-hash&gt;-&lt;nonce&gt;</c>.</summary>
    public static string BuildHardenedPipeName(string role, string userSid, string nonceHex)
    {
        if (role is not ("daemon" or "operator" or "desktop"))
        {
            throw new ArgumentException("Unsupported pipe role.", nameof(role));
        }
        if (nonceHex.Length != PipeNonceHexLen
            || !nonceHex.All(c => (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')))
        {
            throw new ArgumentException("Pipe nonce must be 32 lowercase hex characters.", nameof(nonceHex));
        }
        var sidHash = ComputeSidHash(userSid);
        return $"{PipePrefix}browxai-{role}-{sidHash}-{nonceHex}";
    }

    /// <summary>Build protected owner-only NTFS SDDL: <c>O:&lt;sid&gt;D:P(A;;GA;;;&lt;sid&gt;)</c>.</summary>
    public static string BuildUserOnlyFsSddl(string userSid)
    {
        var trimmed = userSid.Trim();
        if (!IsValidSid(trimmed))
        {
            throw new ArgumentException("Invalid Windows SID.", nameof(userSid));
        }
        var canonical = trimmed.ToUpperInvariant();
        return $"O:{canonical}D:P(A;;GA;;;{canonical})";
    }

    /// <summary>Build narrowed protected owner-only named-pipe SDDL (never <c>D:PAI</c>).</summary>
    public static string BuildPipeOwnerAndDaclSddl(string userSid, bool singleInstance)
    {
        var trimmed = userSid.Trim();
        if (!IsValidSid(trimmed))
        {
            throw new ArgumentException("Invalid Windows SID.", nameof(userSid));
        }
        var canonical = trimmed.ToUpperInvariant();
        var mask = singleInstance ? PipeSingleInstanceAccessSddl : PipeMultiInstanceAccessSddl;
        return $"O:{canonical}D:P(A;;{mask};;;{canonical})";
    }

    /// <summary>Build protected owner-only named-mutex SDDL.</summary>
    public static string BuildMutexOwnerAndDaclSddl(string userSid)
    {
        var trimmed = userSid.Trim();
        if (!IsValidSid(trimmed))
        {
            throw new ArgumentException("Invalid Windows SID.", nameof(userSid));
        }
        var canonical = trimmed.ToUpperInvariant();
        return $"O:{canonical}D:P(A;;{MutexOwnerAccessSddl};;;{canonical})";
    }

    /// <summary>
    /// Verify an SDDL string returned by the OS for a named pipe includes the mandatory
    /// owner matching <paramref name="expectedSid"/> (resolved via Win32 <c>EqualSid</c>
    /// on Windows so SDDL aliases such as <c>LA</c>/<c>BA</c>/<c>SY</c> work cleanly)
    /// and grants ONLY the exact narrowed owner-only <c>D:P</c> access mask (rejecting
    /// missing owner, <c>D:PAI</c>, <c>GA</c>, <c>FA</c>, <c>WRITE_DAC</c>,
    /// <c>WRITE_OWNER</c>, <c>DELETE</c>, SACLs, deny/audit ACEs, and any non-owner ACEs).
    /// </summary>
    public static bool ValidateUserOnlyPipeSddl(string sddl, string expectedSid, bool singleInstance)
    {
        if (!IsValidSid(expectedSid) || string.IsNullOrWhiteSpace(sddl) || !string.Equals(sddl, sddl.Trim(), StringComparison.Ordinal) || sddl.Contains('\0'))
        {
            return false;
        }
        ReadOnlySpan<uint> allowedMasks = singleInstance
            ? [PipeSingleInstanceAccessMask]
            : [PipeMultiInstanceAccessMask];
        if (OperatingSystem.IsWindows())
        {
            return ValidateSddlWin32(sddl, expectedSid.Trim(), allowedMasks);
        }
        return ValidateSddlPortable(sddl, expectedSid.Trim().ToUpperInvariant(), allowedMasks);
    }

    /// <summary>
    /// Verify an NTFS file or directory SDDL string includes the mandatory owner matching
    /// <paramref name="expectedSid"/> (resolved via Win32 <c>EqualSid</c> on Windows) and
    /// grants ONLY owner-only <c>D:P</c> (<c>GA</c> or expanded <c>FA</c>, with strict
    /// <c>AceFlags == 0</c> parity with Rust; rejecting missing owner, <c>OICI</c>,
    /// <c>D:PAI</c>, SACLs, deny/audit ACEs, and any non-owner ACEs).
    /// </summary>
    public static bool ValidateUserOnlyFsSddl(string sddl, string expectedSid)
    {
        if (!IsValidSid(expectedSid) || string.IsNullOrWhiteSpace(sddl) || !string.Equals(sddl, sddl.Trim(), StringComparison.Ordinal) || sddl.Contains('\0'))
        {
            return false;
        }
        ReadOnlySpan<uint> allowedMasks = [FsGenericAllAccessMask, FsFileAllAccessMask];
        if (OperatingSystem.IsWindows())
        {
            return ValidateSddlWin32(sddl, expectedSid.Trim(), allowedMasks);
        }
        return ValidateSddlPortable(sddl, expectedSid.Trim().ToUpperInvariant(), allowedMasks);
    }

    /// <summary>
    /// Verify that a kernel object's SDDL string has an explicit owner matching
    /// <paramref name="expectedSid"/> (resolved via Win32 <c>EqualSid</c> on Windows)
    /// and carries no <c>S:</c> SACL or <c>D:PAI</c> auto-inherited DACL.
    /// </summary>
    public static bool ValidateRequiredOwnerSid(string sddl, string expectedSid)
    {
        if (!IsValidSid(expectedSid) || string.IsNullOrWhiteSpace(sddl) || !string.Equals(sddl, sddl.Trim(), StringComparison.Ordinal) || sddl.Contains('\0'))
        {
            return false;
        }
        if (OperatingSystem.IsWindows())
        {
            return ValidateRequiredOwnerSddlWin32(sddl, expectedSid.Trim());
        }
        return ValidateRequiredOwnerPrefixPortable(sddl, expectedSid.Trim().ToUpperInvariant(), out _);
    }

    [SupportedOSPlatform("windows")]
    private static bool ValidateSddlWin32(
        string sddl,
        string expectedSid,
        ReadOnlySpan<uint> allowedMasks)
    {
        if (!NativeMethods.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl,
                NativeMethods.SddlRevision1,
                out var sdPtr,
                out _) || sdPtr == IntPtr.Zero)
        {
            return false;
        }
        using var sdGuard = new SafeLocalAllocHandle(sdPtr);
        return ValidateSecurityDescriptorWin32(sdPtr, expectedSid, allowedMasks);
    }

    [SupportedOSPlatform("windows")]
    private static bool ValidateRequiredOwnerSddlWin32(string sddl, string expectedSid)
    {
        if (!NativeMethods.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl,
                NativeMethods.SddlRevision1,
                out var sdPtr,
                out _) || sdPtr == IntPtr.Zero)
        {
            return false;
        }
        using var sdGuard = new SafeLocalAllocHandle(sdPtr);
        return ValidateRequiredOwnerSdWin32(sdPtr, expectedSid);
    }

    [SupportedOSPlatform("windows")]
    internal static bool ValidateRequiredOwnerSdWin32(IntPtr sdPtr, string expectedSid)
    {
        if (sdPtr == IntPtr.Zero || !IsValidSid(expectedSid) || !NativeMethods.IsValidSecurityDescriptor(sdPtr))
        {
            return false;
        }
        if (!NativeMethods.ConvertStringSidToSidW(expectedSid.Trim(), out var expectedSidPtr)
            || expectedSidPtr == IntPtr.Zero)
        {
            return false;
        }
        using var expectedSidGuard = new SafeLocalAllocHandle(expectedSidPtr);
        if (!NativeMethods.IsValidSid(expectedSidPtr))
        {
            return false;
        }

        if (!NativeMethods.GetSecurityDescriptorControl(sdPtr, out var control, out _))
        {
            return false;
        }
        if ((control & NativeMethods.SeSaclPresent) != 0)
        {
            return false;
        }
        if ((control & NativeMethods.SeDaclPresent) != 0
            && (control & NativeMethods.SeDaclAutoInherited) != 0)
        {
            return false;
        }

        if (!NativeMethods.GetSecurityDescriptorOwner(sdPtr, out var ownerPtr, out var ownerDefaulted))
        {
            return false;
        }
        if (ownerDefaulted || ownerPtr == IntPtr.Zero || !NativeMethods.IsValidSid(ownerPtr))
        {
            return false;
        }
        return NativeMethods.EqualSid(ownerPtr, expectedSidPtr);
    }

    [SupportedOSPlatform("windows")]
    internal static bool ValidateSecurityDescriptorWin32(
        IntPtr sdPtr,
        string expectedSid,
        ReadOnlySpan<uint> allowedMasks)
    {
        if (sdPtr == IntPtr.Zero || !IsValidSid(expectedSid) || !NativeMethods.IsValidSecurityDescriptor(sdPtr))
        {
            return false;
        }
        if (!NativeMethods.ConvertStringSidToSidW(expectedSid.Trim(), out var expectedSidPtr)
            || expectedSidPtr == IntPtr.Zero)
        {
            return false;
        }
        using var expectedSidGuard = new SafeLocalAllocHandle(expectedSidPtr);
        if (!NativeMethods.IsValidSid(expectedSidPtr))
        {
            return false;
        }

        if (!NativeMethods.GetSecurityDescriptorControl(sdPtr, out var control, out _))
        {
            return false;
        }
        if ((control & NativeMethods.SeDaclPresent) == 0
            || (control & NativeMethods.SeDaclProtected) == 0)
        {
            return false;
        }
        if ((control & NativeMethods.SeDaclAutoInherited) != 0
            || (control & NativeMethods.SeDaclAutoInheritReq) != 0
            || (control & NativeMethods.SeDaclDefaulted) != 0
            || (control & NativeMethods.SeSaclPresent) != 0)
        {
            return false;
        }

        if (!NativeMethods.GetSecurityDescriptorOwner(sdPtr, out var ownerPtr, out var ownerDefaulted))
        {
            return false;
        }
        if (ownerDefaulted
            || ownerPtr == IntPtr.Zero
            || !NativeMethods.IsValidSid(ownerPtr)
            || !NativeMethods.EqualSid(ownerPtr, expectedSidPtr))
        {
            return false;
        }

        if (!NativeMethods.GetSecurityDescriptorDacl(sdPtr, out var daclPresent, out var daclPtr, out var daclDefaulted))
        {
            return false;
        }
        if (!daclPresent || daclDefaulted || daclPtr == IntPtr.Zero || !NativeMethods.IsValidAcl(daclPtr))
        {
            return false;
        }

        if (!NativeMethods.GetAclInformation(
                daclPtr,
                out var aclSizeInfo,
                (uint)Marshal.SizeOf<NativeMethods.ACL_SIZE_INFORMATION>(),
                NativeMethods.AclSizeInformation))
        {
            return false;
        }
        if (aclSizeInfo.AceCount != 1)
        {
            return false;
        }

        if (!NativeMethods.GetAce(daclPtr, 0, out var acePtr) || acePtr == IntPtr.Zero)
        {
            return false;
        }
        var header = Marshal.PtrToStructure<NativeMethods.ACE_HEADER>(acePtr);
        if (header.AceType != NativeMethods.AccessAllowedAceType || header.AceFlags != 0)
        {
            return false;
        }
        if (header.AceSize < Marshal.SizeOf<NativeMethods.ACCESS_ALLOWED_ACE>())
        {
            return false;
        }

        var ace = Marshal.PtrToStructure<NativeMethods.ACCESS_ALLOWED_ACE>(acePtr);
        var maskMatched = false;
        foreach (var allowed in allowedMasks)
        {
            if (ace.Mask == allowed)
            {
                maskMatched = true;
                break;
            }
        }
        if (!maskMatched)
        {
            return false;
        }

        var sidOffset = Marshal.OffsetOf<NativeMethods.ACCESS_ALLOWED_ACE>(nameof(NativeMethods.ACCESS_ALLOWED_ACE.SidStart)).ToInt32();
        var trusteePtr = IntPtr.Add(acePtr, sidOffset);
        if (!NativeMethods.IsValidSid(trusteePtr))
        {
            return false;
        }
        var trusteeLen = NativeMethods.GetLengthSid(trusteePtr);
        if (header.AceSize < (uint)sidOffset + trusteeLen)
        {
            return false;
        }
        return NativeMethods.EqualSid(trusteePtr, expectedSidPtr);
    }

    private static bool IsDomainRidSid(string canonicalSid, string expectedRid)
    {
        var parts = canonicalSid.Split('-');
        return parts.Length == 8
            && parts[0] == "S"
            && parts[1] == "1"
            && parts[2] == "5"
            && parts[3] == "21"
            && parts[7] == expectedRid;
    }

    private static bool PortableSddlSidMatches(string token, string canonicalExpectedSid)
    {
        if (string.Equals(token, canonicalExpectedSid, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return token.ToUpperInvariant() switch
        {
            "SY" => canonicalExpectedSid == "S-1-5-18",
            "BA" => canonicalExpectedSid == "S-1-5-32-544",
            "BU" => canonicalExpectedSid == "S-1-5-32-545",
            "BG" => canonicalExpectedSid == "S-1-5-32-546",
            "WD" => canonicalExpectedSid == "S-1-1-0",
            "AU" => canonicalExpectedSid == "S-1-5-11",
            "OW" => canonicalExpectedSid == "S-1-3-4",
            "CO" => canonicalExpectedSid == "S-1-3-0",
            "LS" => canonicalExpectedSid == "S-1-5-19",
            "NS" => canonicalExpectedSid == "S-1-5-20",
            "LA" => IsDomainRidSid(canonicalExpectedSid, "500"),
            "LG" => IsDomainRidSid(canonicalExpectedSid, "501"),
            _ => false,
        };
    }

    private static bool TryParsePortableAccessMask(string rights, out uint mask)
    {
        mask = 0;
        if (rights.StartsWith("0x", StringComparison.OrdinalIgnoreCase))
        {
            var hex = rights[2..];
            return hex.Length is > 0 and <= 8
                && uint.TryParse(hex, System.Globalization.NumberStyles.AllowHexSpecifier, System.Globalization.CultureInfo.InvariantCulture, out mask);
        }
        switch (rights.ToUpperInvariant())
        {
            case "GA":
                mask = FsGenericAllAccessMask;
                return true;
            case "FA":
                mask = FsFileAllAccessMask;
                return true;
            case "FRFW":
                mask = PipeMultiInstanceAccessMask;
                return true;
            default:
                return false;
        }
    }

    private static bool ValidateSddlPortable(
        string sddl,
        string canonicalSid,
        ReadOnlySpan<uint> allowedMasks)
    {
        if (!ValidateRequiredOwnerPrefixPortable(sddl, canonicalSid, out var daclSection))
        {
            return false;
        }
        if (!daclSection.StartsWith("D:P(", StringComparison.Ordinal) || !daclSection.EndsWith(')'))
        {
            return false;
        }
        var aceInner = daclSection[4..^1];
        if (aceInner.Contains('(') || aceInner.Contains(')'))
        {
            return false;
        }
        var fields = aceInner.Split(';');
        if (fields.Length != 6)
        {
            return false;
        }
        if (!string.Equals(fields[0], "A", StringComparison.OrdinalIgnoreCase)
            || fields[1].Length != 0
            || fields[3].Length != 0
            || fields[4].Length != 0)
        {
            return false;
        }
        if (!TryParsePortableAccessMask(fields[2], out var mask))
        {
            return false;
        }
        var maskMatched = false;
        foreach (var allowed in allowedMasks)
        {
            if (mask == allowed)
            {
                maskMatched = true;
                break;
            }
        }
        return maskMatched && PortableSddlSidMatches(fields[5], canonicalSid);
    }

    private static bool ValidateRequiredOwnerPrefixPortable(string sddl, string canonicalSid, out string daclSection)
    {
        daclSection = string.Empty;
        if (!sddl.StartsWith("O:", StringComparison.Ordinal))
        {
            return false;
        }
        var dIdx = sddl.IndexOf("D:", StringComparison.Ordinal);
        if (dIdx <= 2)
        {
            var ownerOnly = sddl[2..];
            var gOnlyIdx = ownerOnly.IndexOf("G:", StringComparison.Ordinal);
            if (gOnlyIdx >= 0)
            {
                ownerOnly = ownerOnly[..gOnlyIdx];
            }
            return ownerOnly.Length > 0
                && PortableSddlSidMatches(ownerOnly, canonicalSid)
                && !sddl.Contains("S:", StringComparison.Ordinal);
        }
        var ownerPart = sddl[2..dIdx];
        var gIdx = ownerPart.IndexOf("G:", StringComparison.Ordinal);
        if (gIdx >= 0)
        {
            ownerPart = ownerPart[..gIdx];
        }
        if (ownerPart.Length == 0 || !PortableSddlSidMatches(ownerPart, canonicalSid))
        {
            return false;
        }
        daclSection = sddl[dIdx..];
        return !daclSection.Contains("D:PAI", StringComparison.OrdinalIgnoreCase)
            && !daclSection.Contains("D:PAR", StringComparison.OrdinalIgnoreCase)
            && !daclSection.Contains("S:", StringComparison.Ordinal);
    }

    [SupportedOSPlatform("windows")]
    public static string GetCurrentUserSid()
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("GetCurrentUserSid requires Windows.");
        }
        using var token = OpenCurrentProcessToken();
        return ReadTokenUserSid(token);
    }

    [SupportedOSPlatform("windows")]
    internal static SafeLocalAllocHandle CreateSecurityDescriptorFromSddl(string sddl)
    {
        if (!NativeMethods.ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl,
                NativeMethods.SddlRevision1,
                out var sdPtr,
                out _))
        {
            throw new InvalidOperationException($"ConvertStringSecurityDescriptorToSecurityDescriptorW failed (err={Marshal.GetLastWin32Error()}).");
        }
        return new SafeLocalAllocHandle(sdPtr);
    }

    [SupportedOSPlatform("windows")]
    public static string ReadHandleOwnerAndDaclSddl(SafeHandle handle, int objectType)
    {
        var secInfo = NativeMethods.OwnerSecurityInformation | NativeMethods.DaclSecurityInformation;
        var rc = NativeMethods.GetSecurityInfo(
            handle.DangerousGetHandle(),
            objectType,
            secInfo,
            out _,
            out _,
            out _,
            out _,
            out var sdPtr);
        if (rc != 0 || sdPtr == IntPtr.Zero)
        {
            throw new InvalidOperationException($"GetSecurityInfo failed (rc={rc}).");
        }
        using var sdGuard = new SafeLocalAllocHandle(sdPtr);
        if (!NativeMethods.ConvertSecurityDescriptorToStringSecurityDescriptorW(
                sdPtr,
                NativeMethods.SddlRevision1,
                secInfo,
                out var sddlPtr,
                out _))
        {
            throw new InvalidOperationException($"ConvertSecurityDescriptorToStringSecurityDescriptorW failed (err={Marshal.GetLastWin32Error()}).");
        }
        using var sddlGuard = new SafeLocalAllocHandle(sddlPtr);
        return Marshal.PtrToStringUni(sddlPtr) ?? string.Empty;
    }

    [SupportedOSPlatform("windows")]
    public static string ReadPathOwnerAndDaclSddl(string path)
    {
        var secInfo = NativeMethods.OwnerSecurityInformation | NativeMethods.DaclSecurityInformation;
        var rc = NativeMethods.GetNamedSecurityInfoW(
            path,
            NativeMethods.SeFileObject,
            secInfo,
            out _,
            out _,
            out _,
            out _,
            out var sdPtr);
        if (rc != 0 || sdPtr == IntPtr.Zero)
        {
            throw new InvalidOperationException($"GetNamedSecurityInfoW failed (rc={rc}).");
        }
        using var sdGuard = new SafeLocalAllocHandle(sdPtr);
        if (!NativeMethods.ConvertSecurityDescriptorToStringSecurityDescriptorW(
                sdPtr,
                NativeMethods.SddlRevision1,
                secInfo,
                out var sddlPtr,
                out _))
        {
            throw new InvalidOperationException($"ConvertSecurityDescriptorToStringSecurityDescriptorW failed (err={Marshal.GetLastWin32Error()}).");
        }
        using var sddlGuard = new SafeLocalAllocHandle(sddlPtr);
        return Marshal.PtrToStringUni(sddlPtr) ?? string.Empty;
    }

    /// <summary>
    /// Query the 64-bit Windows <c>FILETIME</c> creation timestamp (100-ns intervals since
    /// 1601-01-01 UTC) from an open process handle so supervisors can pin both PID and
    /// exact process creation time on <see cref="OperatorPipeServer.SetExpectedDaemonPid"/>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static ulong? GetProcessCreationTime100ns(IntPtr processHandle)
    {
        if (!OperatingSystem.IsWindows() || processHandle == IntPtr.Zero)
        {
            return null;
        }
        if (!NativeMethods.GetProcessTimes(
                processHandle,
                out var creationTime,
                out _,
                out _,
                out _))
        {
            return null;
        }
        return ((ulong)creationTime.dwHighDateTime << 32) | creationTime.dwLowDateTime;
    }

    /// <summary>
    /// Verify a connected peer process handle BEFORE reading any protocol byte
    /// (RFC 0028 section 5.2 parity with Rust <c>verify_pipe_peer_with_start_time_pin</c>):
    /// 1. Opens the process handle (<c>PROCESS_QUERY_LIMITED_INFORMATION</c>) to hold a kernel reference.
    /// 2. Re-queries the peer PID via <paramref name="requeryPid"/> to confirm the connected pipe's
    ///    reported PID did not change while opening the handle.
    /// 3. Reads 64-bit <c>GetProcessTimes</c> creation timestamp and verifies an exact match against
    ///    <paramref name="expectedStartTime100ns"/> when supplied (binding the check to the exact
    ///    process instance even if a PID is later recycled).
    /// 4. Verifies user SID == current user SID, logon session == current logon session,
    ///    Integrity Level &gt;= current process IL, <see cref="IsPeerRestrictionRefused"/>, and <c>!TokenIsAppContainer</c>.
    /// 5. Runs <paramref name="extraCheck"/> (open peer handle, creation time) when supplied and re-queries
    ///    the PID once more. A non-null return value is the refusal code.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static PeerVerificationResult VerifyPeerProcessSecurity(
        uint peerPid,
        uint? expectedPid = null,
        ulong? expectedStartTime100ns = null,
        Func<uint?>? requeryPid = null,
        Func<SafeProcessHandle, ulong, string?>? extraCheck = null)
    {
        if (!OperatingSystem.IsWindows())
        {
            return PeerVerificationResult.Failure("platform-not-supported");
        }
        if (peerPid == 0)
        {
            return PeerVerificationResult.Failure("peer-pid-invalid");
        }
        if (expectedPid.HasValue && peerPid != expectedPid.Value)
        {
            return PeerVerificationResult.Failure("peer-pid-mismatch");
        }

        var procPtr = NativeMethods.OpenProcess(NativeMethods.ProcessQueryLimitedInformation, false, peerPid);
        if (procPtr == IntPtr.Zero)
        {
            return PeerVerificationResult.Failure("peer-open-process-failed");
        }
        using var procHandle = new SafeProcessHandle(procPtr, ownsHandle: true);

        // TOCTOU re-check after OpenProcess pins the kernel process object.
        if (requeryPid is not null)
        {
            var rechecked = requeryPid();
            if (!rechecked.HasValue || rechecked.Value != peerPid)
            {
                return PeerVerificationResult.Failure("peer-pid-changed");
            }
        }

        if (!NativeMethods.GetProcessTimes(
                procHandle.DangerousGetHandle(),
                out var creationTime,
                out _,
                out _,
                out _))
        {
            return PeerVerificationResult.Failure("peer-creation-time-failed");
        }
        var creation100ns = ((ulong)creationTime.dwHighDateTime << 32) | creationTime.dwLowDateTime;
        if (expectedStartTime100ns.HasValue && creation100ns != expectedStartTime100ns.Value)
        {
            return PeerVerificationResult.Failure("peer-start-time-mismatch");
        }

        if (!NativeMethods.OpenProcessToken(
                procHandle.DangerousGetHandle(),
                NativeMethods.TokenQuery,
                out var peerTokenPtr))
        {
            return PeerVerificationResult.Failure("peer-token-open-failed");
        }
        using var peerToken = new SafeAccessTokenHandle(peerTokenPtr);

        var peerSid = string.Empty;
        var peerIl = 0u;
        var tokenRefusal = RefuseWhenTokenQueryFails(() =>
        {
            using var ownToken = OpenCurrentProcessToken();
            peerSid = ReadTokenUserSid(peerToken);
            if (!string.Equals(ReadTokenUserSid(ownToken), peerSid, StringComparison.OrdinalIgnoreCase))
            {
                return "peer-sid-mismatch";
            }
            if (ReadTokenAuthenticationId(ownToken) != ReadTokenAuthenticationId(peerToken))
            {
                return "peer-logon-session-mismatch";
            }
            peerIl = ReadTokenIntegrityLevelRid(peerToken);
            if (peerIl < ReadTokenIntegrityLevelRid(ownToken) || peerIl < SecurityMandatoryMediumRid)
            {
                return "peer-integrity-too-low";
            }
            if (IsPeerRestrictionRefused(
                    peerHasRestrictingSids: HasRestrictingSids(peerToken),
                    peerHasRestrictions: ReadTokenDword(peerToken, NativeMethods.TokenHasRestrictions) != 0,
                    ownHasRestrictions: ReadTokenDword(ownToken, NativeMethods.TokenHasRestrictions) != 0))
            {
                return "peer-token-restricted";
            }
            return ReadTokenDword(peerToken, NativeMethods.TokenIsAppContainer) != 0
                ? "peer-token-appcontainer"
                : null;
        });
        if (tokenRefusal is not null)
        {
            return PeerVerificationResult.Failure(tokenRefusal);
        }

        if (extraCheck is not null)
        {
            if (extraCheck(procHandle, creation100ns) is { } refusal)
            {
                return PeerVerificationResult.Failure(refusal);
            }
            if (requeryPid is not null && requeryPid() != peerPid)
            {
                return PeerVerificationResult.Failure("peer-pid-changed");
            }
        }

        return PeerVerificationResult.Success(new PeerProcessIdentity(
            peerPid,
            creation100ns,
            peerSid,
            peerIl));
    }

    /// <summary>
    /// Run token checks that return a refusal code or null. A query that Windows refuses is itself a
    /// refusal, so one unreadable peer never stops the caller's accept loop.
    /// </summary>
    internal static string? RefuseWhenTokenQueryFails(Func<string?> checks)
    {
        try
        {
            return checks();
        }
        catch (InvalidOperationException)
        {
            return "peer-token-query-failed";
        }
    }

    /// <summary>
    /// <c>TokenHasRestrictions</c> is also set on the filtered token UAC gives an administrator, so it
    /// refuses a peer only when our own token lacks it. Restricting SIDs (<c>IsTokenRestricted</c>)
    /// always refuse.
    /// </summary>
    internal static bool IsPeerRestrictionRefused(
        bool peerHasRestrictingSids,
        bool peerHasRestrictions,
        bool ownHasRestrictions) =>
        peerHasRestrictingSids || (peerHasRestrictions && !ownHasRestrictions);

    /// <summary>
    /// The same test as <c>IsTokenRestricted</c>, read through <c>TokenRestrictedSids</c> so a failed
    /// query throws and is never taken for an unrestricted token.
    /// </summary>
    [SupportedOSPlatform("windows")]
    private static bool HasRestrictingSids(SafeAccessTokenHandle token)
    {
        var buffer = QueryTokenInformationBuffer(token, NativeMethods.TokenRestrictedSids);
        try
        {
            // TOKEN_GROUPS starts with its DWORD GroupCount.
            return Marshal.ReadInt32(buffer) != 0;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    /// <summary>
    /// Query a live named-pipe kernel handle via <c>GetSecurityInfo</c> and verify its
    /// binary <c>SECURITY_DESCRIPTOR</c> directly with <c>EqualSid</c>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static bool VerifyKernelPipeDacl(SafeHandle handle, string expectedSid, bool singleInstance)
    {
        if (!OperatingSystem.IsWindows() || !IsValidSid(expectedSid))
        {
            return false;
        }
        var secInfo = NativeMethods.OwnerSecurityInformation | NativeMethods.DaclSecurityInformation;
        var rc = NativeMethods.GetSecurityInfo(
            handle.DangerousGetHandle(),
            NativeMethods.SeKernelObject,
            secInfo,
            out _,
            out _,
            out _,
            out _,
            out var sdPtr);
        if (rc != 0 || sdPtr == IntPtr.Zero)
        {
            return false;
        }
        using var sdGuard = new SafeLocalAllocHandle(sdPtr);
        ReadOnlySpan<uint> allowedMasks = singleInstance
            ? [PipeSingleInstanceAccessMask]
            : [PipeMultiInstanceAccessMask];
        return ValidateSecurityDescriptorWin32(sdPtr, expectedSid.Trim(), allowedMasks);
    }

    /// <summary>
    /// Query a live kernel object handle via <c>GetSecurityInfo</c> and verify its
    /// binary owner SID directly with <c>EqualSid</c>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static bool VerifyHandleOwnerSid(SafeHandle handle, int objectType, string expectedSid)
    {
        if (!OperatingSystem.IsWindows() || !IsValidSid(expectedSid))
        {
            return false;
        }
        var secInfo = NativeMethods.OwnerSecurityInformation | NativeMethods.DaclSecurityInformation;
        var rc = NativeMethods.GetSecurityInfo(
            handle.DangerousGetHandle(),
            objectType,
            secInfo,
            out _,
            out _,
            out _,
            out _,
            out var sdPtr);
        if (rc != 0 || sdPtr == IntPtr.Zero)
        {
            return false;
        }
        using var sdGuard = new SafeLocalAllocHandle(sdPtr);
        return ValidateRequiredOwnerSdWin32(sdPtr, expectedSid.Trim());
    }

    [SupportedOSPlatform("windows")]
    public static bool VerifyPathNoReparseAndOwnerDacl(string path, string expectedSid)
    {
        if (!OperatingSystem.IsWindows() || string.IsNullOrWhiteSpace(path) || !IsValidSid(expectedSid))
        {
            return false;
        }
        try
        {
            var attrs = NativeMethods.GetFileAttributesW(path);
            if (attrs == NativeMethods.InvalidFileAttributes
                || (attrs & NativeMethods.FileAttributeReparsePoint) != 0)
            {
                return false;
            }
            var secInfo = NativeMethods.OwnerSecurityInformation | NativeMethods.DaclSecurityInformation;
            var rc = NativeMethods.GetNamedSecurityInfoW(
                path,
                NativeMethods.SeFileObject,
                secInfo,
                out _,
                out _,
                out _,
                out _,
                out var sdPtr);
            if (rc != 0 || sdPtr == IntPtr.Zero)
            {
                return false;
            }
            using var sdGuard = new SafeLocalAllocHandle(sdPtr);
            ReadOnlySpan<uint> allowedMasks = [FsGenericAllAccessMask, FsFileAllAccessMask];
            return ValidateSecurityDescriptorWin32(sdPtr, expectedSid.Trim(), allowedMasks);
        }
        catch
        {
            return false;
        }
    }

    [SupportedOSPlatform("windows")]
    public static void CreatePrivateDirectory(string directoryPath, string ownerSid)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("CreatePrivateDirectory requires Windows.");
        }
        var sddl = BuildUserOnlyFsSddl(ownerSid);
        using var sd = CreateSecurityDescriptorFromSddl(sddl);
        var sa = new NativeMethods.SECURITY_ATTRIBUTES
        {
            nLength = Marshal.SizeOf<NativeMethods.SECURITY_ATTRIBUTES>(),
            lpSecurityDescriptor = sd.DangerousGetHandle(),
            bInheritHandle = false,
        };
        if (!NativeMethods.CreateDirectoryW(directoryPath, ref sa))
        {
            var err = Marshal.GetLastWin32Error();
            if (err != NativeMethods.ErrorAlreadyExists)
            {
                throw new IOException($"CreateDirectoryW failed (err={err}).");
            }
            EnsureExistingDirectoryNonReparseAndDpDacl(directoryPath, ownerSid, sd);
            return;
        }
        EnsureExistingDirectoryNonReparseAndDpDacl(directoryPath, ownerSid, sd);
    }

    [SupportedOSPlatform("windows")]
    private static void EnsureExistingDirectoryNonReparseAndDpDacl(
        string directoryPath,
        string ownerSid,
        SafeLocalAllocHandle dpSecurityDescriptor)
    {
        var rawHandle = NativeMethods.CreateFileWNoSec(
            directoryPath,
            NativeMethods.ReadControl | NativeMethods.WriteDac,
            NativeMethods.FileShareRead | NativeMethods.FileShareWrite | NativeMethods.FileShareDelete,
            IntPtr.Zero,
            NativeMethods.OpenExisting,
            NativeMethods.FileFlagBackupSemantics | NativeMethods.FileFlagOpenReparsePoint,
            IntPtr.Zero);
        if (rawHandle == NativeMethods.InvalidHandleValue || rawHandle == IntPtr.Zero)
        {
            throw new UnauthorizedAccessException($"Failed to open private directory for ACL verification (err={Marshal.GetLastWin32Error()}).");
        }
        using var safeDir = new SafeFileHandle(rawHandle, ownsHandle: true);
        if (!NativeMethods.GetFileInformationByHandle(safeDir.DangerousGetHandle(), out var info)
            || (info.dwFileAttributes & NativeMethods.FileAttributeReparsePoint) != 0
            || (info.dwFileAttributes & NativeMethods.FileAttributeDirectory) == 0)
        {
            throw new UnauthorizedAccessException("Private directory failed handle reparse or directory verification.");
        }
        if (!VerifyHandleOwnerOnlyEqualSid(safeDir, NativeMethods.SeFileObject, ownerSid))
        {
            throw new UnauthorizedAccessException("Private directory is owned by another user.");
        }
        if (VerifyHandleOwnerAndFsDacl(safeDir, ownerSid))
        {
            return;
        }
        if (!NativeMethods.SetKernelObjectSecurity(
                safeDir.DangerousGetHandle(),
                NativeMethods.DaclSecurityInformation,
                dpSecurityDescriptor.DangerousGetHandle()))
        {
            throw new UnauthorizedAccessException($"Failed to tighten private directory DACL to owner-only D:P (err={Marshal.GetLastWin32Error()}).");
        }
        if (!VerifyHandleOwnerAndFsDacl(safeDir, ownerSid))
        {
            throw new UnauthorizedAccessException("Private directory failed owner-only D:P ACL verification after tightening.");
        }
    }

    /// <summary>
    /// Verify via Win32 <c>GetSecurityInfo(OWNER_SECURITY_INFORMATION)</c> + <c>EqualSid</c>
    /// that the open handle is owned by <paramref name="expectedSid"/> (binary SID comparison,
    /// zero SDDL string parsing, independent of DACL auto-inherit flags).
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static bool VerifyHandleOwnerOnlyEqualSid(SafeHandle handle, int objectType, string expectedSid)
    {
        if (!OperatingSystem.IsWindows() || handle is null || handle.IsInvalid || !IsValidSid(expectedSid))
        {
            return false;
        }
        if (!NativeMethods.ConvertStringSidToSidW(expectedSid.Trim(), out var expectedSidPtr)
            || expectedSidPtr == IntPtr.Zero)
        {
            return false;
        }
        using var expectedSidGuard = new SafeLocalAllocHandle(expectedSidPtr);
        if (!NativeMethods.IsValidSid(expectedSidPtr))
        {
            return false;
        }

        var rc = NativeMethods.GetSecurityInfo(
            handle.DangerousGetHandle(),
            objectType,
            NativeMethods.OwnerSecurityInformation,
            out var ownerPtr,
            out _,
            out _,
            out _,
            out var sdPtr);
        if (rc != 0 || sdPtr == IntPtr.Zero)
        {
            return false;
        }
        using var sdGuard = new SafeLocalAllocHandle(sdPtr);
        if (!NativeMethods.IsValidSecurityDescriptor(sdPtr) || ownerPtr == IntPtr.Zero || !NativeMethods.IsValidSid(ownerPtr))
        {
            return false;
        }
        return NativeMethods.EqualSid(ownerPtr, expectedSidPtr);
    }

    /// <summary>
    /// Verify via Win32 <c>GetSecurityInfo</c> + <c>EqualSid</c> that an open file handle has
    /// owner matching <paramref name="expectedSid"/> and strict owner-only <c>D:P</c> FS DACL.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static bool VerifyHandleOwnerAndFsDacl(SafeHandle handle, string expectedSid)
    {
        if (!OperatingSystem.IsWindows() || handle is null || handle.IsInvalid || !IsValidSid(expectedSid))
        {
            return false;
        }
        var secInfo = NativeMethods.OwnerSecurityInformation | NativeMethods.DaclSecurityInformation;
        var rc = NativeMethods.GetSecurityInfo(
            handle.DangerousGetHandle(),
            NativeMethods.SeFileObject,
            secInfo,
            out _,
            out _,
            out _,
            out _,
            out var sdPtr);
        if (rc != 0 || sdPtr == IntPtr.Zero)
        {
            return false;
        }
        using var sdGuard = new SafeLocalAllocHandle(sdPtr);
        ReadOnlySpan<uint> allowedMasks = [FsGenericAllAccessMask, FsFileAllAccessMask];
        return ValidateSecurityDescriptorWin32(sdPtr, expectedSid.Trim(), allowedMasks);
    }

    /// <summary>
    /// Verify via Win32 <c>GetNamedSecurityInfoW(OWNER_SECURITY_INFORMATION)</c> + <c>EqualSid</c>
    /// that <paramref name="path"/> is owned by <paramref name="expectedSid"/>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static bool VerifyPathOwnerOnlyEqualSid(string path, string expectedSid)
    {
        if (!OperatingSystem.IsWindows() || string.IsNullOrWhiteSpace(path) || !IsValidSid(expectedSid))
        {
            return false;
        }
        if (!NativeMethods.ConvertStringSidToSidW(expectedSid.Trim(), out var expectedSidPtr)
            || expectedSidPtr == IntPtr.Zero)
        {
            return false;
        }
        using var expectedSidGuard = new SafeLocalAllocHandle(expectedSidPtr);
        if (!NativeMethods.IsValidSid(expectedSidPtr))
        {
            return false;
        }
        var rc = NativeMethods.GetNamedSecurityInfoW(
            path,
            NativeMethods.SeFileObject,
            NativeMethods.OwnerSecurityInformation,
            out var ownerPtr,
            out _,
            out _,
            out _,
            out var sdPtr);
        if (rc != 0 || sdPtr == IntPtr.Zero)
        {
            return false;
        }
        using var sdGuard = new SafeLocalAllocHandle(sdPtr);
        if (!NativeMethods.IsValidSecurityDescriptor(sdPtr) || ownerPtr == IntPtr.Zero || !NativeMethods.IsValidSid(ownerPtr))
        {
            return false;
        }
        return NativeMethods.EqualSid(ownerPtr, expectedSidPtr);
    }

    [SupportedOSPlatform("windows")]
    public static bool VerifyDirectoryChainNoReparse(string directoryPath, int maxDepth = 32)
    {
        if (!OperatingSystem.IsWindows() || string.IsNullOrWhiteSpace(directoryPath) || maxDepth <= 0)
        {
            return false;
        }
        var full = Path.GetFullPath(directoryPath).TrimEnd('\\');
        var current = full;
        var reachedRoot = false;
        for (var depth = 0; depth < maxDepth && !string.IsNullOrEmpty(current); depth++)
        {
            if (current.Length <= 2 && current.EndsWith(':'))
            {
                reachedRoot = true;
                break;
            }
            var attrs = NativeMethods.GetFileAttributesW(current);
            if (attrs == NativeMethods.InvalidFileAttributes)
            {
                var err = Marshal.GetLastWin32Error();
                if (err != NativeMethods.ErrorFileNotFound && err != NativeMethods.ErrorPathNotFound)
                {
                    return false;
                }
            }
            else if ((attrs & NativeMethods.FileAttributeReparsePoint) != 0)
            {
                return false;
            }
            var parent = Path.GetDirectoryName(current);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, current, StringComparison.OrdinalIgnoreCase))
            {
                reachedRoot = true;
                break;
            }
            current = parent.TrimEnd('\\');
        }
        return reachedRoot;
    }

    /// <summary>
    /// Open and read a regular file bounded to <paramref name="maxBytes"/> using an open handle
    /// (<c>FILE_FLAG_OPEN_REPARSE_POINT</c>) so reparse-point, owner SID, and size checks are
    /// bound to the exact file handle read (RFC 0028 W3 S13).
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static (bool Exists, bool Ok, byte[]? Bytes, string? ErrorCode) ReadBoundedPrivateFile(
        string filePath,
        string expectedOwnerSid,
        int maxBytes) =>
        ReadBoundedPrivateFile(filePath, expectedOwnerSid, maxBytes, out _);

    [SupportedOSPlatform("windows")]
    internal static (bool Exists, bool Ok, byte[]? Bytes, string? ErrorCode) ReadBoundedPrivateFile(
        string filePath,
        string expectedOwnerSid,
        int maxBytes,
        out DateTimeOffset? lastWriteTimeUtc)
    {
        lastWriteTimeUtc = null;
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("ReadBoundedPrivateFile requires Windows.");
        }
        if (string.IsNullOrWhiteSpace(filePath) || !IsValidSid(expectedOwnerSid) || maxBytes <= 0)
        {
            return (false, false, null, "invalid-read-arguments");
        }

        var parent = Path.GetDirectoryName(filePath);
        if (string.IsNullOrEmpty(parent) || !VerifyDirectoryChainNoReparse(parent))
        {
            return (true, false, null, "reparse-point-refused");
        }

        var attrs = NativeMethods.GetFileAttributesW(filePath);
        if (attrs == NativeMethods.InvalidFileAttributes)
        {
            var attrErr = Marshal.GetLastWin32Error();
            if (attrErr is NativeMethods.ErrorFileNotFound or NativeMethods.ErrorPathNotFound)
            {
                return (false, true, null, null);
            }
            return (true, false, null, "file-read-failed");
        }
        if ((attrs & NativeMethods.FileAttributeReparsePoint) != 0)
        {
            return (true, false, null, "reparse-point-refused");
        }
        if ((attrs & NativeMethods.FileAttributeDirectory) != 0)
        {
            return (true, false, null, "not-a-regular-file");
        }

        var rawHandle = NativeMethods.CreateFileWNoSec(
            filePath,
            NativeMethods.GenericRead | NativeMethods.ReadControl,
            NativeMethods.FileShareRead | NativeMethods.FileShareWrite | NativeMethods.FileShareDelete,
            IntPtr.Zero,
            NativeMethods.OpenExisting,
            NativeMethods.FileFlagOpenReparsePoint,
            IntPtr.Zero);
        if (rawHandle == NativeMethods.InvalidHandleValue || rawHandle == IntPtr.Zero)
        {
            var openErr = Marshal.GetLastWin32Error();
            if (openErr is NativeMethods.ErrorFileNotFound or NativeMethods.ErrorPathNotFound)
            {
                return (false, true, null, null);
            }
            return (true, false, null, "file-open-failed");
        }

        using var safeFile = new SafeFileHandle(rawHandle, ownsHandle: true);
        if (!NativeMethods.GetFileInformationByHandle(safeFile.DangerousGetHandle(), out var fileInfo))
        {
            return (true, false, null, "file-stat-failed");
        }
        if ((fileInfo.dwFileAttributes & NativeMethods.FileAttributeReparsePoint) != 0)
        {
            return (true, false, null, "reparse-point-refused");
        }
        if ((fileInfo.dwFileAttributes & NativeMethods.FileAttributeDirectory) != 0)
        {
            return (true, false, null, "not-a-regular-file");
        }
        if (fileInfo.nNumberOfLinks != 1)
        {
            return (true, false, null, "hardlink-refused");
        }

        if (!VerifyHandleOwnerOnlyEqualSid(safeFile, NativeMethods.SeFileObject, expectedOwnerSid))
        {
            return (true, false, null, "file-owner-mismatch");
        }

        var reportedSize = ((ulong)fileInfo.nFileSizeHigh << 32) | fileInfo.nFileSizeLow;
        if (reportedSize > (ulong)maxBytes)
        {
            return (true, false, null, "file-too-large");
        }

        var ft = ((long)fileInfo.ftLastWriteTime.dwHighDateTime << 32) | fileInfo.ftLastWriteTime.dwLowDateTime;
        if (ft > 0)
        {
            try
            {
                lastWriteTimeUtc = DateTimeOffset.FromFileTime(ft).ToUniversalTime();
            }
            catch (ArgumentOutOfRangeException)
            {
                lastWriteTimeUtc = null;
            }
        }

        using var ms = new MemoryStream((int)Math.Min(reportedSize, 64 * 1024));
        var chunk = new byte[8192];
        var total = 0;
        while (true)
        {
            var remaining = maxBytes - total;
            var toRead = (uint)Math.Min(chunk.Length, remaining + 1);
            if (!NativeMethods.ReadFile(safeFile.DangerousGetHandle(), chunk, toRead, out var read, IntPtr.Zero))
            {
                return (true, false, null, "file-read-failed");
            }
            if (read == 0)
            {
                break;
            }
            if (total + (int)read > maxBytes)
            {
                return (true, false, null, "file-too-large");
            }
            ms.Write(chunk, 0, (int)read);
            total += (int)read;
        }
        return (true, true, ms.ToArray(), null);
    }

    [SupportedOSPlatform("windows")]
    public static void WritePrivateFileAtomic(string targetPath, ReadOnlySpan<byte> data, string ownerSid) =>
        _ = WritePrivateFileAtomicWithBackup(targetPath, backupPath: null, data, ownerSid);

    /// <summary>
    /// Atomically write <paramref name="data"/> to <paramref name="targetPath"/> under an
    /// explicit owner-only <c>O:&lt;sid&gt;D:P(A;;GA;;;&lt;sid&gt;)</c> NTFS DACL, refusing
    /// reparse points across the directory chain, target, and optional <paramref name="backupPath"/>,
    /// hardening the temp file BEFORE swap via open-handle <c>SetKernelObjectSecurity</c> +
    /// Win32 <c>EqualSid</c> verification, flushing via <c>FlushFileBuffers</c>, and atomically
    /// swapping via <c>ReplaceFileW</c> (<c>MoveFileExW</c> fallback on initial creation).
    ///
    /// Post-replace DACL invariant (RFC 0028 W3b1):
    /// If post-replace <c>D:P</c> re-application or verification fails AFTER <c>ReplaceFileW</c>
    /// already swapped the file on disk:
    /// 1. Roll back deterministically from <paramref name="backupPath"/> (restoring the previous
    ///    generation bytes so the next read fails closed as <c>StaleGeneration</c>), returning
    ///    <see cref="PrivateFileWriteResult.RolledBack"/> so the caller reports failure honestly.
    /// 2. If rollback itself fails (leaving the new sealed file live on disk), NEVER claim the
    ///    write failed: return <see cref="PrivateFileWriteResult.CommittedWithWarning"/> with a
    ///    non-empty warning code so the caller never misreports a live sealed allow as failed.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static PrivateFileWriteResult WritePrivateFileAtomicWithBackup(
        string targetPath,
        string? backupPath,
        ReadOnlySpan<byte> data,
        string ownerSid) =>
        WritePrivateFileAtomicWithBackupInternal(targetPath, backupPath, data, ownerSid);

    [SupportedOSPlatform("windows")]
    internal static PrivateFileWriteResult WritePrivateFileAtomicWithBackupInternal(
        string targetPath,
        string? backupPath,
        ReadOnlySpan<byte> data,
        string ownerSid,
        Action<string, string?>? afterReplaceBeforePostDaclHook = null,
        Func<string, string?, bool>? rollbackOverride = null,
        bool requireParentDpDacl = true,
        byte[]? explicitDpBackupBytes = null,
        bool preserveTargetDacl = false,
        Action<string>? beforeFirstCreateMoveHook = null,
        Func<string, string, string?, int>? replaceFileOverride = null)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("WritePrivateFileAtomicWithBackup requires Windows.");
        }
        var parent = Path.GetDirectoryName(targetPath);
        if (string.IsNullOrEmpty(parent))
        {
            throw new ArgumentException("Target path must have a parent directory.", nameof(targetPath));
        }
        if (!VerifyDirectoryChainNoReparse(parent))
        {
            throw new UnauthorizedAccessException("Parent directory chain contains a reparse point.");
        }
        if (backupPath is not null)
        {
            var backupParent = Path.GetDirectoryName(backupPath);
            if (!string.Equals(
                    Path.GetFullPath(parent).TrimEnd('\\'),
                    Path.GetFullPath(backupParent ?? string.Empty).TrimEnd('\\'),
                    StringComparison.OrdinalIgnoreCase))
            {
                throw new ArgumentException("Backup file must reside in the same directory as the target file.", nameof(backupPath));
            }
        }

        if (requireParentDpDacl)
        {
            CreatePrivateDirectory(parent, ownerSid);
        }
        else
        {
            EnsureExistingOrCreatePrivateDirectory(parent, ownerSid);
        }

        var sddl = BuildUserOnlyFsSddl(ownerSid);
        using var sd = CreateSecurityDescriptorFromSddl(sddl);

        // Needed only when the replacement ends as a plain move, which brings the temp file's own DACL.
        using var originalDacl = preserveTargetDacl ? TryReadDaclWin32(targetPath) : null;

        var existingAttrs = NativeMethods.GetFileAttributesW(targetPath);
        var targetExists = existingAttrs != NativeMethods.InvalidFileAttributes;
        if (targetExists)
        {
            if ((existingAttrs & NativeMethods.FileAttributeReparsePoint) != 0
                || (existingAttrs & NativeMethods.FileAttributeDirectory) != 0)
            {
                throw new UnauthorizedAccessException("Refusing to overwrite target file failing reparse check.");
            }
            if (preserveTargetDacl)
            {
                // Preserve third-party target DACL untouched; verify non-reparse, single hardlink, and owner SID.
                VerifyExistingFileNonReparseSingleLinkAndOwner(targetPath, ownerSid);
            }
            else
            {
                EnsureExistingFileNonReparseAndDpDacl(targetPath, ownerSid, sd);
            }
        }

        if (backupPath is not null)
        {
            var bakAttrs = NativeMethods.GetFileAttributesW(backupPath);
            if (bakAttrs != NativeMethods.InvalidFileAttributes)
            {
                if ((bakAttrs & NativeMethods.FileAttributeReparsePoint) != 0
                    || (bakAttrs & NativeMethods.FileAttributeDirectory) != 0)
                {
                    throw new UnauthorizedAccessException("Refusing to overwrite backup file failing reparse check.");
                }
                VerifyExistingFileNonReparseSingleLinkAndOwner(backupPath, ownerSid);
            }
        }

        var useExplicitBackup = targetExists && backupPath is not null && explicitDpBackupBytes is not null;
        var createdExplicitBackup = false;
        var tmpName = $"{Path.GetFileName(targetPath)}.tmp-{Guid.NewGuid():N}";
        var tmpPath = Path.Combine(parent, tmpName);
        var sa = new NativeMethods.SECURITY_ATTRIBUTES
        {
            nLength = Marshal.SizeOf<NativeMethods.SECURITY_ATTRIBUTES>(),
            lpSecurityDescriptor = sd.DangerousGetHandle(),
            bInheritHandle = false,
        };

        var swapped = false;
        var keepCopies = false;
        try
        {
            if (useExplicitBackup)
            {
                // Create same-dir backup file with explicit O:<sid>D:P SECURITY_ATTRIBUTES BEFORE
                // writing a single byte so sensitive tokens are never momentarily readable by others.
                WriteNewProtectedFileWin32(backupPath!, explicitDpBackupBytes!, ownerSid, sd, ref sa);
                createdExplicitBackup = true;
            }

            WriteNewProtectedFileWin32(tmpPath, data, ownerSid, sd, ref sa);

            if (targetExists)
            {
                var replaceErr = ReplaceOrCompleteMoveWin32(
                    targetPath,
                    tmpPath,
                    useExplicitBackup ? null : backupPath,
                    out var completedByMove,
                    replaceFileOverride);
                if (replaceErr != 0)
                {
                    // Nothing is left at the target and the new content could not be moved there: put the
                    // previous content back. If that fails too, keep every copy on disk.
                    if (PathIsMissingWin32(targetPath))
                    {
                        if (backupPath is null
                            || !NativeMethods.MoveFileExW(backupPath, targetPath, NativeMethods.MovefileWriteThrough))
                        {
                            keepCopies = true;
                        }
                        else if (preserveTargetDacl)
                        {
                            _ = TryApplyDaclWin32(targetPath, originalDacl);
                        }
                    }
                    throw new IOException($"ReplaceFileW failed (err={replaceErr}).");
                }
                swapped = true;
                var daclKept = !completedByMove || !preserveTargetDacl || TryApplyDaclWin32(targetPath, originalDacl);

                try
                {
                    afterReplaceBeforePostDaclHook?.Invoke(targetPath, backupPath);

                    if (preserveTargetDacl)
                    {
                        // ReplaceFileW preserves the target's existing DACL; verify non-reparse, single link, and owner.
                        VerifyExistingFileNonReparseSingleLinkAndOwner(targetPath, ownerSid);
                    }
                    else
                    {
                        EnsureExistingFileNonReparseAndDpDacl(targetPath, ownerSid, sd);
                        if (!VerifyPathNoReparseAndOwnerDacl(targetPath, ownerSid))
                        {
                            throw new UnauthorizedAccessException("Replaced target file failed owner-only D:P ACL verification.");
                        }
                    }
                    if (backupPath is not null)
                    {
                        EnsureExistingFileNonReparseAndDpDacl(backupPath, ownerSid, sd);
                        if (!VerifyPathNoReparseAndOwnerDacl(backupPath, ownerSid))
                        {
                            throw new UnauthorizedAccessException("Backup file failed owner-only D:P ACL verification.");
                        }
                    }
                    return daclKept
                        ? PrivateFileWriteResult.Ok
                        : PrivateFileWriteResult.CommittedWithWarning("post-replace-dacl-warning");
                }
                catch
                {
                    var rolledBack = rollbackOverride is not null
                        ? rollbackOverride(targetPath, backupPath)
                        : TryRollbackFromBackupWin32(targetPath, backupPath, ownerSid, sd, preserveTargetDacl, originalDacl);
                    return rolledBack
                        ? PrivateFileWriteResult.RolledBack("post-replace-dacl-rolled-back")
                        : PrivateFileWriteResult.CommittedWithWarning("post-replace-dacl-warning");
                }
            }
            else
            {
                beforeFirstCreateMoveHook?.Invoke(targetPath);

                // First-time create: NEVER pass MOVEFILE_REPLACE_EXISTING so a concurrently created
                // target file cannot be clobbered.
                if (!NativeMethods.MoveFileExW(
                        tmpPath,
                        targetPath,
                        NativeMethods.MovefileWriteThrough))
                {
                    var err = Marshal.GetLastWin32Error();
                    if (err is NativeMethods.ErrorAlreadyExists or NativeMethods.ErrorFileExists)
                    {
                        throw new ConcurrentFileCreateException("Target file appeared concurrently during first-time create.");
                    }
                    throw new IOException($"MoveFileExW failed (err={err}).");
                }
                swapped = true;

                try
                {
                    afterReplaceBeforePostDaclHook?.Invoke(targetPath, null);
                    EnsureExistingFileNonReparseAndDpDacl(targetPath, ownerSid, sd);
                    if (!VerifyPathNoReparseAndOwnerDacl(targetPath, ownerSid))
                    {
                        throw new UnauthorizedAccessException("Created target file failed owner-only D:P ACL verification.");
                    }
                    return PrivateFileWriteResult.Ok;
                }
                catch
                {
                    var rolledBack = rollbackOverride is not null
                        ? rollbackOverride(targetPath, null)
                        : TryRemoveNewlyCreatedTargetWin32(targetPath);
                    return rolledBack
                        ? PrivateFileWriteResult.RolledBack("post-replace-dacl-rolled-back")
                        : PrivateFileWriteResult.CommittedWithWarning("post-replace-dacl-warning");
                }
            }
        }
        catch
        {
            if (!swapped && !keepCopies)
            {
                TryDeleteFileQuietly(tmpPath);
                if (createdExplicitBackup && backupPath is not null)
                {
                    TryDeleteFileQuietly(backupPath);
                }
            }
            throw;
        }
    }

    /// <summary>
    /// <c>ReplaceFileW</c> can fail after it has already moved the replaced file away (errors 1176 and
    /// 1177), which leaves nothing at <paramref name="targetPath"/>. In that state, finish the
    /// replacement with a plain move and set <paramref name="completedByMove"/>. Returns 0 on success,
    /// otherwise the <c>ReplaceFileW</c> error.
    /// </summary>
    [SupportedOSPlatform("windows")]
    private static int ReplaceOrCompleteMoveWin32(
        string targetPath,
        string replacementPath,
        string? backupPath,
        out bool completedByMove,
        Func<string, string, string?, int>? replaceFileOverride = null)
    {
        completedByMove = false;
        int err;
        if (replaceFileOverride is not null)
        {
            err = replaceFileOverride(targetPath, replacementPath, backupPath);
        }
        else if (NativeMethods.ReplaceFileW(
            targetPath,
            replacementPath,
            backupPath,
            NativeMethods.ReplacefileWriteThrough | NativeMethods.ReplacefileIgnoreMergeErrors,
            IntPtr.Zero,
            IntPtr.Zero))
        {
            err = 0;
        }
        else
        {
            err = Marshal.GetLastWin32Error();
            if (err == 0)
            {
                err = -1;
            }
        }

        if (err != 0
            && PathIsMissingWin32(targetPath)
            && NativeMethods.MoveFileExW(replacementPath, targetPath, NativeMethods.MovefileWriteThrough))
        {
            completedByMove = true;
            return 0;
        }
        return err;
    }

    /// <summary>Read the DACL of <paramref name="path"/>, or null when it is absent or unreadable.</summary>
    [SupportedOSPlatform("windows")]
    private static SafeLocalAllocHandle? TryReadDaclWin32(string path)
    {
        var rc = NativeMethods.GetNamedSecurityInfoW(
            path,
            NativeMethods.SeFileObject,
            NativeMethods.DaclSecurityInformation,
            out _,
            out _,
            out _,
            out _,
            out var sdPtr);
        return rc == 0 && sdPtr != IntPtr.Zero ? new SafeLocalAllocHandle(sdPtr) : null;
    }

    /// <summary>Put a DACL read by <see cref="TryReadDaclWin32"/> on the regular file now at <paramref name="path"/>.</summary>
    [SupportedOSPlatform("windows")]
    private static bool TryApplyDaclWin32(string path, SafeLocalAllocHandle? dacl)
    {
        if (dacl is null || !NativeMethods.GetSecurityDescriptorControl(dacl.DangerousGetHandle(), out var control, out _))
        {
            return false;
        }
        // Windows keeps the auto-inherited flag on write only when the request flag is set with it.
        if ((control & NativeMethods.SeDaclAutoInherited) != 0
            && !NativeMethods.SetSecurityDescriptorControl(
                dacl.DangerousGetHandle(),
                NativeMethods.SeDaclAutoInheritReq,
                NativeMethods.SeDaclAutoInheritReq))
        {
            return false;
        }

        var rawHandle = NativeMethods.CreateFileWNoSec(
            path,
            NativeMethods.ReadControl | NativeMethods.WriteDac,
            NativeMethods.FileShareRead | NativeMethods.FileShareWrite | NativeMethods.FileShareDelete,
            IntPtr.Zero,
            NativeMethods.OpenExisting,
            NativeMethods.FileFlagOpenReparsePoint,
            IntPtr.Zero);
        if (rawHandle == NativeMethods.InvalidHandleValue || rawHandle == IntPtr.Zero)
        {
            return false;
        }
        using var file = new SafeFileHandle(rawHandle, ownsHandle: true);
        return NativeMethods.GetFileInformationByHandle(file.DangerousGetHandle(), out var info)
            && (info.dwFileAttributes & (NativeMethods.FileAttributeReparsePoint | NativeMethods.FileAttributeDirectory)) == 0
            && NativeMethods.SetKernelObjectSecurity(
                file.DangerousGetHandle(),
                NativeMethods.DaclSecurityInformation,
                dacl.DangerousGetHandle());
    }

    [SupportedOSPlatform("windows")]
    private static bool PathIsMissingWin32(string path) =>
        NativeMethods.GetFileAttributesW(path) == NativeMethods.InvalidFileAttributes
        && Marshal.GetLastWin32Error() is NativeMethods.ErrorFileNotFound or NativeMethods.ErrorPathNotFound;

    [SupportedOSPlatform("windows")]
    private static void WriteNewProtectedFileWin32(
        string filePath,
        ReadOnlySpan<byte> data,
        string ownerSid,
        SafeLocalAllocHandle sd,
        ref NativeMethods.SECURITY_ATTRIBUTES sa)
    {
        var handle = NativeMethods.CreateFileW(
            filePath,
            NativeMethods.GenericWrite | NativeMethods.ReadControl | NativeMethods.WriteDac,
            0,
            ref sa,
            NativeMethods.CreateNew,
            NativeMethods.FileAttributeNormal | NativeMethods.FileFlagWriteThrough,
            IntPtr.Zero);
        if (handle == NativeMethods.InvalidHandleValue || handle == IntPtr.Zero)
        {
            throw new IOException($"CreateFileW failed (err={Marshal.GetLastWin32Error()}).");
        }
        using var safeFile = new SafeFileHandle(handle, ownsHandle: true);
        if (!VerifyHandleOwnerAndFsDacl(safeFile, ownerSid))
        {
            if (!NativeMethods.SetKernelObjectSecurity(
                    safeFile.DangerousGetHandle(),
                    NativeMethods.DaclSecurityInformation,
                    sd.DangerousGetHandle())
                || !VerifyHandleOwnerAndFsDacl(safeFile, ownerSid))
            {
                throw new UnauthorizedAccessException("New file failed owner-only D:P ACL verification.");
            }
        }

        var buffer = data.ToArray();
        var writtenTotal = 0;
        while (writtenTotal < buffer.Length)
        {
            var slice = writtenTotal == 0 ? buffer : buffer.AsSpan(writtenTotal).ToArray();
            if (!NativeMethods.WriteFile(
                    safeFile.DangerousGetHandle(),
                    slice,
                    (uint)slice.Length,
                    out var written,
                    IntPtr.Zero) || written == 0)
            {
                throw new IOException($"WriteFile failed (err={Marshal.GetLastWin32Error()}).");
            }
            writtenTotal += (int)written;
        }
        if (!NativeMethods.FlushFileBuffers(safeFile.DangerousGetHandle()))
        {
            throw new IOException($"FlushFileBuffers failed (err={Marshal.GetLastWin32Error()}).");
        }
    }

    [SupportedOSPlatform("windows")]
    private static void EnsureExistingOrCreatePrivateDirectory(string directoryPath, string ownerSid)
    {
        var full = Path.GetFullPath(directoryPath).TrimEnd('\\');
        var attrs = NativeMethods.GetFileAttributesW(full);
        if (attrs != NativeMethods.InvalidFileAttributes)
        {
            if ((attrs & NativeMethods.FileAttributeReparsePoint) != 0
                || (attrs & NativeMethods.FileAttributeDirectory) == 0)
            {
                throw new UnauthorizedAccessException("Parent directory failed reparse or directory verification.");
            }
            return;
        }

        var missingSegments = new System.Collections.Generic.Stack<string>();
        var current = full;
        while (!string.IsNullOrEmpty(current) && !(current.Length <= 2 && current.EndsWith(':')))
        {
            var curAttrs = NativeMethods.GetFileAttributesW(current);
            if (curAttrs != NativeMethods.InvalidFileAttributes)
            {
                if ((curAttrs & NativeMethods.FileAttributeReparsePoint) != 0
                    || (curAttrs & NativeMethods.FileAttributeDirectory) == 0)
                {
                    throw new UnauthorizedAccessException("Ancestor directory failed reparse or directory verification.");
                }
                break;
            }
            missingSegments.Push(current);
            var parent = Path.GetDirectoryName(current);
            if (string.IsNullOrEmpty(parent) || string.Equals(parent, current, StringComparison.OrdinalIgnoreCase))
            {
                break;
            }
            current = parent.TrimEnd('\\');
        }

        while (missingSegments.Count > 0)
        {
            CreatePrivateDirectory(missingSegments.Pop(), ownerSid);
        }
    }

    /// <summary>
    /// Delete a regular file strictly if its parent chain is reparse-free and the open handle
    /// is NOT a reparse point, NOT a directory, has <c>nNumberOfLinks == 1</c>, and is owned by
    /// <paramref name="ownerSid"/> via binary <c>EqualSid</c>. Deletes directly through that
    /// verified open handle via <c>SetFileInformationByHandle(FileDispositionInfo)</c>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static bool TryDeleteOwnedNonReparseFile(string filePath, string ownerSid)
    {
        if (!OperatingSystem.IsWindows() || string.IsNullOrWhiteSpace(filePath) || !IsValidSid(ownerSid))
        {
            return false;
        }
        var parent = Path.GetDirectoryName(filePath);
        if (string.IsNullOrEmpty(parent) || !VerifyDirectoryChainNoReparse(parent))
        {
            return false;
        }
        var rawHandle = NativeMethods.CreateFileWNoSec(
            filePath,
            NativeMethods.Delete | NativeMethods.ReadControl,
            NativeMethods.FileShareRead | NativeMethods.FileShareWrite | NativeMethods.FileShareDelete,
            IntPtr.Zero,
            NativeMethods.OpenExisting,
            NativeMethods.FileFlagOpenReparsePoint,
            IntPtr.Zero);
        if (rawHandle == NativeMethods.InvalidHandleValue || rawHandle == IntPtr.Zero)
        {
            return false;
        }
        using var safeFile = new SafeFileHandle(rawHandle, ownsHandle: true);
        if (!NativeMethods.GetFileInformationByHandle(safeFile.DangerousGetHandle(), out var info)
            || (info.dwFileAttributes & NativeMethods.FileAttributeReparsePoint) != 0
            || (info.dwFileAttributes & NativeMethods.FileAttributeDirectory) != 0
            || info.nNumberOfLinks != 1
            || !VerifyHandleOwnerOnlyEqualSid(safeFile, NativeMethods.SeFileObject, ownerSid))
        {
            return false;
        }
        var disp = new NativeMethods.FILE_DISPOSITION_INFO { DeleteFile = 1 };
        return NativeMethods.SetFileInformationByHandle(
            safeFile.DangerousGetHandle(),
            NativeMethods.FileDispositionInfo,
            ref disp,
            (uint)Marshal.SizeOf<NativeMethods.FILE_DISPOSITION_INFO>());
    }

    private static void TryDeleteFileQuietly(string filePath)
    {
        try
        {
            if (File.Exists(filePath))
            {
                File.Delete(filePath);
            }
        }
        catch
        {
            // Best-effort cleanup of temp/backup file on pre-swap error.
        }
    }

    [SupportedOSPlatform("windows")]
    private static bool TryRollbackFromBackupWin32(
        string targetPath,
        string? backupPath,
        string ownerSid,
        SafeLocalAllocHandle dpSecurityDescriptor,
        bool preserveTargetDacl = false,
        SafeLocalAllocHandle? originalDacl = null)
    {
        if (string.IsNullOrEmpty(backupPath))
        {
            return false;
        }
        try
        {
            if (preserveTargetDacl)
            {
                VerifyExistingFileNonReparseSingleLinkAndOwner(backupPath, ownerSid);
                if (ReplaceOrCompleteMoveWin32(targetPath, backupPath, null, out var completedByMove) != 0)
                {
                    return false;
                }
                if (completedByMove)
                {
                    _ = TryApplyDaclWin32(targetPath, originalDacl);
                }
                VerifyExistingFileNonReparseSingleLinkAndOwner(targetPath, ownerSid);
                return true;
            }

            // Tighten & verify D:P on backupPath BEFORE touching targetPath, then copy backupPath
            // to a same-directory D:P temp file and swap while retaining backupPath until
            // post-restore verification succeeds. NEVER delete targetPath inside rollback!
            EnsureExistingFileNonReparseAndDpDacl(backupPath, ownerSid, dpSecurityDescriptor);
            if (!VerifyPathNoReparseAndOwnerDacl(backupPath, ownerSid))
            {
                return false;
            }

            var parent = Path.GetDirectoryName(targetPath);
            if (string.IsNullOrEmpty(parent) || !VerifyDirectoryChainNoReparse(parent))
            {
                return false;
            }

            var restoreTmpPath = Path.Combine(parent, $"{Path.GetFileName(targetPath)}.rollback-{Guid.NewGuid():N}");
            var sa = new NativeMethods.SECURITY_ATTRIBUTES
            {
                nLength = Marshal.SizeOf<NativeMethods.SECURITY_ATTRIBUTES>(),
                lpSecurityDescriptor = dpSecurityDescriptor.DangerousGetHandle(),
                bInheritHandle = false,
            };

            var swapped = false;
            try
            {
                CopyProtectedBackupToTempWin32(backupPath, restoreTmpPath, ownerSid, dpSecurityDescriptor, ref sa);

                if (!NativeMethods.MoveFileExW(
                        restoreTmpPath,
                        targetPath,
                        NativeMethods.MovefileReplaceExisting | NativeMethods.MovefileWriteThrough))
                {
                    return false;
                }
                swapped = true;

                // Post-restore D:P verification: if this fails, leave files intact and return false
                // (never delete targetPath or backupPath and never falsely report RolledBack).
                EnsureExistingFileNonReparseAndDpDacl(targetPath, ownerSid, dpSecurityDescriptor);
                if (!VerifyPathNoReparseAndOwnerDacl(targetPath, ownerSid))
                {
                    return false;
                }

                // Post-restore verification succeeded; best-effort cleanup of the now-redundant .bak copy.
                _ = TryDeleteOwnedNonReparseFile(backupPath, ownerSid);
                return true;
            }
            finally
            {
                if (!swapped)
                {
                    TryDeleteFileQuietly(restoreTmpPath);
                }
            }
        }
        catch
        {
            return false;
        }
    }

    [SupportedOSPlatform("windows")]
    private static void CopyProtectedBackupToTempWin32(
        string backupPath,
        string tempPath,
        string ownerSid,
        SafeLocalAllocHandle dpSecurityDescriptor,
        ref NativeMethods.SECURITY_ATTRIBUTES sa)
    {
        var srcRaw = NativeMethods.CreateFileWNoSec(
            backupPath,
            NativeMethods.GenericRead | NativeMethods.ReadControl,
            NativeMethods.FileShareRead,
            IntPtr.Zero,
            NativeMethods.OpenExisting,
            NativeMethods.FileFlagOpenReparsePoint,
            IntPtr.Zero);
        if (srcRaw == NativeMethods.InvalidHandleValue || srcRaw == IntPtr.Zero)
        {
            throw new IOException($"Failed to open backup file for rollback copy (err={Marshal.GetLastWin32Error()}).");
        }
        using var srcHandle = new SafeFileHandle(srcRaw, ownsHandle: true);
        if (!NativeMethods.GetFileInformationByHandle(srcHandle.DangerousGetHandle(), out var srcInfo)
            || (srcInfo.dwFileAttributes & NativeMethods.FileAttributeReparsePoint) != 0
            || (srcInfo.dwFileAttributes & NativeMethods.FileAttributeDirectory) != 0
            || srcInfo.nNumberOfLinks != 1
            || !VerifyHandleOwnerAndFsDacl(srcHandle, ownerSid))
        {
            throw new UnauthorizedAccessException("Backup file failed handle non-reparse/single-link/D:P verification before rollback.");
        }

        var dstRaw = NativeMethods.CreateFileW(
            tempPath,
            NativeMethods.GenericWrite | NativeMethods.ReadControl | NativeMethods.WriteDac,
            0,
            ref sa,
            NativeMethods.CreateNew,
            NativeMethods.FileAttributeNormal | NativeMethods.FileFlagWriteThrough,
            IntPtr.Zero);
        if (dstRaw == NativeMethods.InvalidHandleValue || dstRaw == IntPtr.Zero)
        {
            throw new IOException($"Failed to create rollback temp file (err={Marshal.GetLastWin32Error()}).");
        }
        using var dstHandle = new SafeFileHandle(dstRaw, ownsHandle: true);
        if (!VerifyHandleOwnerAndFsDacl(dstHandle, ownerSid))
        {
            if (!NativeMethods.SetKernelObjectSecurity(
                    dstHandle.DangerousGetHandle(),
                    NativeMethods.DaclSecurityInformation,
                    dpSecurityDescriptor.DangerousGetHandle())
                || !VerifyHandleOwnerAndFsDacl(dstHandle, ownerSid))
            {
                throw new UnauthorizedAccessException("Rollback temp file failed owner-only D:P ACL verification.");
            }
        }

        var buffer = new byte[8192];
        while (true)
        {
            if (!NativeMethods.ReadFile(srcHandle.DangerousGetHandle(), buffer, (uint)buffer.Length, out var read, IntPtr.Zero))
            {
                throw new IOException($"ReadFile on backup failed during rollback (err={Marshal.GetLastWin32Error()}).");
            }
            if (read == 0)
            {
                break;
            }
            var offset = 0;
            while (offset < (int)read)
            {
                var toWrite = offset == 0 && (int)read == buffer.Length
                    ? buffer
                    : buffer.AsSpan(offset, (int)read - offset).ToArray();
                if (!NativeMethods.WriteFile(
                        dstHandle.DangerousGetHandle(),
                        toWrite,
                        (uint)toWrite.Length,
                        out var written,
                        IntPtr.Zero) || written == 0)
                {
                    throw new IOException($"WriteFile on rollback temp failed (err={Marshal.GetLastWin32Error()}).");
                }
                offset += (int)written;
            }
        }
        if (!NativeMethods.FlushFileBuffers(dstHandle.DangerousGetHandle()))
        {
            throw new IOException($"FlushFileBuffers on rollback temp failed (err={Marshal.GetLastWin32Error()}).");
        }
    }

    [SupportedOSPlatform("windows")]
    private static bool TryRemoveNewlyCreatedTargetWin32(string targetPath)
    {
        try
        {
            if (File.Exists(targetPath))
            {
                File.Delete(targetPath);
            }
            return !File.Exists(targetPath);
        }
        catch
        {
            return false;
        }
    }

    [SupportedOSPlatform("windows")]
    private static void VerifyExistingFileNonReparseSingleLinkAndOwner(string filePath, string ownerSid)
    {
        var rawHandle = NativeMethods.CreateFileWNoSec(
            filePath,
            NativeMethods.ReadControl,
            NativeMethods.FileShareRead | NativeMethods.FileShareWrite | NativeMethods.FileShareDelete,
            IntPtr.Zero,
            NativeMethods.OpenExisting,
            NativeMethods.FileFlagOpenReparsePoint,
            IntPtr.Zero);
        if (rawHandle == NativeMethods.InvalidHandleValue || rawHandle == IntPtr.Zero)
        {
            throw new UnauthorizedAccessException($"Failed to open existing target for verification (err={Marshal.GetLastWin32Error()}).");
        }
        using var safeFile = new SafeFileHandle(rawHandle, ownsHandle: true);
        if (!NativeMethods.GetFileInformationByHandle(safeFile.DangerousGetHandle(), out var info)
            || (info.dwFileAttributes & NativeMethods.FileAttributeReparsePoint) != 0
            || (info.dwFileAttributes & NativeMethods.FileAttributeDirectory) != 0)
        {
            throw new UnauthorizedAccessException("Refusing to overwrite target file failing handle reparse check.");
        }
        if (info.nNumberOfLinks != 1)
        {
            throw new UnauthorizedAccessException("hardlink-refused");
        }
        if (!VerifyHandleOwnerOnlyEqualSid(safeFile, NativeMethods.SeFileObject, ownerSid))
        {
            throw new UnauthorizedAccessException("Refusing to overwrite target file owned by another user.");
        }
    }

    [SupportedOSPlatform("windows")]
    private static void EnsureExistingFileNonReparseAndDpDacl(
        string filePath,
        string ownerSid,
        SafeLocalAllocHandle dpSecurityDescriptor)
    {
        var rawHandle = NativeMethods.CreateFileWNoSec(
            filePath,
            NativeMethods.ReadControl | NativeMethods.WriteDac,
            NativeMethods.FileShareRead | NativeMethods.FileShareWrite | NativeMethods.FileShareDelete,
            IntPtr.Zero,
            NativeMethods.OpenExisting,
            NativeMethods.FileFlagOpenReparsePoint,
            IntPtr.Zero);
        if (rawHandle == NativeMethods.InvalidHandleValue || rawHandle == IntPtr.Zero)
        {
            throw new UnauthorizedAccessException($"Failed to open existing target for ACL verification (err={Marshal.GetLastWin32Error()}).");
        }
        using var safeFile = new SafeFileHandle(rawHandle, ownsHandle: true);
        if (!NativeMethods.GetFileInformationByHandle(safeFile.DangerousGetHandle(), out var info)
            || (info.dwFileAttributes & NativeMethods.FileAttributeReparsePoint) != 0
            || (info.dwFileAttributes & NativeMethods.FileAttributeDirectory) != 0)
        {
            throw new UnauthorizedAccessException("Refusing to overwrite target file failing handle reparse check.");
        }
        if (info.nNumberOfLinks != 1)
        {
            throw new UnauthorizedAccessException("hardlink-refused");
        }
        if (!VerifyHandleOwnerOnlyEqualSid(safeFile, NativeMethods.SeFileObject, ownerSid))
        {
            throw new UnauthorizedAccessException("Refusing to overwrite target file owned by another user.");
        }
        if (VerifyHandleOwnerAndFsDacl(safeFile, ownerSid))
        {
            return;
        }
        if (!NativeMethods.SetKernelObjectSecurity(
                safeFile.DangerousGetHandle(),
                NativeMethods.DaclSecurityInformation,
                dpSecurityDescriptor.DangerousGetHandle()))
        {
            throw new UnauthorizedAccessException($"Failed to tighten existing target DACL to owner-only D:P (err={Marshal.GetLastWin32Error()}).");
        }
    }

    [SupportedOSPlatform("windows")]
    internal static SafeAccessTokenHandle OpenCurrentProcessToken()
    {
        if (!NativeMethods.OpenProcessToken(
                NativeMethods.GetCurrentProcess(),
                NativeMethods.TokenQuery,
                out var tokenPtr))
        {
            throw new InvalidOperationException($"OpenProcessToken(current) failed (err={Marshal.GetLastWin32Error()}).");
        }
        return new SafeAccessTokenHandle(tokenPtr);
    }

    [SupportedOSPlatform("windows")]
    internal static string ReadTokenUserSid(SafeAccessTokenHandle token)
    {
        var buffer = QueryTokenInformationBuffer(token, NativeMethods.TokenUser);
        try
        {
            var sidPtr = Marshal.ReadIntPtr(buffer);
            if (!NativeMethods.ConvertSidToStringSidW(sidPtr, out var strPtr))
            {
                throw new InvalidOperationException($"ConvertSidToStringSidW failed (err={Marshal.GetLastWin32Error()}).");
            }
            using var strGuard = new SafeLocalAllocHandle(strPtr);
            return Marshal.PtrToStringUni(strPtr) ?? throw new InvalidOperationException("Empty user SID.");
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    [SupportedOSPlatform("windows")]
    private static ulong ReadTokenAuthenticationId(SafeAccessTokenHandle token)
    {
        var buffer = QueryTokenInformationBuffer(token, NativeMethods.TokenStatistics);
        try
        {
            var stats = Marshal.PtrToStructure<NativeMethods.TOKEN_STATISTICS>(buffer);
            return ((ulong)(uint)stats.AuthenticationId.HighPart << 32) | stats.AuthenticationId.LowPart;
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    [SupportedOSPlatform("windows")]
    private static uint ReadTokenIntegrityLevelRid(SafeAccessTokenHandle token)
    {
        var buffer = QueryTokenInformationBuffer(token, NativeMethods.TokenIntegrityLevel);
        try
        {
            var sidPtr = Marshal.ReadIntPtr(buffer);
            var subAuthCountPtr = NativeMethods.GetSidSubAuthorityCount(sidPtr);
            if (subAuthCountPtr == IntPtr.Zero)
            {
                throw new InvalidOperationException("GetSidSubAuthorityCount failed.");
            }
            var count = Marshal.ReadByte(subAuthCountPtr);
            if (count == 0)
            {
                throw new InvalidOperationException("Integrity SID has zero sub-authorities.");
            }
            var ridPtr = NativeMethods.GetSidSubAuthority(sidPtr, (uint)(count - 1));
            return (uint)Marshal.ReadInt32(ridPtr);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    [SupportedOSPlatform("windows")]
    private static uint ReadTokenDword(SafeAccessTokenHandle token, int infoClass)
    {
        var buffer = Marshal.AllocHGlobal(sizeof(uint));
        try
        {
            Marshal.WriteInt32(buffer, 0);
            if (!NativeMethods.GetTokenInformation(
                    token.DangerousGetHandle(),
                    infoClass,
                    buffer,
                    sizeof(uint),
                    out var retLen))
            {
                throw new InvalidOperationException($"GetTokenInformation({infoClass}) failed (err={Marshal.GetLastWin32Error()}).");
            }
            if (retLen == 1)
            {
                return Marshal.ReadByte(buffer);
            }
            return (uint)Marshal.ReadInt32(buffer);
        }
        finally
        {
            Marshal.FreeHGlobal(buffer);
        }
    }

    [SupportedOSPlatform("windows")]
    private static IntPtr QueryTokenInformationBuffer(SafeAccessTokenHandle token, int infoClass)
    {
        NativeMethods.GetTokenInformation(token.DangerousGetHandle(), infoClass, IntPtr.Zero, 0, out var needed);
        if (needed == 0)
        {
            throw new InvalidOperationException($"GetTokenInformation({infoClass}) returned 0 bytes (err={Marshal.GetLastWin32Error()}).");
        }
        var buf = Marshal.AllocHGlobal((int)needed);
        if (!NativeMethods.GetTokenInformation(token.DangerousGetHandle(), infoClass, buf, needed, out _))
        {
            Marshal.FreeHGlobal(buf);
            throw new InvalidOperationException($"GetTokenInformation({infoClass}) failed (err={Marshal.GetLastWin32Error()}).");
        }
        return buf;
    }

    internal static class NativeMethods
    {
        internal const uint SddlRevision1 = 1;
        internal const uint OwnerSecurityInformation = 0x00000001;
        internal const uint DaclSecurityInformation = 0x00000004;
        internal const ushort SeDaclPresent = 0x0004;
        internal const ushort SeDaclDefaulted = 0x0008;
        internal const ushort SeSaclPresent = 0x0010;
        internal const ushort SeDaclAutoInheritReq = 0x0100;
        internal const ushort SeDaclAutoInherited = 0x0400;
        internal const ushort SeDaclProtected = 0x1000;
        internal const int AclSizeInformation = 2;
        internal const byte AccessAllowedAceType = 0;
        internal const int SeFileObject = 1;
        internal const int SeKernelObject = 6;
        internal const uint ProcessQueryLimitedInformation = 0x1000;
        internal const uint TokenQuery = 0x0008;
        internal const int TokenUser = 1;
        internal const int TokenStatistics = 10;
        internal const int TokenRestrictedSids = 11;
        internal const int TokenHasRestrictions = 21;
        internal const int TokenIntegrityLevel = 25;
        internal const int TokenIsAppContainer = 29;
        internal const uint InvalidFileAttributes = 0xFFFFFFFF;
        internal const uint FileAttributeDirectory = 0x00000010;
        internal const uint FileAttributeReparsePoint = 0x00000400;
        internal const uint FileAttributeNormal = 0x00000080;
        internal const uint FileFlagOpenReparsePoint = 0x00200000;
        internal const uint FileFlagBackupSemantics = 0x02000000;
        internal const uint FileFlagWriteThrough = 0x80000000;
        internal const uint GenericRead = 0x80000000;
        internal const uint GenericWrite = 0x40000000;
        internal const uint Delete = 0x00010000;
        internal const uint ReadControl = 0x00020000;
        internal const uint WriteDac = 0x00040000;
        internal const int FileDispositionInfo = 4;
        internal const uint FileShareRead = 0x00000001;
        internal const uint FileShareWrite = 0x00000002;
        internal const uint FileShareDelete = 0x00000004;
        internal const uint CreateNew = 1;
        internal const uint OpenExisting = 3;
        internal const uint MovefileReplaceExisting = 0x00000001;
        internal const uint MovefileWriteThrough = 0x00000008;
        internal const uint ReplacefileWriteThrough = 0x00000001;
        internal const uint ReplacefileIgnoreMergeErrors = 0x00000002;
        internal const int ErrorFileNotFound = 2;
        internal const int ErrorPathNotFound = 3;
        internal const int ErrorFileExists = 80;
        internal const int ErrorAlreadyExists = 183;
        internal static readonly IntPtr InvalidHandleValue = new(-1);

        [StructLayout(LayoutKind.Sequential)]
        internal struct FILE_DISPOSITION_INFO
        {
            public byte DeleteFile;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct BY_HANDLE_FILE_INFORMATION
        {
            public uint dwFileAttributes;
            public FILETIME ftCreationTime;
            public FILETIME ftLastAccessTime;
            public FILETIME ftLastWriteTime;
            public uint dwVolumeSerialNumber;
            public uint nFileSizeHigh;
            public uint nFileSizeLow;
            public uint nNumberOfLinks;
            public uint nFileIndexHigh;
            public uint nFileIndexLow;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct SECURITY_ATTRIBUTES
        {
            public int nLength;
            public IntPtr lpSecurityDescriptor;
            [MarshalAs(UnmanagedType.Bool)]
            public bool bInheritHandle;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct FILETIME
        {
            public uint dwLowDateTime;
            public uint dwHighDateTime;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct LUID
        {
            public uint LowPart;
            public int HighPart;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct ACL_SIZE_INFORMATION
        {
            public uint AceCount;
            public uint AclBytesInUse;
            public uint AclBytesFree;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct ACE_HEADER
        {
            public byte AceType;
            public byte AceFlags;
            public ushort AceSize;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct ACCESS_ALLOWED_ACE
        {
            public ACE_HEADER Header;
            public uint Mask;
            public uint SidStart;
        }

        [StructLayout(LayoutKind.Sequential)]
        internal struct TOKEN_STATISTICS
        {
            public LUID TokenId;
            public LUID AuthenticationId;
            public long ExpirationTime;
            public uint TokenType;
            public uint ImpersonationLevel;
            public uint DynamicCharged;
            public uint DynamicAvailable;
            public uint GroupCount;
            public uint PrivilegeCount;
            public LUID ModifiedId;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern IntPtr LocalFree(IntPtr hMem);

        [DllImport("kernel32.dll")]
        internal static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        internal static extern IntPtr OpenProcess(uint dwDesiredAccess, [MarshalAs(UnmanagedType.Bool)] bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetProcessTimes(
            IntPtr hProcess,
            out FILETIME lpCreationTime,
            out FILETIME lpExitTime,
            out FILETIME lpKernelTime,
            out FILETIME lpUserTime);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetTokenInformation(
            IntPtr TokenHandle,
            int TokenInformationClass,
            IntPtr TokenInformation,
            uint TokenInformationLength,
            out uint ReturnLength);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool ConvertSidToStringSidW(IntPtr Sid, out IntPtr StringSid);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool ConvertStringSidToSidW(string StringSid, out IntPtr Sid);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool EqualSid(IntPtr pSid1, IntPtr pSid2);

        [DllImport("advapi32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool IsValidSid(IntPtr pSid);

        [DllImport("advapi32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool IsValidSecurityDescriptor(IntPtr pSecurityDescriptor);

        [DllImport("advapi32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool IsValidAcl(IntPtr pAcl);

        [DllImport("advapi32.dll")]
        internal static extern uint GetLengthSid(IntPtr pSid);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetSecurityDescriptorOwner(
            IntPtr pSecurityDescriptor,
            out IntPtr pOwner,
            [MarshalAs(UnmanagedType.Bool)] out bool lpbOwnerDefaulted);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetSecurityDescriptorControl(
            IntPtr pSecurityDescriptor,
            out ushort pControl,
            out uint lpdwRevision);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool SetSecurityDescriptorControl(
            IntPtr pSecurityDescriptor,
            ushort ControlBitsOfInterest,
            ushort ControlBitsToSet);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetSecurityDescriptorDacl(
            IntPtr pSecurityDescriptor,
            [MarshalAs(UnmanagedType.Bool)] out bool lpbDaclPresent,
            out IntPtr pDacl,
            [MarshalAs(UnmanagedType.Bool)] out bool lpbDaclDefaulted);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetAclInformation(
            IntPtr pAcl,
            out ACL_SIZE_INFORMATION pAclInformation,
            uint nAclInformationLength,
            int dwAclInformationClass);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetAce(IntPtr pAcl, uint dwAceIndex, out IntPtr pAce);

        [DllImport("advapi32.dll", SetLastError = true)]
        internal static extern IntPtr GetSidSubAuthorityCount(IntPtr pSid);

        [DllImport("advapi32.dll", SetLastError = true)]
        internal static extern IntPtr GetSidSubAuthority(IntPtr pSid, uint nSubAuthority);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(
            string StringSecurityDescriptor,
            uint StringSDRevision,
            out IntPtr SecurityDescriptor,
            out uint SecurityDescriptorSize);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(
            IntPtr SecurityDescriptor,
            uint RequestedStringSDRevision,
            uint SecurityInformation,
            out IntPtr StringSecurityDescriptor,
            out uint StringSecurityDescriptorLen);

        [DllImport("advapi32.dll", SetLastError = true)]
        internal static extern uint GetSecurityInfo(
            IntPtr handle,
            int ObjectType,
            uint SecurityInfo,
            out IntPtr ppsidOwner,
            out IntPtr ppsidGroup,
            out IntPtr ppDacl,
            out IntPtr ppSacl,
            out IntPtr ppSecurityDescriptor);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        internal static extern uint GetNamedSecurityInfoW(
            string pObjectName,
            int ObjectType,
            uint SecurityInfo,
            out IntPtr ppsidOwner,
            out IntPtr ppsidGroup,
            out IntPtr ppDacl,
            out IntPtr ppSacl,
            out IntPtr ppSecurityDescriptor);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        internal static extern uint GetFileAttributesW(string lpFileName);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool CreateDirectoryW(string lpPathName, ref SECURITY_ATTRIBUTES lpSecurityAttributes);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        internal static extern IntPtr CreateFileW(
            string lpFileName,
            uint dwDesiredAccess,
            uint dwShareMode,
            ref SECURITY_ATTRIBUTES lpSecurityAttributes,
            uint dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", EntryPoint = "CreateFileW", SetLastError = true, CharSet = CharSet.Unicode)]
        internal static extern IntPtr CreateFileWNoSec(
            string lpFileName,
            uint dwDesiredAccess,
            uint dwShareMode,
            IntPtr lpSecurityAttributes,
            uint dwCreationDisposition,
            uint dwFlagsAndAttributes,
            IntPtr hTemplateFile);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool GetFileInformationByHandle(
            IntPtr hFile,
            out BY_HANDLE_FILE_INFORMATION lpFileInformation);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool SetFileInformationByHandle(
            IntPtr hFile,
            int FileInformationClass,
            ref FILE_DISPOSITION_INFO lpFileInformation,
            uint dwBufferSize);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool ReadFile(
            IntPtr hFile,
            byte[] lpBuffer,
            uint nNumberOfBytesToRead,
            out uint lpNumberOfBytesRead,
            IntPtr lpOverlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool WriteFile(
            IntPtr hFile,
            byte[] lpBuffer,
            uint nNumberOfBytesToWrite,
            out uint lpNumberOfBytesWritten,
            IntPtr lpOverlapped);

        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool FlushFileBuffers(IntPtr hFile);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool MoveFileExW(string lpExistingFileName, string lpNewFileName, uint dwFlags);

        [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool ReplaceFileW(
            string lpReplacedFileName,
            string lpReplacementFileName,
            string? lpBackupFileName,
            uint dwReplaceFlags,
            IntPtr lpExclude,
            IntPtr lpReserved);

        [DllImport("advapi32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        internal static extern bool SetKernelObjectSecurity(
            IntPtr Handle,
            uint SecurityInformation,
            IntPtr SecurityDescriptor);
    }
}
