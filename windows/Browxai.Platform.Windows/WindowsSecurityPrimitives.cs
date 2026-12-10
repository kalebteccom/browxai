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
            return ValidateSddlWin32(sddl, expectedSid.Trim(), allowedMasks, allowOiciFlags: false);
        }
        return ValidateSddlPortable(sddl, expectedSid.Trim().ToUpperInvariant(), allowedMasks, allowOiciFlags: false);
    }

    /// <summary>
    /// Verify an NTFS file or directory SDDL string includes the mandatory owner matching
    /// <paramref name="expectedSid"/> (resolved via Win32 <c>EqualSid</c> on Windows) and
    /// grants ONLY owner-only <c>D:P</c> (<c>GA</c> or expanded <c>FA</c>, optionally
    /// with <c>OICI</c> inheritance flags on directories; strictly rejecting missing
    /// owner, <c>D:PAI</c>, SACLs, deny/audit ACEs, and any non-owner ACEs).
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
            return ValidateSddlWin32(sddl, expectedSid.Trim(), allowedMasks, allowOiciFlags: true);
        }
        return ValidateSddlPortable(sddl, expectedSid.Trim().ToUpperInvariant(), allowedMasks, allowOiciFlags: true);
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
        ReadOnlySpan<uint> allowedMasks,
        bool allowOiciFlags)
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
        return ValidateSecurityDescriptorWin32(sdPtr, expectedSid, allowedMasks, allowOiciFlags);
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
        if (sdPtr == IntPtr.Zero || !IsValidSid(expectedSid))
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
        ReadOnlySpan<uint> allowedMasks,
        bool allowOiciFlags)
    {
        if (sdPtr == IntPtr.Zero || !IsValidSid(expectedSid))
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
        if (!daclPresent || daclDefaulted || daclPtr == IntPtr.Zero)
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
        if (header.AceType != NativeMethods.AccessAllowedAceType)
        {
            return false;
        }
        var validFlags = header.AceFlags == 0
            || (allowOiciFlags && header.AceFlags == (NativeMethods.ObjectInheritAce | NativeMethods.ContainerInheritAce));
        if (!validFlags)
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
        ReadOnlySpan<uint> allowedMasks,
        bool allowOiciFlags)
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
            || fields[3].Length != 0
            || fields[4].Length != 0)
        {
            return false;
        }
        var validFlags = fields[1].Length == 0
            || (allowOiciFlags && string.Equals(fields[1], "OICI", StringComparison.OrdinalIgnoreCase));
        if (!validFlags)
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
    ///    Integrity Level &gt;= current process IL, <c>!TokenHasRestrictions</c>, and <c>!TokenIsAppContainer</c>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static PeerVerificationResult VerifyPeerProcessSecurity(
        uint peerPid,
        uint? expectedPid = null,
        ulong? expectedStartTime100ns = null,
        Func<uint?>? requeryPid = null)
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
        using var ownToken = OpenCurrentProcessToken();

        var ownSid = ReadTokenUserSid(ownToken);
        var peerSid = ReadTokenUserSid(peerToken);
        if (!string.Equals(ownSid, peerSid, StringComparison.OrdinalIgnoreCase))
        {
            return PeerVerificationResult.Failure("peer-sid-mismatch");
        }

        var ownAuthId = ReadTokenAuthenticationId(ownToken);
        var peerAuthId = ReadTokenAuthenticationId(peerToken);
        if (ownAuthId != peerAuthId)
        {
            return PeerVerificationResult.Failure("peer-logon-session-mismatch");
        }

        var ownIl = ReadTokenIntegrityLevelRid(ownToken);
        var peerIl = ReadTokenIntegrityLevelRid(peerToken);
        if (peerIl < ownIl || peerIl < SecurityMandatoryMediumRid)
        {
            return PeerVerificationResult.Failure("peer-integrity-too-low");
        }

        if (ReadTokenDword(peerToken, NativeMethods.TokenHasRestrictions) != 0)
        {
            return PeerVerificationResult.Failure("peer-token-restricted");
        }
        if (ReadTokenDword(peerToken, NativeMethods.TokenIsAppContainer) != 0)
        {
            return PeerVerificationResult.Failure("peer-token-appcontainer");
        }

        return PeerVerificationResult.Success(new PeerProcessIdentity(
            peerPid,
            creation100ns,
            peerSid,
            peerIl));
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
        return ValidateSecurityDescriptorWin32(sdPtr, expectedSid.Trim(), allowedMasks, allowOiciFlags: false);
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
            return ValidateSecurityDescriptorWin32(sdPtr, expectedSid.Trim(), allowedMasks, allowOiciFlags: true);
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
        }
        if (!VerifyPathNoReparseAndOwnerDacl(directoryPath, ownerSid))
        {
            throw new UnauthorizedAccessException("Private directory failed no-reparse or owner-only D:P ACL verification.");
        }
    }

    /// <summary>
    /// Atomically write <paramref name="data"/> to <paramref name="targetPath"/>
    /// under an explicit owner-only <c>D:P</c> NTFS DACL, refusing reparse points
    /// on the parent directory and target, flushing buffers, and replacing atomically
    /// with <c>MoveFileExW(MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH)</c>.
    /// </summary>
    [SupportedOSPlatform("windows")]
    public static void WritePrivateFileAtomic(string targetPath, ReadOnlySpan<byte> data, string ownerSid)
    {
        if (!OperatingSystem.IsWindows())
        {
            throw new PlatformNotSupportedException("WritePrivateFileAtomic requires Windows.");
        }
        var parent = Path.GetDirectoryName(targetPath);
        if (string.IsNullOrEmpty(parent))
        {
            throw new ArgumentException("Target path must have a parent directory.", nameof(targetPath));
        }

        CreatePrivateDirectory(parent, ownerSid);

        // If target already exists, verify it is not a reparse point and has owner-only D:P ACL.
        var existingAttrs = NativeMethods.GetFileAttributesW(targetPath);
        if (existingAttrs != NativeMethods.InvalidFileAttributes)
        {
            if ((existingAttrs & NativeMethods.FileAttributeReparsePoint) != 0
                || !VerifyPathNoReparseAndOwnerDacl(targetPath, ownerSid))
            {
                throw new UnauthorizedAccessException("Refusing to overwrite target file failing reparse or owner-only D:P ACL checks.");
            }
        }

        var tmpName = $"{Path.GetFileName(targetPath)}.tmp-{Guid.NewGuid():N}";
        var tmpPath = Path.Combine(parent, tmpName);
        var sddl = BuildUserOnlyFsSddl(ownerSid);
        using var sd = CreateSecurityDescriptorFromSddl(sddl);
        var sa = new NativeMethods.SECURITY_ATTRIBUTES
        {
            nLength = Marshal.SizeOf<NativeMethods.SECURITY_ATTRIBUTES>(),
            lpSecurityDescriptor = sd.DangerousGetHandle(),
            bInheritHandle = false,
        };

        try
        {
            var handle = NativeMethods.CreateFileW(
                tmpPath,
                NativeMethods.GenericWrite,
                0,
                ref sa,
                NativeMethods.CreateNew,
                NativeMethods.FileAttributeNormal | NativeMethods.FileFlagWriteThrough,
                IntPtr.Zero);
            if (handle == NativeMethods.InvalidHandleValue || handle == IntPtr.Zero)
            {
                throw new IOException($"CreateFileW temp file failed (err={Marshal.GetLastWin32Error()}).");
            }
            using (var safeFile = new SafeFileHandle(handle, ownsHandle: true))
            {
                var buffer = data.ToArray();
                var writtenTotal = 0;
                while (writtenTotal < buffer.Length)
                {
                    if (!NativeMethods.WriteFile(
                            safeFile.DangerousGetHandle(),
                            buffer.AsSpan(writtenTotal).ToArray(),
                            (uint)(buffer.Length - writtenTotal),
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

            if (!NativeMethods.MoveFileExW(
                    tmpPath,
                    targetPath,
                    NativeMethods.MovefileReplaceExisting | NativeMethods.MovefileWriteThrough))
            {
                throw new IOException($"MoveFileExW failed (err={Marshal.GetLastWin32Error()}).");
            }
        }
        catch
        {
            try
            {
                if (File.Exists(tmpPath))
                {
                    File.Delete(tmpPath);
                }
            }
            catch
            {
                // Best-effort cleanup of temp file.
            }
            throw;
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
        internal const byte ObjectInheritAce = 0x01;
        internal const byte ContainerInheritAce = 0x02;
        internal const int SeFileObject = 1;
        internal const int SeKernelObject = 6;
        internal const uint ProcessQueryLimitedInformation = 0x1000;
        internal const uint TokenQuery = 0x0008;
        internal const int TokenUser = 1;
        internal const int TokenStatistics = 10;
        internal const int TokenHasRestrictions = 21;
        internal const int TokenIntegrityLevel = 25;
        internal const int TokenIsAppContainer = 29;
        internal const uint InvalidFileAttributes = 0xFFFFFFFF;
        internal const uint FileAttributeReparsePoint = 0x00000400;
        internal const uint FileAttributeNormal = 0x00000080;
        internal const uint FileFlagWriteThrough = 0x80000000;
        internal const uint GenericWrite = 0x40000000;
        internal const uint CreateNew = 1;
        internal const uint MovefileReplaceExisting = 0x00000001;
        internal const uint MovefileWriteThrough = 0x00000008;
        internal const int ErrorAlreadyExists = 183;
        internal static readonly IntPtr InvalidHandleValue = new(-1);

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
    }
}
