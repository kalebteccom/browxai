#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Browxai.Core;

public enum OperatorPromptClass
{
    Hook,
    Human,
    Page,
}

public enum OperatorProofRole
{
    /// <summary>The pipe/socket owner: the native host app.</summary>
    Daemon,

    /// <summary>The dialer: the bundled node daemon process.</summary>
    Browxai,
}

public enum OperatorPromptKind
{
    Approval,
    Acknowledge,
    Confirm,
    Choose,
    Input,
}

public enum OperatorDecision
{
    Approve,
    Deny,
    Done,
    Abort,
}

/// <summary>
/// Result of the app's sealed "Always allow" write on a rememberable desktop
/// prompt (RFC 0025 section 3.6; matches OperatorRemember in operator-protocol.ts).
/// </summary>
public enum OperatorRemember
{
    Saved,
    Failed,
}

public enum OperatorAbandonCause
{
    DaemonTimeout,
    ServerTimeout,
    Cancelled,

    /// <summary>Sign-in detection ended an acknowledge wait; no person answered.</summary>
    Detected,
    Disconnected,
    Shutdown,
}

public enum OperatorDesktopOpenVia
{
    AlwaysAllow,
    AlwaysAllowHighReach,
}

public sealed record OperatorGrant(string Scope, int TtlSeconds);

public enum OperatorAnswerValueKind
{
    None,
    Bool,
    Index,
    Text,
}

public sealed record OperatorAnswerValue(
    OperatorAnswerValueKind Kind,
    bool? BoolValue = null,
    int? IndexValue = null,
    string? TextValue = null)
{
    public static readonly OperatorAnswerValue None = new(OperatorAnswerValueKind.None);
    public static OperatorAnswerValue FromBool(bool value) => new(OperatorAnswerValueKind.Bool, BoolValue: value);
    public static OperatorAnswerValue FromIndex(int value) => new(OperatorAnswerValueKind.Index, IndexValue: value);
    public static OperatorAnswerValue FromText(string value) => new(OperatorAnswerValueKind.Text, TextValue: value);
}

public sealed record OperatorUIAnswer(
    OperatorDecision Decision,
    OperatorAnswerValue? Value = null,
    OperatorGrant? Grant = null,
    OperatorRemember? Remember = null)
{
    public OperatorAnswerValue EffectiveValue => Value ?? OperatorAnswerValue.None;
}

public sealed record OperatorRequest(
    string Id,
    string Session,
    OperatorPromptKind Kind,
    string Scope,
    string Tool,
    string Summary,
    string Prompt,
    IReadOnlyList<string> Choices,
    IReadOnlyList<OperatorDecision> Answers,
    IReadOnlyList<string> GrantScopes,
    bool Truncated,
    int OmittedChoices,
    ulong DaemonTimeoutMs,
    string App = "",
    string Category = "",
    bool Rememberable = false,
    bool AxTree = false,
    bool BackgroundAx = false,
    bool Secret = false)
{
    public OperatorPromptClass PromptClass =>
        Kind == OperatorPromptKind.Approval
            ? (OperatorChannelProtocol.PageScopes.Contains(Scope) ? OperatorPromptClass.Page : OperatorPromptClass.Hook)
            : OperatorPromptClass.Human;

    /// <summary>
    /// A grant rides only when the frame offers one and the scope is not a
    /// person-only scope (native_desktop_app, native_device_app, native_secret_type).
    /// </summary>
    public bool GrantAllowed =>
        Kind == OperatorPromptKind.Approval
        && GrantScopes.Count > 0
        && !OperatorChannelProtocol.PersonOnlyScopes.Contains(Scope);

    public OperatorDecision Refusal =>
        OperatorChannelProtocol.RefusalDecision(
            Answers.Select(OperatorChannelProtocol.ToWireString).ToList(),
            Kind == OperatorPromptKind.Approval ? "approval" : "human");
}

public enum OperatorRequestParseKind
{
    Request,
    Refuse,
    Ignore,
}

public sealed record OperatorRequestParse(
    OperatorRequestParseKind Kind,
    OperatorRequest? Request = null,
    string? RefuseId = null,
    OperatorDecision? RefuseDecision = null,
    string? RefuseCode = null)
{
    public static OperatorRequestParse FromRequest(OperatorRequest request) =>
        new(OperatorRequestParseKind.Request, Request: request);

    public static OperatorRequestParse FromRefuse(string id, OperatorDecision decision, string code) =>
        new(OperatorRequestParseKind.Refuse, RefuseId: id, RefuseDecision: decision, RefuseCode: code);

    public static readonly OperatorRequestParse Ignore = new(OperatorRequestParseKind.Ignore);
}

public sealed record OperatorAnswerRules(
    IReadOnlyList<OperatorDecision> Answers,
    OperatorPromptKind? HumanKind = null,
    int ChoiceCount = 0,
    bool Grantable = false,
    bool Rememberable = false)
{
    public static OperatorAnswerRules FromRequest(OperatorRequest request) =>
        new(
            Answers: request.Answers,
            HumanKind: request.Kind == OperatorPromptKind.Approval ? null : request.Kind,
            ChoiceCount: request.Choices.Count,
            Grantable: request.GrantAllowed,
            Rememberable: request.Kind == OperatorPromptKind.Approval
                && string.Equals(request.Scope, "native_desktop_app", StringComparison.Ordinal)
                && request.Rememberable);
}

public sealed record OperatorAnswerCheck(
    bool Ok,
    OperatorDecision? Decision = null,
    bool HasValue = false,
    OperatorGrant? Grant = null,
    OperatorRemember? Remember = null,
    string? InvalidCode = null)
{
    public static OperatorAnswerCheck Success(
        OperatorDecision decision,
        bool hasValue,
        OperatorGrant? grant,
        OperatorRemember? remember = null) =>
        new(true, decision, hasValue, grant, remember, null);

    public static OperatorAnswerCheck Invalid(string code) =>
        new(false, null, false, null, null, code);
}

public sealed record OperatorOutgoingAnswer(
    IReadOnlyDictionary<string, object?> Fields,
    OperatorDecision Decision);

public sealed record OperatorDesktopLists(
    IReadOnlyList<string> AlwaysAllow,
    IReadOnlyList<string> Permaban,
    IReadOnlyDictionary<string, string>? AlwaysAllowTeams = null);

public sealed record OperatorDesktopListsCheck(
    bool Ok,
    OperatorDesktopLists? Lists = null,
    string? InvalidCode = null)
{
    public static OperatorDesktopListsCheck Success(OperatorDesktopLists lists) => new(true, lists, null);
    public static OperatorDesktopListsCheck Invalid(string code) => new(false, null, code);
}

public sealed record OperatorDesktopOpenNotice(string App, OperatorDesktopOpenVia Via);

public sealed record OperatorDesktopOpenNoticeCheck(
    bool Ok,
    OperatorDesktopOpenNotice? Notice = null,
    string? InvalidCode = null)
{
    public static OperatorDesktopOpenNoticeCheck Success(OperatorDesktopOpenNotice notice) => new(true, notice, null);
    public static OperatorDesktopOpenNoticeCheck Invalid(string code) => new(false, null, code);
}

/// <summary>
/// Runtime Windows self-app identity resolved via GetCurrentPackageFamilyName /
/// Package.Current.Id.FamilyName (MSIX) or install root and bundled executable
/// paths (unpackaged mode) so self-app Permaban checks stay accurate across
/// upgrades and cover bundled node.exe and helper binaries (RFC 0028 section 4.1).
/// </summary>
public sealed record WindowsRuntimeSelfIdentity(
    string? PackageFamilyName = null,
    string? PackageRootPath = null,
    string? InstallRootPath = null,
    IReadOnlyList<string>? BundledExecutablePaths = null);

public enum WindowsDesktopIdentityForm
{
    Aumid,
    Path,
}

