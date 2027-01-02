#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;

namespace Browxai.Core;

/// <summary>
/// Strict RFC 8259 JSON syntax validation, duplicate-key detection (including
/// Unicode-escaped keys), and deterministic JSON literal encoders matching
/// Swift <c>status-capability-model.swift</c>.
/// </summary>
public static class StrictJson
{
    public const int DefaultMaxDepth = 256;

    /// <summary>
    /// Parse strict RFC 8259 UTF-8 JSON bytes into a <see cref="JsonDocument"/>,
    /// rejecting UTF-8 BOMs, comments, trailing commas, excessive depth,
    /// duplicate object member names at any nesting level, and any key or string
    /// that does not decode to well-formed UTF-16 (such as a lone surrogate escape),
    /// so callers can read every string without an exception.
    /// </summary>
    public static JsonDocument? ParseStrict(ReadOnlySpan<byte> utf8Bytes, int maxDepth = DefaultMaxDepth)
    {
        if (utf8Bytes.Length == 0)
        {
            return null;
        }
        // Reject raw UTF-8 BOM (0xEF 0xBB 0xBF) matching daemon JSON.parse and Swift isStrictJSON.
        if (utf8Bytes.Length >= 3 && utf8Bytes[0] == 0xEF && utf8Bytes[1] == 0xBB && utf8Bytes[2] == 0xBF)
        {
            return null;
        }

        try
        {
            var readerOptions = new JsonReaderOptions
            {
                AllowTrailingCommas = false,
                CommentHandling = JsonCommentHandling.Disallow,
                MaxDepth = maxDepth,
            };
            var reader = new Utf8JsonReader(utf8Bytes, readerOptions);
            if (!ScanNoDuplicateKeys(ref reader, 0, maxDepth))
            {
                return null;
            }
            if (reader.Read())
            {
                return null;
            }

            var docOptions = new JsonDocumentOptions
            {
                AllowTrailingCommas = false,
                CommentHandling = JsonCommentHandling.Disallow,
                MaxDepth = maxDepth,
            };
            return JsonDocument.Parse(utf8Bytes.ToArray(), docOptions);
        }
        catch (JsonException)
        {
            return null;
        }
        catch (InvalidOperationException)
        {
            // Utf8JsonReader.GetString throws this for a string with no valid UTF-16 form.
            return null;
        }
    }

    public static JsonDocument? ParseStrict(string text, int maxDepth = DefaultMaxDepth)
    {
        if (string.IsNullOrEmpty(text))
        {
            return null;
        }
        return ParseStrict(Encoding.UTF8.GetBytes(text), maxDepth);
    }

    private static bool ScanNoDuplicateKeys(ref Utf8JsonReader reader, int depth, int maxDepth)
    {
        if (depth > maxDepth || !reader.Read())
        {
            return false;
        }
        return ScanCurrentToken(ref reader, depth, maxDepth);
    }

    private static bool ScanCurrentToken(ref Utf8JsonReader reader, int depth, int maxDepth)
    {
        if (depth > maxDepth)
        {
            return false;
        }
        switch (reader.TokenType)
        {
            case JsonTokenType.StartObject:
            {
                var seen = new HashSet<string>(StringComparer.Ordinal);
                while (reader.Read())
                {
                    if (reader.TokenType == JsonTokenType.EndObject)
                    {
                        return true;
                    }
                    if (reader.TokenType != JsonTokenType.PropertyName)
                    {
                        return false;
                    }
                    var name = reader.GetString();
                    if (name is null || !seen.Add(name))
                    {
                        return false;
                    }
                    if (!ScanNoDuplicateKeys(ref reader, depth + 1, maxDepth))
                    {
                        return false;
                    }
                }
                return false;
            }
            case JsonTokenType.StartArray:
            {
                while (reader.Read())
                {
                    if (reader.TokenType == JsonTokenType.EndArray)
                    {
                        return true;
                    }
                    if (!ScanCurrentToken(ref reader, depth + 1, maxDepth))
                    {
                        return false;
                    }
                }
                return false;
            }
            case JsonTokenType.String:
                return reader.GetString() is not null;
            case JsonTokenType.Number:
            case JsonTokenType.True:
            case JsonTokenType.False:
            case JsonTokenType.Null:
                return true;
            default:
                return false;
        }
    }

    /// <summary>
    /// Encode a string as a JSON string literal matching Swift <c>jsonStringLiteral</c>
    /// (preserves non-ASCII UTF-8 characters verbatim and escapes control chars, quotes, and backslashes).
    /// </summary>
    public static string EncodeStringLiteral(string value)
    {
        var sb = new StringBuilder(value.Length + 2);
        sb.Append('"');
        foreach (var ch in value)
        {
            switch (ch)
            {
                case '"':
                    sb.Append("\\\"");
                    break;
                case '\\':
                    sb.Append("\\\\");
                    break;
                case '\b':
                    sb.Append("\\b");
                    break;
                case '\f':
                    sb.Append("\\f");
                    break;
                case '\n':
                    sb.Append("\\n");
                    break;
                case '\r':
                    sb.Append("\\r");
                    break;
                case '\t':
                    sb.Append("\\t");
                    break;
                default:
                    if (ch < 0x20)
                    {
                        sb.Append("\\u");
                        sb.Append(((int)ch).ToString("x4", CultureInfo.InvariantCulture));
                    }
                    else
                    {
                        sb.Append(ch);
                    }
                    break;
            }
        }
        sb.Append('"');
        return sb.ToString();
    }

    public static string EncodeStringArray(IReadOnlyList<string> values)
    {
        if (values.Count == 0)
        {
            return "[]";
        }
        var parts = new string[values.Count];
        for (var i = 0; i < values.Count; i++)
        {
            parts[i] = EncodeStringLiteral(values[i]);
        }
        return "[" + string.Join(", ", parts) + "]";
    }

    /// <summary>
    /// Parse a JSON number strictly as a finite safe integer (within +/- (2^53 - 1)) with no fractional part.
    /// </summary>
    public static bool TryGetSafeInt64(JsonElement el, out long value)
    {
        value = 0;
        if (el.ValueKind != JsonValueKind.Number)
        {
            return false;
        }
        if (el.TryGetInt64(out var i64))
        {
            if (Math.Abs(i64) <= SettingsValidators.MaxSafeSettingInt)
            {
                value = i64;
                return true;
            }
            return false;
        }
        if (el.TryGetDouble(out var d)
            && double.IsFinite(d)
            && d == Math.Floor(d)
            && Math.Abs(d) <= SettingsValidators.MaxSafeSettingInt)
        {
            value = (long)d;
            return true;
        }
        return false;
    }

    /// <summary>
    /// Strict canonical Base64 decode enforcing exact byte length and canonical encoding
    /// (zero whitespace, canonical padding).
    /// </summary>
    public static byte[]? DecodeStrictBase64(string raw, int expectedLength)
    {
        if (string.IsNullOrEmpty(raw))
        {
            return null;
        }
        foreach (var ch in raw)
        {
            if (char.IsWhiteSpace(ch))
            {
                return null;
            }
        }
        try
        {
            var decoded = Convert.FromBase64String(raw);
            if (decoded.Length != expectedLength)
            {
                return null;
            }
            if (!string.Equals(Convert.ToBase64String(decoded), raw, StringComparison.Ordinal))
            {
                return null;
            }
            return decoded;
        }
        catch (FormatException)
        {
            return null;
        }
    }

    public static readonly JsonSerializerOptions RelaxedEscapingOptions = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };
}