public sealed record ParsedWindowsDesktopIdentity(
    WindowsDesktopIdentityForm Form,
    string CanonicalValue)
{
    public string CanonicalFormatted =>
        Form == WindowsDesktopIdentityForm.Aumid
            ? $"aumid:{CanonicalValue}"
            : $"path:{CanonicalValue}";

    /// <summary>
    /// Canonical comparison key for deduplication, Permaban matching, and cooldown
    /// bucketing. Windows <c>aumid:</c> folds ASCII <c>A..Z</c> only via
    /// <see cref="OperatorChannelProtocol.ToAsciiLower"/>; Windows <c>path:</c> folds
    /// case via invariant lower-casing (<see cref="StringComparison.OrdinalIgnoreCase"/> /
    /// NTFS upcase approximation), and the W2c/W2d Win32 adapter resolves junctions and
    /// symlinks with <c>GetFinalPathNameByHandle</c> before handing paths to
    /// <c>Browxai.Core</c>.
    /// </summary>
    public string ComparisonKey =>
        Form == WindowsDesktopIdentityForm.Aumid
            ? $"windows:aumid:{OperatorChannelProtocol.ToAsciiLower(CanonicalValue)}"
            : $"windows:path:{CanonicalValue.ToLowerInvariant()}";

    public string MatchKey =>
        Form == WindowsDesktopIdentityForm.Aumid
            ? OperatorChannelProtocol.ToAsciiLower(CanonicalValue.Split('!')[0])
            : CanonicalValue[(CanonicalValue.LastIndexOf('\\') + 1)..].ToLowerInvariant();
}

public enum OperatorLineBufferOutcomeKind
{
    Lines,
    Overflow,
}

public sealed record OperatorLineBufferOutcome(
    OperatorLineBufferOutcomeKind Kind,
    IReadOnlyList<byte[]> Lines)
{
    public static OperatorLineBufferOutcome FromLines(IReadOnlyList<byte[]> lines) =>
        new(OperatorLineBufferOutcomeKind.Lines, lines);

    public static readonly OperatorLineBufferOutcome Overflow =
        new(OperatorLineBufferOutcomeKind.Overflow, []);
}

/// <summary>
/// Bounded JSON-lines framing buffer for the operator channel.
/// Rejects any line (complete or unfinished) exceeding <see cref="OperatorChannelProtocol.MaxFrameBytes"/>.
/// </summary>
public sealed class OperatorLineBuffer
{
    private readonly List<byte> _pending = [];
    private bool _overflowed;

    public int PendingLength => _pending.Count;

    public OperatorLineBufferOutcome Append(ReadOnlySpan<byte> chunk)
    {
        if (_overflowed)
        {
            return OperatorLineBufferOutcome.Overflow;
        }

        if (chunk.Length == 0)
        {
            return OperatorLineBufferOutcome.FromLines([]);
        }

        // Prevent unbounded memory growth from a single malicious chunk before scanning newlines.
        var lines = new List<byte[]>();
        var offset = 0;
        while (offset < chunk.Length)
        {
            var nlRel = chunk[offset..].IndexOf((byte)0x0A);
            if (nlRel < 0)
            {
                var remaining = chunk.Length - offset;
                if (_pending.Count + remaining > OperatorChannelProtocol.MaxFrameBytes)
                {
                    _pending.Clear();
                    _overflowed = true;
                    return OperatorLineBufferOutcome.Overflow;
                }
                for (var i = offset; i < chunk.Length; i++)
                {
                    _pending.Add(chunk[i]);
                }
                break;
            }

            var lineLength = _pending.Count + nlRel;
            if (lineLength > OperatorChannelProtocol.MaxFrameBytes)
            {
                _pending.Clear();
                _overflowed = true;
                return OperatorLineBufferOutcome.Overflow;
            }

            var line = new byte[lineLength];
            if (_pending.Count > 0)
            {
                _pending.CopyTo(line, 0);
            }
            if (nlRel > 0)
            {
                chunk.Slice(offset, nlRel).CopyTo(line.AsSpan(_pending.Count));
            }
            _pending.Clear();
            lines.Add(line);
            offset += nlRel + 1;
        }

        if (_pending.Count > OperatorChannelProtocol.MaxFrameBytes)
        {
            _pending.Clear();
            _overflowed = true;
            return OperatorLineBufferOutcome.Overflow;
        }

        return OperatorLineBufferOutcome.FromLines(lines);
    }
}

public enum OperatorFrameDecodeKind
{
    Frame,
    Malformed,
    WrongVersion,
}

public sealed record OperatorFrameDecode(
    OperatorFrameDecodeKind Kind,
    string? Type = null)
{
    public static OperatorFrameDecode FromFrame(string type) =>
        new(OperatorFrameDecodeKind.Frame, type);

    public static readonly OperatorFrameDecode Malformed = new(OperatorFrameDecodeKind.Malformed);
    public static readonly OperatorFrameDecode WrongVersion = new(OperatorFrameDecodeKind.WrongVersion);
}

/// <summary>
/// Pure operator channel wire protocol, mutual HMAC-SHA-256 handshake, bounded
/// line-delimited JSON frame codec, and request/answer/desktop-lists/notice
/// validators matching <c>src/helper/operator-protocol.ts</c>,
/// <c>src/helper/operator-desktop-frames.ts</c>, and Swift
/// <c>status-operator-protocol-model.swift</c>.
/// </summary>
public static class OperatorChannelProtocol
{
    public const int ProtocolVersion = 1;
    public const string DesktopPromptV2Feature = "desktop-prompt-v2";
    public const int MaxFrameBytes = 64 * 1024;
    public const int MaxGrantTtlSeconds = 24 * 60 * 60;
    public const int MinTokenLength = 16;
    public const int MaxInputChars = 10_000;
    public const int MaxPending = 32;
    public const int MaxDesktopListEntries = 256;
    public const int MaxDesktopIdChars = 1_024;

    public const int MaxIdChars = 128;
    public const int MaxNameChars = 128;
    public const int MaxAppChars = 512;
    public const int MaxSummaryChars = 1_000;
    public const int MaxPromptChars = 2_000;
    public const int MaxChoices = 32;
    public const int MaxChoiceChars = 100;

    /// <summary>The approval scopes a page raises. Every other approval is a hook.</summary>
    public static readonly IReadOnlySet<string> PageScopes = new HashSet<string>(StringComparer.Ordinal)
    {
        "permission",
        "notification",
    };

    public static readonly IReadOnlySet<string> PersonOnlyScopes = new HashSet<string>(StringComparer.Ordinal)
    {
        "native_desktop_app",
        "native_device_app",
        "native_secret_type",
    };

    private static readonly HashSet<string> DesktopListsAllowedKeys = new(StringComparer.Ordinal)
    {
        "v", "type", "alwaysAllow", "permaban", "alwaysAllowTeams",
    };

    private static readonly HashSet<string> DesktopOpenNoticeAllowedKeys = new(StringComparer.Ordinal)
    {
        "v", "type", "app", "via",
    };

    /// <summary>
    /// MSIX/AppxManifest ASCII AUMID grammar: <c>&lt;PackageName&gt;_&lt;PublisherId&gt;!&lt;AppId&gt;</c>
    /// where PackageName is <c>[A-Za-z0-9.-]+</c>, PublisherId is 13 ASCII alphanumerics
    /// (both cases accepted for uniform case folding), and Application/@Id (<c>ST_ApplicationId</c>)
    /// is <c>[A-Za-z0-9.]+</c>. Matches <c>AUMID</c> in <c>src/engine/adapters/desktop/desktop-identity.ts</c>.
    /// </summary>
    private static readonly Regex WindowsAumidPattern = new(
        @"\A[A-Za-z0-9.-]+_[A-Za-z0-9]{13}![A-Za-z0-9.]+\z",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    /// <summary>
    /// Fold ASCII uppercase letters (<c>'A'</c>..<c>'Z'</c>) to lowercase (<c>'a'</c>..<c>'z'</c>)
    /// only, leaving every other UTF-16 code unit unchanged so non-ASCII Unicode case quirks
    /// (e.g. Kelvin sign U+212A, Turkish dotted/dotless I, long s U+017F) can never fold
    /// into ASCII. Matches <c>toAsciiLower</c> in <c>src/engine/adapters/desktop/desktop-identity.ts</c>.
    /// </summary>
    public static string ToAsciiLower(string value)
    {
        var firstUpper = -1;
        for (var i = 0; i < value.Length; i++)
        {
            var c = value[i];
            if (c >= 'A' && c <= 'Z')
            {
                firstUpper = i;
                break;
            }
        }
        if (firstUpper < 0)
        {
            return value;
        }
        return string.Create(value.Length, value, static (span, src) =>
        {
            for (var i = 0; i < src.Length; i++)
            {
                var c = src[i];
                span[i] = c >= 'A' && c <= 'Z' ? (char)(c + 32) : c;
            }
        });
    }

    private static readonly Regex WindowsPathPattern = new(
        @"^[A-Za-z]:\\[^*?""<>|/:]+$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly Regex WindowsShortNameBasePattern = new(
        @"^[A-Z0-9!#$%&'()\-@^_`{}~]{1,6}~[1-9][0-9]{0,3}$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly Regex WindowsShortNameExtPattern = new(
        @"^[A-Z0-9!#$%&'()\-@^_`{}~]{1,3}$",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    /// <summary>
    /// Detect lexical Windows NTFS 8.3 short-name segments (such as <c>PROGRA~1</c> or
    /// <c>MICROS~2.EXE</c>: uppercase 8.3 charset, base length &lt;= 8 ending in <c>~[1-9]\d*</c>,
    /// optional 1..3-char extension, total length &lt;= 12) without falsely rejecting legitimate
    /// lowercase filenames like <c>backup~1</c>. On live Windows, <c>WindowsPathResolver</c>
    /// additionally runs <c>GetLongPathNameW</c> to reject any real 8.3 alias regardless of case.
    /// </summary>
    public static bool IsWindowsShortNameSegment(string segment)
    {
        if (string.IsNullOrEmpty(segment) || segment.Length > 12)
        {
            return false;
        }
        var dotIdx = segment.IndexOf('.');
        string basePart;
        if (dotIdx >= 0)
        {
            if (segment.IndexOf('.', dotIdx + 1) >= 0)
            {
                return false;
            }
            basePart = segment[..dotIdx];
            var extPart = segment[(dotIdx + 1)..];
            if (!WindowsShortNameExtPattern.IsMatch(extPart))
            {
                return false;
            }
        }
        else
        {
            basePart = segment;
        }
        return basePart.Length <= 8 && WindowsShortNameBasePattern.IsMatch(basePart);
    }

    public static int ClassLimit(OperatorPromptClass promptClass) => promptClass switch
    {
        OperatorPromptClass.Hook => 12,
        OperatorPromptClass.Human => 12,
        OperatorPromptClass.Page => 8,
        _ => 8,
    };

    public static int SessionLimit(OperatorPromptClass promptClass) => promptClass switch
    {
        OperatorPromptClass.Hook => 8,
        OperatorPromptClass.Human => 8,
        OperatorPromptClass.Page => 4,
        _ => 4,
    };

    public static string ToWireString(OperatorPromptClass promptClass) => promptClass switch
    {
        OperatorPromptClass.Hook => "hook",
        OperatorPromptClass.Human => "human",
        OperatorPromptClass.Page => "page",
        _ => "page",
    };

    public static string ToWireString(OperatorProofRole role) => role switch
    {
        OperatorProofRole.Daemon => "daemon",
        OperatorProofRole.Browxai => "browxai",
        _ => "daemon",
    };

    public static string ToWireString(OperatorPromptKind kind) => kind switch
    {
        OperatorPromptKind.Approval => "approval",
        OperatorPromptKind.Acknowledge => "acknowledge",
        OperatorPromptKind.Confirm => "confirm",
        OperatorPromptKind.Choose => "choose",
        OperatorPromptKind.Input => "input",
        _ => "approval",
    };

    public static bool TryParsePromptKind(string? raw, out OperatorPromptKind kind)
    {
        switch (raw)
        {
            case "approval":
                kind = OperatorPromptKind.Approval;
                return true;
            case "acknowledge":
                kind = OperatorPromptKind.Acknowledge;
                return true;
            case "confirm":
                kind = OperatorPromptKind.Confirm;
                return true;
            case "choose":
                kind = OperatorPromptKind.Choose;
                return true;
            case "input":
                kind = OperatorPromptKind.Input;
                return true;
            default:
                kind = default;
                return false;
        }
    }

    public static string ToWireString(OperatorDecision decision) => decision switch
    {
        OperatorDecision.Approve => "approve",
        OperatorDecision.Deny => "deny",
        OperatorDecision.Done => "done",
        OperatorDecision.Abort => "abort",
        _ => "deny",
    };

    public static bool TryParseDecision(string? raw, out OperatorDecision decision)
    {
        switch (raw)
        {
            case "approve":
                decision = OperatorDecision.Approve;
                return true;
            case "deny":
                decision = OperatorDecision.Deny;
                return true;
            case "done":
                decision = OperatorDecision.Done;
                return true;
            case "abort":
                decision = OperatorDecision.Abort;
                return true;
            default:
                decision = default;
                return false;
        }
    }

    public static string ToWireString(OperatorRemember remember) => remember switch
    {
        OperatorRemember.Saved => "saved",
        OperatorRemember.Failed => "failed",
        _ => "failed",
    };

    public static bool TryParseRemember(string? raw, out OperatorRemember remember)
    {
        switch (raw)
        {
            case "saved":
                remember = OperatorRemember.Saved;
                return true;
            case "failed":
                remember = OperatorRemember.Failed;
                return true;
            default:
                remember = default;
                return false;
        }
    }

    public static string ToWireString(OperatorDesktopOpenVia via) => via switch
    {
        OperatorDesktopOpenVia.AlwaysAllow => "always-allow",
        OperatorDesktopOpenVia.AlwaysAllowHighReach => "always-allow-high-reach",
        _ => "always-allow",
    };

    public static bool TryParseDesktopOpenVia(string? raw, out OperatorDesktopOpenVia via)
    {
        switch (raw)
        {
            case "always-allow":
                via = OperatorDesktopOpenVia.AlwaysAllow;
                return true;
            case "always-allow-high-reach":
                via = OperatorDesktopOpenVia.AlwaysAllowHighReach;
                return true;
            default:
                via = default;
                return false;
        }
    }

    // --- Handshake ---

    /// <summary>
    /// Decode a strictly lower-case hex string into bytes, returning null for
    /// odd lengths, uppercase digits, or non-hex characters.
    /// </summary>
    public static byte[]? DecodeLowerHex(string? value)
    {
        if (value is null || value.Length % 2 != 0)
        {
            return null;
        }

        var result = new byte[value.Length / 2];
        for (var i = 0; i < value.Length; i += 2)
        {
            var hi = LowerHexNibble(value[i]);
            var lo = LowerHexNibble(value[i + 1]);
            if (hi < 0 || lo < 0)
            {
                return null;
            }
            result[i / 2] = (byte)((hi << 4) | lo);
        }
        return result;
    }

    private static int LowerHexNibble(char ch) => ch switch
    {
        >= '0' and <= '9' => ch - '0',
        >= 'a' and <= 'f' => ch - 'a' + 10,
        _ => -1,
    };

    /// <summary>
    /// Compute HMAC-SHA-256 handshake proof keyed by <paramref name="token"/> over
    /// <c>browxai-operator/1\n&lt;role&gt;\n&lt;helloNonce&gt;\n&lt;daemonNonce&gt;</c>.
    /// Rejects tokens shorter than <see cref="MinTokenLength"/> without echoing the token.
    /// </summary>
    public static string ComputeHandshakeProof(
        string token,
        OperatorProofRole role,
        string helloNonce,
        string daemonNonce)
    {
        if (string.IsNullOrEmpty(token) || token.Length < MinTokenLength)
        {
            throw new ArgumentException(
                $"Operator token must be at least {MinTokenLength} characters.",
                nameof(token));
        }
        var key = Encoding.UTF8.GetBytes(token);
        if (key.Length < MinTokenLength)
        {
            throw new ArgumentException(
                $"Operator token must be at least {MinTokenLength} bytes.",
                nameof(token));
        }
        var message = Encoding.UTF8.GetBytes(
            $"browxai-operator/{ProtocolVersion}\n{ToWireString(role)}\n{helloNonce}\n{daemonNonce}");
        var mac = HMACSHA256.HashData(key, message);
        return Convert.ToHexStringLower(mac);
    }

    /// <summary>
    /// Constant-time comparison of an expected 64-char lower-case hex proof against
    /// a presented value (must be an exact 64-char lower-case hex string).
    /// </summary>
    public static bool ProofMatches(string expectedHex, string? presented)
    {
        if (presented is null || presented.Length != 64 || expectedHex.Length != 64)
        {
            return false;
        }
        var expectedBytes = DecodeLowerHex(expectedHex);
        var presentedBytes = DecodeLowerHex(presented);
        if (expectedBytes is null || presentedBytes is null || expectedBytes.Length != presentedBytes.Length)
        {
            return false;
        }
        return CryptographicOperations.FixedTimeEquals(expectedBytes, presentedBytes);
    }

    public static bool ProofMatches(string expectedHex, JsonElement presented) =>
        presented.ValueKind == JsonValueKind.String && ProofMatches(expectedHex, presented.GetString());

    /// <summary>
    /// Validate a handshake nonce: strictly lower-case even-length hex, 16 to 128 chars.
    /// </summary>
    public static bool IsValidNonce(string? value)
    {
        if (value is null || value.Length < 16 || value.Length > 128 || value.Length % 2 != 0)
        {
            return false;
        }
        return DecodeLowerHex(value) is not null;
    }

    public static bool IsValidNonce(JsonElement value) =>
        value.ValueKind == JsonValueKind.String && IsValidNonce(value.GetString());

    // --- Framing ---

    /// <summary>
    /// Decode one JSON line (without trailing LF) into a strict object and inspect
    /// protocol version <c>v</c> and string <c>type</c>.
    /// </summary>
    public static OperatorFrameDecode DecodeFrame(ReadOnlySpan<byte> line, out JsonDocument? document)
    {
        document = null;
        if (line.Length == 0 || line.Length > MaxFrameBytes)
        {
            return OperatorFrameDecode.Malformed;
        }
        var doc = StrictJson.ParseStrict(line);
        if (doc is null)
        {
            return OperatorFrameDecode.Malformed;
        }
        if (doc.RootElement.ValueKind != JsonValueKind.Object)
        {
            doc.Dispose();
            return OperatorFrameDecode.Malformed;
        }

        if (!doc.RootElement.TryGetProperty("v", out var versionEl)
            || !TryGetFiniteNumber(versionEl, out var versionNum)
            || versionNum != ProtocolVersion)
        {
            doc.Dispose();
            return OperatorFrameDecode.WrongVersion;
        }

        if (!doc.RootElement.TryGetProperty("type", out var typeEl)
            || typeEl.ValueKind != JsonValueKind.String
            || typeEl.GetString() is not { } typeStr)
        {
            doc.Dispose();
            return OperatorFrameDecode.Malformed;
        }

        document = doc;
        return OperatorFrameDecode.FromFrame(typeStr);
    }

    public static OperatorFrameDecode DecodeFrame(ReadOnlySpan<byte> line)
    {
        var result = DecodeFrame(line, out var doc);
        doc?.Dispose();
        return result;
    }

    /// <summary>
    /// Encode an outbound frame object with <c>v: 1</c> and sorted keys, terminated
    /// by a single LF byte. Returns null if the JSON payload would exceed
    /// <see cref="MaxFrameBytes"/> or contains unsupported values.
    /// </summary>
    public static byte[]? EncodeFrame(IReadOnlyDictionary<string, object?> fields)
    {
        var merged = new SortedDictionary<string, object?>(StringComparer.Ordinal);
        foreach (var (k, v) in fields)
        {
            merged[k] = v;
        }
        merged["v"] = ProtocolVersion;

        using var ms = new MemoryStream();
        try
        {
            using (var writer = new Utf8JsonWriter(ms, new JsonWriterOptions
            {
                Encoder = StrictJson.RelaxedEscapingOptions.Encoder,
                Indented = false,
            }))
            {
                WriteJsonObject(writer, merged);
            }
        }
        catch (ArgumentException)
        {
            return null;
        }

        if (ms.Length > MaxFrameBytes)
        {
            return null;
        }

        ms.WriteByte(0x0A);
        return ms.ToArray();
    }

    private static void WriteJsonObject(Utf8JsonWriter writer, IEnumerable<KeyValuePair<string, object?>> entries)
    {
        writer.WriteStartObject();
        foreach (var (k, v) in entries.OrderBy(e => e.Key, StringComparer.Ordinal))
        {
            writer.WritePropertyName(k);
            WriteJsonValue(writer, v);
        }
        writer.WriteEndObject();
    }

    private static void WriteJsonValue(Utf8JsonWriter writer, object? value)
    {
        switch (value)
        {
            case null:
                writer.WriteNullValue();
                break;
            case string s:
                writer.WriteStringValue(s);
                break;
            case bool b:
                writer.WriteBooleanValue(b);
                break;
            case int i:
                writer.WriteNumberValue(i);
                break;
            case long l:
                writer.WriteNumberValue(l);
                break;
            case ulong ul:
                writer.WriteNumberValue(ul);
                break;
            case double d:
                if (!double.IsFinite(d))
                {
                    throw new ArgumentException("Non-finite double is not valid JSON.");
                }
                writer.WriteNumberValue(d);
                break;
            case IReadOnlyDictionary<string, object?> dictObj:
                WriteJsonObject(writer, dictObj);
                break;
            case IReadOnlyDictionary<string, string> dictStr:
                writer.WriteStartObject();
                foreach (var (k, v) in dictStr.OrderBy(e => e.Key, StringComparer.Ordinal))
                {
                    writer.WriteString(k, v);
                }
                writer.WriteEndObject();
                break;
            case IEnumerable<string> strList:
                writer.WriteStartArray();
                foreach (var item in strList)
                {
                    writer.WriteStringValue(item);
                }
                writer.WriteEndArray();
                break;
            case IEnumerable<object?> objList:
                writer.WriteStartArray();
                foreach (var item in objList)
                {
                    WriteJsonValue(writer, item);
                }
                writer.WriteEndArray();
                break;
            default:
                throw new ArgumentException($"Unsupported frame value type: {value.GetType().Name}");
        }
    }

    // --- Requests ---

    public static OperatorDecision RefusalDecision(IReadOnlyList<string> answers, string? kind)
    {
        if (answers.Contains("deny", StringComparer.Ordinal))
        {
            return OperatorDecision.Deny;
        }
        if (answers.Contains("abort", StringComparer.Ordinal))
        {
            return OperatorDecision.Abort;
        }
        return string.Equals(kind, "human", StringComparison.Ordinal)
            ? OperatorDecision.Abort
            : OperatorDecision.Deny;
    }

    public static OperatorRequestParse ParseRequest(JsonElement frame)
    {
        if (frame.ValueKind != JsonValueKind.Object)
        {
            return OperatorRequestParse.Ignore;
        }

        if (!TryGetBoundedString(frame, "id", MaxIdChars, allowEmpty: false, out var id)
            || !IsPrintableNonSpaceAscii(id))
        {
            return OperatorRequestParse.Ignore;
        }

        var kindText = frame.TryGetProperty("kind", out var kindEl) && kindEl.ValueKind == JsonValueKind.String
            ? kindEl.GetString()
            : null;

        var answerTexts = new List<string>();
        var rawAnswerCount = 0;
        var hasAnswersArray = frame.TryGetProperty("answers", out var answersEl)
            && answersEl.ValueKind == JsonValueKind.Array;
        if (hasAnswersArray)
        {
            foreach (var item in answersEl.EnumerateArray())
            {
                rawAnswerCount++;
                if (item.ValueKind == JsonValueKind.String && item.GetString() is { } s)
                {
                    answerTexts.Add(s);
                }
            }
        }

        OperatorRequestParse Refuse(string code) =>
            OperatorRequestParse.FromRefuse(id, RefusalDecision(answerTexts, kindText), code);

        if (!string.Equals(kindText, "approval", StringComparison.Ordinal)
            && !string.Equals(kindText, "human", StringComparison.Ordinal))
        {
            return Refuse("unknown-kind");
        }

        if (!TryGetBoundedString(frame, "session", MaxNameChars, allowEmpty: true, out var session))
        {
            return Refuse("bad-session");
        }

        if (!frame.TryGetProperty("createdAt", out var createdEl)
            || !frame.TryGetProperty("expiresAt", out var expiresEl)
            || !TryGetFiniteNumber(createdEl, out var created)
            || !TryGetFiniteNumber(expiresEl, out var expires)
            || expires <= created
            || expires - created >= 9.0e15)
        {
            return Refuse("bad-timeout");
        }

        var daemonTimeoutMs = (ulong)Math.Ceiling(expires - created);

        var parsedAnswers = new List<OperatorDecision>();
        if (!hasAnswersArray || rawAnswerCount != answerTexts.Count || answerTexts.Count == 0)
        {
            return Refuse("bad-answers");
        }
        foreach (var ans in answerTexts)
        {
            if (!TryParseDecision(ans, out var dec))
            {
                return Refuse("bad-answers");
            }
            parsedAnswers.Add(dec);
        }

        var truncated = frame.TryGetProperty("truncated", out var truncEl) && truncEl.ValueKind == JsonValueKind.True;
        var omitted = 0;
        if (frame.TryGetProperty("omittedChoices", out var omitEl)
            && StrictJson.TryGetSafeInt64(omitEl, out var omitVal)
            && omitVal > 0
            && omitVal <= int.MaxValue)
        {
            omitted = (int)omitVal;
        }

        if (kindText == "approval")
        {
            if (parsedAnswers.Count != 2
                || parsedAnswers[0] != OperatorDecision.Approve
                || parsedAnswers[1] != OperatorDecision.Deny)
            {
                return Refuse("bad-answers");
            }

            if (!TryGetBoundedString(frame, "scope", MaxNameChars, allowEmpty: false, out var scope)
                || !TryGetBoundedString(frame, "tool", MaxNameChars, allowEmpty: false, out var tool)
                || !TryGetBoundedString(frame, "summary", MaxSummaryChars, allowEmpty: true, out var summary))
            {
                return Refuse("bad-approval");
            }

            var app = "";
            if (frame.TryGetProperty("app", out var appEl))
            {
                if (!TryReadBoundedString(appEl, MaxAppChars, allowEmpty: false, out var appText))
                {
                    return Refuse("bad-app");
                }
                app = appText;
            }

            var category = "";
            if (frame.TryGetProperty("category", out var catEl))
            {
                if (!TryReadBoundedString(catEl, MaxNameChars, allowEmpty: false, out var catText))
                {
                    return Refuse("bad-category");
                }
                category = catText;
            }

            var grantScopes = new List<string>();
            if (frame.TryGetProperty("grantScopes", out var grantsEl))
            {
                if (grantsEl.ValueKind != JsonValueKind.Array)
                {
                    return Refuse("bad-grant-scopes");
                }
                foreach (var item in grantsEl.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.String
                        || item.GetString() is not { } gScope
                        || (gScope != "session" && gScope != "workspace"))
                    {
                        return Refuse("bad-grant-scopes");
                    }
                    grantScopes.Add(gScope);
                }
            }

            var rememberable = false;
            if (frame.TryGetProperty("rememberable", out var remEl))
            {
                if (!TryGetStrictBool(remEl, out rememberable))
                {
                    return Refuse("bad-rememberable");
                }
            }

            var axTree = false;
            if (frame.TryGetProperty("axTree", out var axEl))
            {
                if (!TryGetStrictBool(axEl, out axTree))
                {
                    return Refuse("bad-ax-tree");
                }
            }

            var backgroundAx = false;
            if (frame.TryGetProperty("backgroundAx", out var bgEl))
            {
                if (!TryGetStrictBool(bgEl, out backgroundAx))
                {
                    return Refuse("bad-background-ax");
                }
            }

            return OperatorRequestParse.FromRequest(new OperatorRequest(
                Id: id,
                Session: session,
                Kind: OperatorPromptKind.Approval,
                Scope: scope,
                Tool: tool,
                Summary: summary,
                Prompt: "",
                Choices: [],
                Answers: parsedAnswers,
                GrantScopes: grantScopes,
                Truncated: truncated,
                OmittedChoices: 0,
                DaemonTimeoutMs: daemonTimeoutMs,
                App: app,
                Category: category,
                Rememberable: rememberable,
                AxTree: axTree,
                BackgroundAx: backgroundAx,
                Secret: false));
        }

        // kindText == "human"
        if (parsedAnswers.Count != 2
            || parsedAnswers[0] != OperatorDecision.Done
            || parsedAnswers[1] != OperatorDecision.Abort)
        {
            return Refuse("bad-answers");
        }

        if (!frame.TryGetProperty("humanKind", out var humanKindEl)
            || humanKindEl.ValueKind != JsonValueKind.String
            || !TryParsePromptKind(humanKindEl.GetString(), out var humanKind)
            || humanKind == OperatorPromptKind.Approval)
        {
            return Refuse("unknown-human-kind");
        }

        if (!TryGetBoundedString(frame, "prompt", MaxPromptChars, allowEmpty: true, out var prompt))
        {
            return Refuse("bad-prompt");
        }

        var choices = new List<string>();
        if (frame.TryGetProperty("choices", out var choicesEl))
        {
            if (choicesEl.ValueKind != JsonValueKind.Array || choicesEl.GetArrayLength() > MaxChoices)
            {
                return Refuse("bad-choices");
            }
            foreach (var item in choicesEl.EnumerateArray())
            {
                if (!TryReadBoundedString(item, MaxChoiceChars, allowEmpty: true, out var choiceText))
                {
                    return Refuse("bad-choices");
                }
                choices.Add(choiceText);
            }
        }

        if (humanKind == OperatorPromptKind.Choose && choices.Count == 0)
        {
            return Refuse("no-choices");
        }

        var secret = false;
        if (frame.TryGetProperty("secret", out var secretEl))
        {
            if (!TryGetStrictBool(secretEl, out secret))
            {
                return Refuse("bad-secret");
            }
        }

        return OperatorRequestParse.FromRequest(new OperatorRequest(
            Id: id,
            Session: session,
            Kind: humanKind,
            Scope: "",
            Tool: "",
            Summary: "",
            Prompt: prompt,
            Choices: choices,
            Answers: parsedAnswers,
            GrantScopes: [],
            Truncated: truncated,
            OmittedChoices: omitted,
            DaemonTimeoutMs: daemonTimeoutMs,
            Secret: humanKind == OperatorPromptKind.Input && secret));
    }

    // --- Answers ---

    public static OperatorAnswerCheck CheckAnswer(OperatorAnswerRules rules, JsonElement frame)
    {
        if (frame.ValueKind != JsonValueKind.Object)
        {
            return OperatorAnswerCheck.Invalid("invalid-answer");
        }

        if (!frame.TryGetProperty("decision", out var decisionEl)
            || decisionEl.ValueKind != JsonValueKind.String
            || !TryParseDecision(decisionEl.GetString(), out var decision)
            || !rules.Answers.Contains(decision))
        {
            return OperatorAnswerCheck.Invalid("invalid-answer");
        }

        var hasValue = frame.TryGetProperty("value", out var valueEl);
        bool valueOk;
        if (decision != OperatorDecision.Done
            || rules.HumanKind is null
            || rules.HumanKind == OperatorPromptKind.Acknowledge)
        {
            valueOk = !hasValue;
        }
        else if (!hasValue)
        {
            valueOk = false;
        }
        else
        {
            valueOk = rules.HumanKind switch
            {
                OperatorPromptKind.Confirm => valueEl.ValueKind is JsonValueKind.True or JsonValueKind.False,
                OperatorPromptKind.Choose => StrictJson.TryGetSafeInt64(valueEl, out var idx)
                    && idx >= 0
                    && idx < rules.ChoiceCount,
                _ => valueEl.ValueKind == JsonValueKind.String
                    && (valueEl.GetString()?.Length ?? int.MaxValue) <= MaxInputChars,
            };
        }

        if (!valueOk)
        {
            return OperatorAnswerCheck.Invalid("invalid-answer");
        }

        OperatorRemember? remember = null;
        if (frame.TryGetProperty("remember", out var remEl))
        {
            if (decision != OperatorDecision.Approve
                || !rules.Rememberable
                || remEl.ValueKind != JsonValueKind.String
                || !TryParseRemember(remEl.GetString(), out var parsedRem))
            {
                return OperatorAnswerCheck.Invalid("invalid-answer");
            }
            remember = parsedRem;
        }

        if (!frame.TryGetProperty("grant", out var grantEl))
        {
            return OperatorAnswerCheck.Success(decision, hasValue, null, remember);
        }

        if (decision != OperatorDecision.Approve || !rules.Grantable)
        {
            return OperatorAnswerCheck.Invalid("grant-not-allowed");
        }

        if (grantEl.ValueKind != JsonValueKind.Object
            || !grantEl.TryGetProperty("scope", out var scopeEl)
            || scopeEl.ValueKind != JsonValueKind.String
            || scopeEl.GetString() is not { } grantScope
            || (grantScope != "session" && grantScope != "workspace")
            || !grantEl.TryGetProperty("ttlSeconds", out var ttlEl)
            || !StrictJson.TryGetSafeInt64(ttlEl, out var ttl)
            || ttl < 1
            || ttl > MaxGrantTtlSeconds)
        {
            return OperatorAnswerCheck.Invalid("invalid-answer");
        }

        return OperatorAnswerCheck.Success(
            decision,
            hasValue,
            new OperatorGrant(grantScope, (int)ttl),
            remember);
    }

    public static Dictionary<string, object?> BuildAnswerFields(string id, OperatorUIAnswer answer)
    {
        var fields = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["type"] = "answer",
            ["id"] = id,
            ["decision"] = ToWireString(answer.Decision),
        };

        var val = answer.EffectiveValue;
        switch (val.Kind)
        {
            case OperatorAnswerValueKind.Bool:
                fields["value"] = val.BoolValue!.Value;
                break;
            case OperatorAnswerValueKind.Index:
                fields["value"] = val.IndexValue!.Value;
                break;
            case OperatorAnswerValueKind.Text:
                fields["value"] = val.TextValue!;
                break;
        }

        if (answer.Grant is { } g)
        {
            fields["grant"] = new Dictionary<string, object?>(StringComparer.Ordinal)
            {
                ["scope"] = g.Scope,
                ["ttlSeconds"] = g.TtlSeconds,
            };
        }

        if (answer.Remember is { } r)
        {
            fields["remember"] = ToWireString(r);
        }

        return fields;
    }

    /// <summary>
    /// Validate and build outbound answer fields for <paramref name="request"/>.
    /// Drops any grant not allowed on the request and falls back to the request's
    /// refusal decision if the answer fails <see cref="CheckAnswer"/>.
    /// </summary>
    public static OperatorOutgoingAnswer BuildOutgoingAnswer(OperatorRequest request, OperatorUIAnswer answer)
    {
        var sanitized = answer;
        if (!request.GrantAllowed || sanitized.Decision != OperatorDecision.Approve)
        {
            sanitized = sanitized with { Grant = null };
        }

        var fields = BuildAnswerFields(request.Id, sanitized);
        var encoded = EncodeFrame(fields);
        if (encoded is not null)
        {
            // Strip trailing LF to parse as strict JSON object and validate with CheckAnswer.
            using var doc = StrictJson.ParseStrict(encoded.AsSpan(0, encoded.Length - 1));
            if (doc is not null)
            {
                var check = CheckAnswer(OperatorAnswerRules.FromRequest(request), doc.RootElement);
                if (check.Ok)
                {
                    return new OperatorOutgoingAnswer(fields, sanitized.Decision);
                }
            }
        }

        var refusal = request.Refusal;
        return new OperatorOutgoingAnswer(
            BuildAnswerFields(request.Id, new OperatorUIAnswer(refusal)),
            refusal);
    }

    // --- Windows desktop identity canonicalization and runtime self-app check ---

    private static readonly HashSet<string> WindowsReservedDeviceNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    };

    /// <summary>
    /// True when <paramref name="segment"/> matches a Windows DOS reserved device
    /// name (<c>CON</c>, <c>PRN</c>, <c>AUX</c>, <c>NUL</c>, <c>COM1..COM9</c>,
    /// <c>LPT1..LPT9</c>), case-insensitively with or without an extension.
    /// </summary>
    public static bool IsWindowsReservedDeviceSegment(string segment)
    {
        if (string.IsNullOrEmpty(segment))
        {
            return false;
        }
        var dot = segment.IndexOf('.');
        var stem = dot >= 0 ? segment[..dot] : segment;
        return WindowsReservedDeviceNames.Contains(stem);
    }

    /// <summary>
    /// True when <paramref name="value"/> contains any Unicode Cc control character
    /// (C0, DEL, or C1) or any Unicode bidi override/isolate/directional mark
    /// (U+202A..U+202E, U+2066..U+2069, U+200E, U+200F, U+061C), or lone surrogates.
    /// </summary>
    public static bool HasBidiOrControlScalar(string value)
    {
        var span = value.AsSpan();
        var i = 0;
        while (i < span.Length)
        {
            if (Rune.DecodeFromUtf16(span[i..], out var rune, out var consumed)
                != System.Buffers.OperationStatus.Done)
            {
                return true;
            }
            i += consumed;
            var v = rune.Value;
            if (v < 0x20
                || (v >= 0x7F && v <= 0x9F)
                || (v >= 0x202A && v <= 0x202E)
                || (v >= 0x2066 && v <= 0x2069)
                || v == 0x200E
                || v == 0x200F
                || v == 0x061C
                || Rune.GetUnicodeCategory(rune) == UnicodeCategory.Control)
            {
                return true;
            }
        }
        return false;
    }

    /// <summary>
    /// Canonicalize a Windows <c>path:</c> value matching
    /// <c>src/engine/adapters/desktop/desktop-identity.ts</c> with additional Windows
    /// hardening: collapses <c>.</c> and duplicate backslashes, and rejects UNC paths,
    /// forward slashes, colons past index 1 (NTFS ADS), <c>..</c>, trailing
    /// separators/dots/spaces, 8.3 short names, Windows reserved device names
    /// (<c>CON</c>/<c>PRN</c>/<c>AUX</c>/<c>NUL</c>/<c>COM1..9</c>/<c>LPT1..9</c>),
    /// and bidi/Cc scalars. Case folding uses <see cref="StringComparison.OrdinalIgnoreCase"/>
    /// as an NTFS upcase approximation; the W2c/W2d Win32 adapter resolves junctions
    /// with <c>GetFinalPathNameByHandle</c> prior to passing paths here.
    /// </summary>
    public static string? CanonicalizeWindowsPath(string value)
    {
        if (string.IsNullOrEmpty(value)
            || HasBidiOrControlScalar(value)
            || !WindowsPathPattern.IsMatch(value))
        {
            return null;
        }
        if (value.EndsWith('\\'))
        {
            return null;
        }
        var drive = value[..2];
        var rawSegments = value[3..].Split('\\');
        var last = rawSegments[^1];
        if (last.Length == 0 || last == "." || last == "..")
        {
            return null;
        }
        var output = new List<string>(rawSegments.Length);
        foreach (var seg in rawSegments)
        {
            if (seg.Length == 0 || seg == ".")
            {
                continue;
            }
            if (seg == "..")
            {
                return null;
            }
            if (seg.EndsWith('.') || seg.EndsWith(' '))
            {
                return null;
            }
            if (IsWindowsShortNameSegment(seg) || IsWindowsReservedDeviceSegment(seg))
            {
                return null;
            }
            output.Add(seg);
        }
        if (output.Count == 0)
        {
            return null;
        }
        return $"{drive}\\{string.Join('\\', output)}";
    }

    /// <summary>
    /// Parse a Windows desktop identity (<c>aumid:&lt;AppUserModelID&gt;</c> or
    /// <c>path:&lt;C:\full\path\app.exe&gt;</c>), rejecting wildcards, padding,
    /// bidi overrides/isolates, Cc control characters, reserved device names,
    /// or invalid path forms.
    /// </summary>
    public static ParsedWindowsDesktopIdentity? TryParseWindowsDesktopIdentity(string? raw)
    {
        if (string.IsNullOrEmpty(raw)
            || raw.Length > MaxDesktopIdChars
            || HasBidiOrControlScalar(raw)
            || !string.Equals(raw.Trim(), raw, StringComparison.Ordinal))
        {
            return null;
        }

        if (raw.StartsWith("aumid:", StringComparison.Ordinal))
        {
            var value = raw["aumid:".Length..];
            if (!WindowsAumidPattern.IsMatch(value))
            {
                return null;
            }
            return new ParsedWindowsDesktopIdentity(WindowsDesktopIdentityForm.Aumid, value);
        }

        if (raw.StartsWith("path:", StringComparison.Ordinal))
        {
            var value = raw["path:".Length..];
            var canonical = CanonicalizeWindowsPath(value);
            if (canonical is null)
            {
                return null;
            }
            return new ParsedWindowsDesktopIdentity(WindowsDesktopIdentityForm.Path, canonical);
        }

        return null;
    }

    /// <summary>
    /// Check whether a Windows identity matches Browxai itself, combining static
    /// image-name entries (<c>browxai-desktop-helper.exe</c>, <c>Browxai.exe</c>),
    /// runtime MSIX Package Family Name and package-root resolution, and unpackaged
    /// install-root and bundled executable paths (including bundled <c>node.exe</c>
    /// and staged helper binaries; RFC 0028 section 4.1).
    /// </summary>
    public static bool IsWindowsSelfApp(
        string rawIdentity,
        WindowsRuntimeSelfIdentity? runtimeSelf = null)
    {
        var parsed = TryParseWindowsDesktopIdentity(rawIdentity);
        if (parsed is null)
        {
            return false;
        }

        if (DesktopIdentity.IsBrowxaiSelf(parsed.CanonicalFormatted, DoctorFindingPlatform.Windows))
        {
            return true;
        }

        if (parsed.Form == WindowsDesktopIdentityForm.Path
            && string.Equals(parsed.MatchKey, "browxai.exe", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        if (runtimeSelf is not null)
        {
            if (parsed.Form == WindowsDesktopIdentityForm.Aumid
                && !string.IsNullOrWhiteSpace(runtimeSelf.PackageFamilyName)
                && string.Equals(parsed.MatchKey, ToAsciiLower(runtimeSelf.PackageFamilyName.Trim()), StringComparison.Ordinal))
            {
                return true;
            }

            if (parsed.Form == WindowsDesktopIdentityForm.Path)
            {
                if (IsPathUnderRoot(parsed.CanonicalValue, runtimeSelf.PackageRootPath)
                    || IsPathUnderRoot(parsed.CanonicalValue, runtimeSelf.InstallRootPath))
                {
                    return true;
                }

                if (runtimeSelf.BundledExecutablePaths is { Count: > 0 } bundledPaths)
                {
                    foreach (var bundled in bundledPaths)
                    {
                        if (string.IsNullOrWhiteSpace(bundled))
                        {
                            continue;
                        }
                        var canonicalBundled = CanonicalizeWindowsPath(bundled.Trim());
                        if (canonicalBundled is not null
                            && string.Equals(parsed.CanonicalValue, canonicalBundled, StringComparison.OrdinalIgnoreCase))
                        {
                            return true;
                        }
                    }
                }
            }
        }

        return false;
    }

    private static bool IsPathUnderRoot(string canonicalPath, string? rootPath)
    {
        if (string.IsNullOrWhiteSpace(rootPath))
        {
            return false;
        }
        var rootTrimmed = rootPath.Trim().TrimEnd('\\');
        var canonicalRoot = CanonicalizeWindowsPath(rootTrimmed);
        if (canonicalRoot is null)
        {
            return false;
        }
        return string.Equals(canonicalPath, canonicalRoot, StringComparison.OrdinalIgnoreCase)
            || canonicalPath.StartsWith(canonicalRoot + "\\", StringComparison.OrdinalIgnoreCase);
    }

    public static bool IsWindowsBuiltInPermabanned(
        string rawIdentity,
        WindowsRuntimeSelfIdentity? runtimeSelf = null)
    {
        if (IsWindowsSelfApp(rawIdentity, runtimeSelf))
        {
            return true;
        }
        return DesktopIdentity.IsBuiltInPermabanned(rawIdentity, DoctorFindingPlatform.Windows);
    }

    // --- Desktop live sets and open notices (RFC 0025 Slice P6) ---

    public static bool HasAsciiControlChar(string value)
    {
        foreach (var ch in value)
        {
            if (ch < 0x20 || ch == 0x7F)
            {
                return true;
            }
        }
        return false;
    }

    private static bool IsValidWireIdentity(JsonElement el, out string value)
    {
        value = "";
        if (el.ValueKind != JsonValueKind.String || el.GetString() is not { } s)
        {
            return false;
        }
        if (s.Length == 0 || s.Length > MaxDesktopIdChars || HasAsciiControlChar(s))
        {
            return false;
        }
        if (!string.Equals(s.Trim(), s, StringComparison.Ordinal))
        {
            return false;
        }
        value = s;
        return true;
    }

    /// <summary>
    /// Wire-only validation for <c>desktop-lists</c> frames matching
    /// <c>checkDesktopListsFrame</c> in <c>src/helper/operator-desktop-frames.ts</c>.
    /// </summary>
    public static OperatorDesktopListsCheck CheckDesktopListsWire(JsonElement frame)
    {
        if (frame.ValueKind != JsonValueKind.Object)
        {
            return OperatorDesktopListsCheck.Invalid("invalid-desktop-lists");
        }

        foreach (var prop in frame.EnumerateObject())
        {
            if (!DesktopListsAllowedKeys.Contains(prop.Name))
            {
                return OperatorDesktopListsCheck.Invalid("invalid-desktop-lists");
            }
        }

        if (frame.TryGetProperty("v", out var vEl)
            && (!TryGetFiniteNumber(vEl, out var vNum) || vNum != ProtocolVersion))
        {
            return OperatorDesktopListsCheck.Invalid("invalid-desktop-lists");
        }

        if (!frame.TryGetProperty("type", out var typeEl)
            || typeEl.ValueKind != JsonValueKind.String
            || !string.Equals(typeEl.GetString(), "desktop-lists", StringComparison.Ordinal))
        {
            return OperatorDesktopListsCheck.Invalid("invalid-desktop-lists");
        }

        if (!frame.TryGetProperty("alwaysAllow", out var allowEl)
            || !TryReadWireIdentityArray(allowEl, out var alwaysAllow))
        {
            return OperatorDesktopListsCheck.Invalid("invalid-desktop-lists");
        }

        if (!frame.TryGetProperty("permaban", out var banEl)
            || !TryReadWireIdentityArray(banEl, out var permaban))
        {
            return OperatorDesktopListsCheck.Invalid("invalid-desktop-lists");
        }

        Dictionary<string, string>? teams = null;
        if (frame.TryGetProperty("alwaysAllowTeams", out var teamsEl))
        {
            if (teamsEl.ValueKind != JsonValueKind.Object)
            {
                return OperatorDesktopListsCheck.Invalid("invalid-desktop-lists");
            }
            teams = new Dictionary<string, string>(StringComparer.Ordinal);
            var count = 0;
            foreach (var prop in teamsEl.EnumerateObject())
            {
                count++;
                if (count > MaxDesktopListEntries)
                {
                    return OperatorDesktopListsCheck.Invalid("invalid-desktop-lists");
                }
                if (prop.Name.Length == 0
                    || prop.Name.Length > MaxDesktopIdChars
                    || HasAsciiControlChar(prop.Name)
                    || !string.Equals(prop.Name.Trim(), prop.Name, StringComparison.Ordinal)
                    || prop.Value.ValueKind != JsonValueKind.String
                    || prop.Value.GetString() is not { } team
                    || !DesktopIdentity.IsValidDesktopSignerTeamId(team))
                {
                    return OperatorDesktopListsCheck.Invalid("invalid-desktop-lists");
                }
                teams[prop.Name] = team;
            }
        }

        return OperatorDesktopListsCheck.Success(new OperatorDesktopLists(alwaysAllow, permaban, teams));
    }

    private static bool TryReadWireIdentityArray(JsonElement arr, out List<string> output)
    {
        output = [];
        if (arr.ValueKind != JsonValueKind.Array || arr.GetArrayLength() > MaxDesktopListEntries)
        {
            return false;
        }
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var item in arr.EnumerateArray())
        {
            if (!IsValidWireIdentity(item, out var s) || !seen.Add(s))
            {
                return false;
            }
            output.Add(s);
        }
        return true;
    }

    /// <summary>
    /// Full wire + domain validation for <c>desktop-lists</c> frames for the specified
    /// platform (defaults to <see cref="DoctorFindingPlatform.Windows"/>; pass
    /// <see cref="DoctorFindingPlatform.Macos"/> for macOS golden parity).
    /// </summary>
    public static OperatorDesktopListsCheck CheckDesktopLists(
        JsonElement frame,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        var wire = CheckDesktopListsWire(frame);
        if (!wire.Ok || wire.Lists is null)
        {
            return wire;
        }

        var allowCheck = ValidateDomainIdentityList(wire.Lists.AlwaysAllow, platform, windowsSelf);
        if (allowCheck.ErrorCode is not null)
        {
            return OperatorDesktopListsCheck.Invalid(allowCheck.ErrorCode);
        }

        var banCheck = ValidateDomainIdentityList(wire.Lists.Permaban, platform, windowsSelf);
        if (banCheck.ErrorCode is not null)
        {
            return OperatorDesktopListsCheck.Invalid(banCheck.ErrorCode);
        }

        Dictionary<string, string>? validatedTeams = null;
        if (wire.Lists.AlwaysAllowTeams is { } rawTeams)
        {
            validatedTeams = new Dictionary<string, string>(StringComparer.Ordinal);
            var seenTeamKeys = new HashSet<string>(StringComparer.Ordinal);
            foreach (var (rawId, team) in rawTeams)
            {
                var (key, err) = ValidateSingleDomainIdentity(rawId, platform, windowsSelf);
                if (err is not null)
                {
                    return OperatorDesktopListsCheck.Invalid(err);
                }
                if (!allowCheck.Keys.Contains(key!) || !seenTeamKeys.Add(key!))
                {
                    return OperatorDesktopListsCheck.Invalid("invalid-desktop-lists");
                }
                validatedTeams[rawId] = team;
            }
        }

        return OperatorDesktopListsCheck.Success(
            new OperatorDesktopLists(wire.Lists.AlwaysAllow, wire.Lists.Permaban, validatedTeams));
    }

    public static Dictionary<string, object?>? BuildDesktopListsFields(
        OperatorDesktopLists lists,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        var fields = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["type"] = "desktop-lists",
            ["alwaysAllow"] = lists.AlwaysAllow,
            ["permaban"] = lists.Permaban,
        };
        if (lists.AlwaysAllowTeams is { Count: > 0 } teams)
        {
            fields["alwaysAllowTeams"] = teams;
        }

        var encoded = EncodeFrame(fields);
        if (encoded is null)
        {
            return null;
        }
        using var doc = StrictJson.ParseStrict(encoded.AsSpan(0, encoded.Length - 1));
        if (doc is null)
        {
            return null;
        }
        return CheckDesktopLists(doc.RootElement, platform, windowsSelf).Ok ? fields : null;
    }

    /// <summary>
    /// Wire-only validation for <c>desktop-open-notice</c> frames matching
    /// <c>checkDesktopOpenNoticeFrame</c> in <c>src/helper/operator-desktop-frames.ts</c>.
    /// </summary>
    public static OperatorDesktopOpenNoticeCheck CheckDesktopOpenNoticeWire(JsonElement frame)
    {
        if (frame.ValueKind != JsonValueKind.Object)
        {
            return OperatorDesktopOpenNoticeCheck.Invalid("invalid-desktop-open-notice");
        }

        foreach (var prop in frame.EnumerateObject())
        {
            if (!DesktopOpenNoticeAllowedKeys.Contains(prop.Name))
            {
                return OperatorDesktopOpenNoticeCheck.Invalid("invalid-desktop-open-notice");
            }
        }

        if (frame.TryGetProperty("v", out var vEl)
            && (!TryGetFiniteNumber(vEl, out var vNum) || vNum != ProtocolVersion))
        {
            return OperatorDesktopOpenNoticeCheck.Invalid("invalid-desktop-open-notice");
        }

        if (!frame.TryGetProperty("type", out var typeEl)
            || typeEl.ValueKind != JsonValueKind.String
            || !string.Equals(typeEl.GetString(), "desktop-open-notice", StringComparison.Ordinal))
        {
            return OperatorDesktopOpenNoticeCheck.Invalid("invalid-desktop-open-notice");
        }

        if (!frame.TryGetProperty("app", out var appEl) || !IsValidWireIdentity(appEl, out var app))
        {
            return OperatorDesktopOpenNoticeCheck.Invalid("invalid-desktop-open-notice");
        }

        if (!frame.TryGetProperty("via", out var viaEl)
            || viaEl.ValueKind != JsonValueKind.String
            || !TryParseDesktopOpenVia(viaEl.GetString(), out var via))
        {
            return OperatorDesktopOpenNoticeCheck.Invalid("invalid-desktop-open-notice");
        }

        return OperatorDesktopOpenNoticeCheck.Success(new OperatorDesktopOpenNotice(app, via));
    }

    /// <summary>
    /// Wire + platform domain validation for inbound <c>desktop-open-notice</c> frames.
    /// Rejects invalid platform identities and built-in Permaban / self-app entries.
    /// </summary>
    public static OperatorDesktopOpenNotice? ParseDesktopOpenNotice(
        JsonElement frame,
        DoctorFindingPlatform platform = DoctorFindingPlatform.Windows,
        WindowsRuntimeSelfIdentity? windowsSelf = null)
    {
        var wire = CheckDesktopOpenNoticeWire(frame);
        if (!wire.Ok || wire.Notice is null)
        {
            return null;
        }
        var (_, err) = ValidateSingleDomainIdentity(wire.Notice.App, platform, windowsSelf);
        return err is null ? wire.Notice : null;
    }

    private static (HashSet<string> Keys, string? ErrorCode) ValidateDomainIdentityList(
        IReadOnlyList<string> rawList,
        DoctorFindingPlatform platform,
        WindowsRuntimeSelfIdentity? windowsSelf)
    {
        var keys = new HashSet<string>(StringComparer.Ordinal);
        foreach (var raw in rawList)
        {
            var (key, err) = ValidateSingleDomainIdentity(raw, platform, windowsSelf);
            if (err is not null)
            {
                return (keys, err);
            }
            if (!keys.Add(key!))
            {
                return (keys, "invalid-desktop-lists");
            }
        }
        return (keys, null);
    }

    private static (string? Key, string? ErrorCode) ValidateSingleDomainIdentity(
        string raw,
        DoctorFindingPlatform platform,
        WindowsRuntimeSelfIdentity? windowsSelf)
    {
        if (platform == DoctorFindingPlatform.Macos)
        {
            if (!DesktopIdentity.IsValidBundleId(raw))
            {
                return (null, "invalid-desktop-lists");
            }
            if (DesktopIdentity.IsBuiltInPermabanned(raw, DoctorFindingPlatform.Macos))
            {
                return (null, DesktopIdentity.IsBrowxaiSelf(raw, DoctorFindingPlatform.Macos) ? "self-app" : "built-in-ban");
            }
            return (raw.ToLowerInvariant(), null);
        }

        if (platform == DoctorFindingPlatform.Windows)
        {
            var parsed = TryParseWindowsDesktopIdentity(raw);
            if (parsed is null)
            {
                return (null, "invalid-desktop-lists");
            }
            if (IsWindowsSelfApp(raw, windowsSelf))
            {
                return (null, "self-app");
            }
            if (DesktopIdentity.IsBuiltInPermabanned(parsed.CanonicalFormatted, DoctorFindingPlatform.Windows))
            {
                return (null, "built-in-ban");
            }
            return (parsed.ComparisonKey, null);
        }

        // Linux fallback: reject control chars/padding and built-in bans.
        if (DesktopIdentity.IsBuiltInPermabanned(raw, DoctorFindingPlatform.Linux))
        {
            return (null, DesktopIdentity.IsBrowxaiSelf(raw, DoctorFindingPlatform.Linux) ? "self-app" : "built-in-ban");
        }
        return (raw, null);
    }

    // --- Primitive JSON helpers ---

    private static bool TryGetFiniteNumber(JsonElement el, out double value)
    {
        value = 0;
        if (el.ValueKind != JsonValueKind.Number)
        {
            return false;
        }
        if (el.TryGetDouble(out var d) && double.IsFinite(d))
        {
            value = d;
            return true;
        }
        return false;
    }

    private static bool TryGetStrictBool(JsonElement el, out bool value)
    {
        if (el.ValueKind == JsonValueKind.True)
        {
            value = true;
            return true;
        }
        if (el.ValueKind == JsonValueKind.False)
        {
            value = false;
            return true;
        }
        value = false;
        return false;
    }

    private static bool TryGetBoundedString(
        JsonElement obj,
        string propertyName,
        int maxUtf16Length,
        bool allowEmpty,
        out string value)
    {
        value = "";
        if (!obj.TryGetProperty(propertyName, out var el))
        {
            return false;
        }
        return TryReadBoundedString(el, maxUtf16Length, allowEmpty, out value);
    }

    private static bool TryReadBoundedString(
        JsonElement el,
        int maxUtf16Length,
        bool allowEmpty,
        out string value)
    {
        value = "";
        if (el.ValueKind != JsonValueKind.String || el.GetString() is not { } s)
        {
            return false;
        }
        if (s.Length > maxUtf16Length || (!allowEmpty && s.Length == 0))
        {
            return false;
        }
        value = s;
        return true;
    }

    private static bool IsPrintableNonSpaceAscii(string s)
    {
        foreach (var ch in s)
        {
            if (ch <= 0x20 || ch >= 0x7F)
            {
                return false;
            }
        }
        return s.Length > 0;
    }
}
