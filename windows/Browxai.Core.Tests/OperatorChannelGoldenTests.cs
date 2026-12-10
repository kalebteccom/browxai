#nullable enable

using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class OperatorChannelGoldenTests
{
    private static JsonNode? ExpandShorthands(JsonElement el)
    {
        switch (el.ValueKind)
        {
            case JsonValueKind.Object:
            {
                if (el.TryGetProperty("$repeat", out var repEl)
                    && repEl.ValueKind == JsonValueKind.String
                    && el.TryGetProperty("times", out var timesEl)
                    && timesEl.TryGetInt32(out var times))
                {
                    var prefix = el.TryGetProperty("$prefix", out var prefEl) && prefEl.ValueKind == JsonValueKind.String
                        ? prefEl.GetString()!
                        : "";
                    var piece = repEl.GetString()!;
                    var sb = new StringBuilder(prefix.Length + (piece.Length * times));
                    sb.Append(prefix);
                    for (var i = 0; i < times; i++)
                    {
                        sb.Append(piece);
                    }
                    return JsonValue.Create(sb.ToString());
                }

                if (el.TryGetProperty("$seq", out var seqEl)
                    && seqEl.ValueKind == JsonValueKind.String
                    && el.TryGetProperty("count", out var countEl)
                    && countEl.TryGetInt32(out var count))
                {
                    var prefix = seqEl.GetString()!;
                    var arr = new JsonArray();
                    for (var i = 0; i < count; i++)
                    {
                        arr.Add(JsonValue.Create($"{prefix}{i}"));
                    }
                    return arr;
                }

                var obj = new JsonObject();
                foreach (var prop in el.EnumerateObject())
                {
                    obj[prop.Name] = ExpandShorthands(prop.Value);
                }
                return obj;
            }
            case JsonValueKind.Array:
            {
                var arr = new JsonArray();
                foreach (var item in el.EnumerateArray())
                {
                    arr.Add(ExpandShorthands(item));
                }
                return arr;
            }
            case JsonValueKind.String:
                return JsonValue.Create(el.GetString());
            case JsonValueKind.Number:
                if (el.TryGetInt64(out var i64)) return JsonValue.Create(i64);
                return JsonValue.Create(el.GetDouble());
            case JsonValueKind.True:
                return JsonValue.Create(true);
            case JsonValueKind.False:
                return JsonValue.Create(false);
            default:
                return null;
        }
    }

    private static JsonDocument ExpandToDocument(JsonElement el)
    {
        var expanded = ExpandShorthands(el);
        var json = expanded is null ? "null" : expanded.ToJsonString();
        return JsonDocument.Parse(json);
    }

    private static string CanonicalizeJson(IReadOnlyDictionary<string, object?> fields)
    {
        var bytes = OperatorChannelProtocol.EncodeFrame(fields);
        Assert.NotNull(bytes);
        return Encoding.UTF8.GetString(bytes!, 0, bytes!.Length - 1);
    }

    private static string CanonicalizeElementWithVersion(JsonElement obj, string id)
    {
        var dict = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["type"] = "answer",
            ["id"] = id,
        };
        foreach (var prop in obj.EnumerateObject())
        {
            dict[prop.Name] = prop.Value.ValueKind switch
            {
                JsonValueKind.String => prop.Value.GetString(),
                JsonValueKind.True => true,
                JsonValueKind.False => false,
                JsonValueKind.Number => prop.Value.TryGetInt64(out var l) ? (object)l : prop.Value.GetDouble(),
                _ => null,
            };
        }
        return CanonicalizeJson(dict);
    }

    [Fact]
    public void LimitsGoldenMatchesAllProtocolConstants()
    {
        using var doc = GoldenFixtures.Load("operator-channel", "limits.json");
        var root = doc.RootElement;

        Assert.Equal(OperatorChannelProtocol.ProtocolVersion, root.GetProperty("version").GetInt32());
        Assert.Equal(OperatorChannelProtocol.MaxFrameBytes, root.GetProperty("maxFrameBytes").GetInt32());
        Assert.Equal(OperatorChannelProtocol.MaxGrantTtlSeconds, root.GetProperty("maxGrantTtlSeconds").GetInt32());
        Assert.Equal(OperatorChannelProtocol.MinTokenLength, root.GetProperty("minTokenLength").GetInt32());
        Assert.Equal(OperatorChannelProtocol.MaxInputChars, root.GetProperty("maxInputChars").GetInt32());
        Assert.Equal(OperatorChannelProtocol.MaxChoices, root.GetProperty("maxChoices").GetInt32());
        Assert.Equal(OperatorChannelProtocol.MaxPending, root.GetProperty("maxPending").GetInt32());
        Assert.Equal(OperatorChannelProtocol.MaxDesktopListEntries, root.GetProperty("maxDesktopListEntries").GetInt32());
        Assert.Equal(OperatorChannelProtocol.MaxDesktopIdChars, root.GetProperty("maxDesktopIdChars").GetInt32());

        var classLimits = root.GetProperty("classLimit");
        var sessionLimits = root.GetProperty("sessionLimit");
        foreach (var cls in Enum.GetValues<OperatorPromptClass>())
        {
            var wire = OperatorChannelProtocol.ToWireString(cls);
            Assert.Equal(classLimits.GetProperty(wire).GetInt32(), OperatorChannelProtocol.ClassLimit(cls));
            Assert.Equal(sessionLimits.GetProperty(wire).GetInt32(), OperatorChannelProtocol.SessionLimit(cls));
        }

        var expectedScopes = root.GetProperty("personOnlyScopes")
            .EnumerateArray()
            .Select(e => e.GetString()!)
            .ToHashSet(StringComparer.Ordinal);
        Assert.True(expectedScopes.SetEquals(OperatorChannelProtocol.PersonOnlyScopes));
    }

    [Fact]
    public void HandshakeGoldenProofsAndMatchesVerify()
    {
        using var doc = GoldenFixtures.Load("operator-channel", "handshake.json");
        var root = doc.RootElement;
        var token = root.GetProperty("token").GetString()!;
        var helloNonce = root.GetProperty("helloNonce").GetString()!;
        var daemonNonce = root.GetProperty("daemonNonce").GetString()!;
        var proofs = root.GetProperty("proofs");

        Assert.Equal(
            proofs.GetProperty("daemon").GetString(),
            OperatorChannelProtocol.ComputeHandshakeProof(token, OperatorProofRole.Daemon, helloNonce, daemonNonce));
        Assert.Equal(
            proofs.GetProperty("browxai").GetString(),
            OperatorChannelProtocol.ComputeHandshakeProof(token, OperatorProofRole.Browxai, helloNonce, daemonNonce));

        var matches = root.GetProperty("matches").EnumerateArray().ToList();
        Assert.True(matches.Count > 5);
        foreach (var m in matches)
        {
            var name = m.GetProperty("name").GetString()!;
            var expectedHex = m.GetProperty("expected").GetString()!;
            var expectedMatch = m.GetProperty("matches").GetBoolean();
            var got = OperatorChannelProtocol.ProofMatches(expectedHex, m.GetProperty("presented"));
            Assert.True(got == expectedMatch, $"handshake match case '{name}': expected {expectedMatch}, got {got}");
        }

        Assert.True(OperatorChannelProtocol.IsValidNonce(helloNonce));
        Assert.True(OperatorChannelProtocol.IsValidNonce(daemonNonce));
        Assert.False(OperatorChannelProtocol.IsValidNonce("abc"));
        Assert.False(OperatorChannelProtocol.IsValidNonce(new string('a', 130)));
        Assert.False(OperatorChannelProtocol.IsValidNonce("A1B2C3D4E5F60718"));
        Assert.False(OperatorChannelProtocol.IsValidNonce("a1b2c3d4e5f6071")); // odd length
    }

    [Fact]
    public void RequestsGoldenParsesEveryRequestKindAndField()
    {
        using var doc = GoldenFixtures.Load("operator-channel", "requests.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.True(cases.Count > 10);

        var seenKinds = new HashSet<OperatorPromptKind>();
        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            var frame = c.GetProperty("frame");
            var app = c.GetProperty("app");

            var parsed = OperatorChannelProtocol.ParseRequest(frame);
            Assert.True(parsed.Kind == OperatorRequestParseKind.Request, $"requests '{name}': expected Request, got {parsed.Kind}:{parsed.RefuseCode}");
            var r = parsed.Request!;
            seenKinds.Add(r.Kind);

            Assert.Equal(c.GetProperty("id").GetString(), r.Id);
            Assert.Equal(app.GetProperty("kind").GetString(), OperatorChannelProtocol.ToWireString(r.Kind));
            Assert.Equal(c.GetProperty("class").GetString(), OperatorChannelProtocol.ToWireString(r.PromptClass));
            Assert.Equal(app.GetProperty("grantAllowed").GetBoolean(), r.GrantAllowed);
            Assert.Equal(app.GetProperty("refusal").GetString(), OperatorChannelProtocol.ToWireString(r.Refusal));
            Assert.Equal((ulong)app.GetProperty("daemonTimeoutMs").GetInt64(), r.DaemonTimeoutMs);

            var expectedTruncated = frame.TryGetProperty("truncated", out var tEl) && tEl.GetBoolean();
            Assert.Equal(expectedTruncated, r.Truncated);
            var expectedSecret = frame.TryGetProperty("secret", out var sEl) && sEl.GetBoolean();
            Assert.Equal(expectedSecret, r.Secret);

            if (r.Kind == OperatorPromptKind.Approval)
            {
                Assert.Equal(frame.GetProperty("summary").GetString(), r.Summary);
                var expectedApp = frame.TryGetProperty("app", out var aEl) ? aEl.GetString()! : "";
                Assert.Equal(expectedApp, r.App);
                var expectedRem = frame.TryGetProperty("rememberable", out var remEl) && remEl.GetBoolean();
                Assert.Equal(expectedRem, r.Rememberable);
            }
            else
            {
                Assert.Equal(frame.GetProperty("prompt").GetString(), r.Prompt);
                var expectedChoices = frame.TryGetProperty("choices", out var chEl)
                    ? chEl.EnumerateArray().Select(x => x.GetString()!).ToList()
                    : new List<string>();
                Assert.Equal(expectedChoices, r.Choices);
            }
        }

        Assert.True(seenKinds.SetEquals(Enum.GetValues<OperatorPromptKind>()));
    }

    [Fact]
    public void WireGoldenMatchesAllMalformedAndEdgeRequestCases()
    {
        using var doc = GoldenFixtures.Load("operator-channel", "wire.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.True(cases.Count > 10);

        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            var frame = c.GetProperty("frame");
            var expect = c.GetProperty("expect");
            var parseExpect = expect.GetProperty("parse").GetString()!;

            var got = OperatorChannelProtocol.ParseRequest(frame);
            switch (parseExpect)
            {
                case "request":
                    Assert.True(got.Kind == OperatorRequestParseKind.Request, $"wire '{name}': expected Request, got {got.Kind}:{got.RefuseCode}");
                    var r = got.Request!;
                    Assert.Equal(expect.GetProperty("kind").GetString(), OperatorChannelProtocol.ToWireString(r.Kind));
                    if (expect.TryGetProperty("grantAllowed", out var gaEl))
                    {
                        Assert.Equal(gaEl.GetBoolean(), r.GrantAllowed);
                    }
                    if (expect.TryGetProperty("secret", out var secEl))
                    {
                        Assert.Equal(secEl.GetBoolean(), r.Secret);
                    }
                    if (expect.TryGetProperty("app", out var appEl))
                    {
                        Assert.Equal(appEl.GetString(), r.App);
                    }
                    if (expect.TryGetProperty("rememberable", out var remEl))
                    {
                        Assert.Equal(remEl.GetBoolean(), r.Rememberable);
                    }
                    break;
                case "refuse":
                    Assert.True(got.Kind == OperatorRequestParseKind.Refuse, $"wire '{name}': expected Refuse, got {got.Kind}");
                    Assert.Equal(frame.GetProperty("id").GetString(), got.RefuseId);
                    Assert.Equal(expect.GetProperty("decision").GetString(), OperatorChannelProtocol.ToWireString(got.RefuseDecision!.Value));
                    Assert.Equal(expect.GetProperty("code").GetString(), got.RefuseCode);
                    break;
                default:
                    Assert.True(got.Kind == OperatorRequestParseKind.Ignore, $"wire '{name}': expected Ignore, got {got.Kind}");
                    break;
            }
        }
    }

    [Fact]
    public void AnswersGoldenMatchesAllValidationCases()
    {
        using var doc = GoldenFixtures.Load("operator-channel", "answers.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.True(cases.Count > 30);

        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            var rulesEl = c.GetProperty("rules");
            var answers = rulesEl.GetProperty("answers")
                .EnumerateArray()
                .Select(e =>
                {
                    Assert.True(OperatorChannelProtocol.TryParseDecision(e.GetString(), out var d));
                    return d;
                })
                .ToList();

            OperatorPromptKind? humanKind = null;
            if (rulesEl.TryGetProperty("humanKind", out var hkEl) && hkEl.ValueKind == JsonValueKind.String)
            {
                Assert.True(OperatorChannelProtocol.TryParsePromptKind(hkEl.GetString(), out var hk));
                humanKind = hk;
            }

            var choiceCount = rulesEl.TryGetProperty("choiceCount", out var ccEl) ? ccEl.GetInt32() : 0;
            var grantable = rulesEl.TryGetProperty("grantable", out var grEl) && grEl.ValueKind == JsonValueKind.String;
            var rememberable = rulesEl.TryGetProperty("rememberable", out var remEl) && remEl.GetBoolean();

            var rules = new OperatorAnswerRules(answers, humanKind, choiceCount, grantable, rememberable);

            using var frameDoc = ExpandToDocument(c.GetProperty("frame"));
            using var expectDoc = ExpandToDocument(c.GetProperty("expect"));
            var expect = expectDoc.RootElement;

            var got = OperatorChannelProtocol.CheckAnswer(rules, frameDoc.RootElement);
            var expectOk = expect.GetProperty("ok").GetBoolean();
            if (expectOk)
            {
                Assert.True(got.Ok, $"answers '{name}': expected ok, got invalid({got.InvalidCode})");
                Assert.Equal(expect.GetProperty("decision").GetString(), OperatorChannelProtocol.ToWireString(got.Decision!.Value));
                Assert.Equal(expect.TryGetProperty("value", out _), got.HasValue);

                if (expect.TryGetProperty("grant", out var expGrantEl))
                {
                    Assert.NotNull(got.Grant);
                    Assert.Equal(expGrantEl.GetProperty("scope").GetString(), got.Grant!.Scope);
                    Assert.Equal(expGrantEl.GetProperty("ttlSeconds").GetInt32(), got.Grant.TtlSeconds);
                }
                else
                {
                    Assert.Null(got.Grant);
                }

                if (expect.TryGetProperty("remember", out var expRemEl))
                {
                    Assert.NotNull(got.Remember);
                    Assert.Equal(expRemEl.GetString(), OperatorChannelProtocol.ToWireString(got.Remember!.Value));
                }
                else
                {
                    Assert.Null(got.Remember);
                }
            }
            else
            {
                Assert.False(got.Ok, $"answers '{name}': expected invalid");
                Assert.Equal(expect.GetProperty("code").GetString(), got.InvalidCode);
            }
        }
    }

    [Fact]
    public void PromptsGoldenMatchesEveryRequestAndOutcome()
    {
        using var reqDoc = GoldenFixtures.Load("operator-channel", "requests.json");
        using var promptDoc = GoldenFixtures.Load("operator-channel", "prompts.json");

        var requestCases = reqDoc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        var promptCases = promptDoc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.Equal(requestCases.Count, promptCases.Count);

        var seenKinds = new HashSet<OperatorPromptKind>();
        var seenScopes = new HashSet<string>(StringComparer.Ordinal);

        foreach (var c in promptCases)
        {
            var reqName = c.GetProperty("request").GetString()!;
            var rc = requestCases.First(x => x.GetProperty("name").GetString() == reqName);
            var parsed = OperatorChannelProtocol.ParseRequest(rc.GetProperty("frame"));
            Assert.Equal(OperatorRequestParseKind.Request, parsed.Kind);
            var req = parsed.Request!;

            seenKinds.Add(req.Kind);
            if (req.Kind == OperatorPromptKind.Approval)
            {
                seenScopes.Add(req.Scope);
            }

            var signedFixture = c.TryGetProperty("signedFixture", out var sfEl) && sfEl.GetBoolean();
            var facts = signedFixture
                ? new DesktopAppFacts(DisplayName: "Notes", Signer: DesktopAppSigner.Apple)
                : DesktopAppFacts.Empty;

            // Golden fixture requests use macOS bundle IDs; run against Macos platform for exact parity.
            var content = OperatorPromptModel.BuildPromptContent(
                req,
                facts: facts,
                platform: DoctorFindingPlatform.Macos,
                alwaysAllowOfferEnabled: signedFixture);

            var expectedButtons = c.GetProperty("buttons").EnumerateArray().Select(b => b.GetString()!).ToList();
            Assert.Equal(expectedButtons, content.Buttons);
            Assert.Equal(content.Buttons.Count, content.Actions.Count);
            Assert.Equal(c.GetProperty("accessory").GetString(), content.Accessory.WireName);
            Assert.Equal(c.GetProperty("ownerAuthentication").GetBoolean(), content.NeedsOwnerAuthentication);
            Assert.Equal(OperatorPromptModel.NeedsOwnerAuthentication(req), content.NeedsOwnerAuthentication);
            Assert.True(OperatorPromptModel.IsPromptShowable(req));
            Assert.Equal(0, content.DefaultButtonIndex);
            Assert.False(content.AlwaysAllowCheckedByDefault);
            Assert.False(content.AlwaysAllowInitialFocus);

            if (c.TryGetProperty("authenticationReason", out var reasonEl))
            {
                Assert.Equal(reasonEl.GetString(), content.AuthenticationReason);
            }
            if (c.TryGetProperty("informativeIncludes", out var incEl))
            {
                foreach (var needle in incEl.EnumerateArray().Select(x => x.GetString()!))
                {
                    Assert.Contains(needle, content.Informative, StringComparison.Ordinal);
                }
            }
            if (c.TryGetProperty("informativeExcludes", out var excEl))
            {
                foreach (var needle in excEl.EnumerateArray().Select(x => x.GetString()!))
                {
                    Assert.DoesNotContain(needle, content.Informative, StringComparison.Ordinal);
                }
            }

            foreach (var o in c.GetProperty("outcomes").EnumerateArray())
            {
                var outcomeName = $"{reqName}: {o.GetProperty("name").GetString()}";
                var pressEl = o.GetProperty("press");
                var press = pressEl.ValueKind switch
                {
                    JsonValueKind.Number => PromptPress.Button(pressEl.GetInt32()),
                    JsonValueKind.String when pressEl.GetString() == "escape" => PromptPress.Escape,
                    _ => PromptPress.Abandoned,
                };

                int? selected = o.TryGetProperty("selected", out var selEl) && selEl.ValueKind == JsonValueKind.Number
                    ? selEl.GetInt32()
                    : null;

                string? typedText = null;
                if (o.TryGetProperty("text", out var txtEl))
                {
                    using var expTextDoc = ExpandToDocument(txtEl);
                    typedText = expTextDoc.RootElement.GetString();
                }

                var rememberAlways = o.TryGetProperty("rememberAlways", out var raEl) && raEl.GetBoolean();
                var ret = new PromptReturn(press, selected, typedText, rememberAlways);

                OwnerAuthenticationResult? auth = null;
                if (o.TryGetProperty("authentication", out var authEl))
                {
                    auth = authEl.GetString() switch
                    {
                        "authenticated" => OwnerAuthenticationResult.Authenticated,
                        "cancelled" => OwnerAuthenticationResult.Cancelled,
                        "failed" => OwnerAuthenticationResult.Failed,
                        "unavailable" => OwnerAuthenticationResult.Unavailable,
                        _ => null,
                    };
                }

                DesktopAlwaysAllowPersistResult? persist = null;
                if (o.TryGetProperty("persist", out var persEl))
                {
                    persist = persEl.GetString() switch
                    {
                        "saved" => DesktopAlwaysAllowPersistResult.Saved,
                        "failed" => DesktopAlwaysAllowPersistResult.Failed,
                        _ => null,
                    };
                }

                var flow = new OperatorPromptFlow(
                    platform: DoctorFindingPlatform.Macos,
                    alwaysAllowOfferEnabled: signedFixture,
                    contentBuilder: (r, _) => OperatorPromptModel.BuildPromptContent(
                        r, facts, DoctorFindingPlatform.Macos, alwaysAllowOfferEnabled: signedFixture));

                var allEffects = new List<PromptUIEffect>();
                allEffects.AddRange(flow.Present(req));
                var afterReturn = flow.AlertReturned(req.Id, ret);
                allEffects.AddRange(afterReturn);

                if (afterReturn.Count > 0 && afterReturn[0].Kind == PromptUIEffectKind.Authenticate && auth.HasValue)
                {
                    var afterAuth = flow.AuthenticationFinished(req.Id, auth.Value);
                    allEffects.AddRange(afterAuth);
                    if (afterAuth.Count > 0 && afterAuth[0].Kind == PromptUIEffectKind.PersistAlwaysAllow && persist.HasValue)
                    {
                        allEffects.AddRange(flow.PersistenceFinished(req.Id, persist.Value));
                    }
                }

                var answerEffect = allEffects.FirstOrDefault(e => e.Kind == PromptUIEffectKind.Answer);
                Assert.True(answerEffect?.Answer is not null, $"prompts golden '{outcomeName}': missing answer");
                var answer = answerEffect!.Answer!;

                using var expectedAnswerDoc = ExpandToDocument(o.GetProperty("answer"));
                var expectedJson = CanonicalizeElementWithVersion(expectedAnswerDoc.RootElement, req.Id);
                var sentFields = OperatorChannelProtocol.BuildAnswerFields(req.Id, answer);
                var sentJson = CanonicalizeJson(sentFields);
                Assert.True(sentJson == expectedJson, $"prompts golden '{outcomeName}': expected {expectedJson}, got {sentJson}");
                Assert.Null(answer.Grant);
                Assert.False(sentFields.ContainsKey("grant"));

                if (req.Secret && !string.IsNullOrEmpty(typedText))
                {
                    var notices = allEffects
                        .Where(e => e.Kind == PromptUIEffectKind.Notice && e.Notice is not null)
                        .Select(e => e.Notice!);
                    foreach (var visible in notices.Concat([content.Title, content.Informative]).Concat(content.Buttons))
                    {
                        Assert.DoesNotContain(typedText, visible, StringComparison.Ordinal);
                    }
                }

                var outgoing = OperatorChannelProtocol.BuildOutgoingAnswer(req, answer);
                Assert.Equal(answer.Decision, outgoing.Decision);
                Assert.False(outgoing.Fields.ContainsKey("grant"));

                if (auth.HasValue)
                {
                    Assert.Contains(allEffects, e => e.Kind == PromptUIEffectKind.Authenticate);
                }
                if (persist.HasValue)
                {
                    Assert.Contains(allEffects, e => e.Kind == PromptUIEffectKind.PersistAlwaysAllow);
                }
            }
        }

        Assert.True(seenKinds.SetEquals(Enum.GetValues<OperatorPromptKind>()));
        Assert.True(seenScopes.SetEquals(OperatorPromptModel.KnownApprovalScopes));
    }

    [Fact]
    public void DesktopListsGoldenMatchesWireAndMacosDomainChecks()
    {
        using var doc = GoldenFixtures.Load("operator-channel", "desktop-lists.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.True(cases.Count > 20);

        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            using var frameDoc = ExpandToDocument(c.GetProperty("frame"));
            var expectedWireOk = c.GetProperty("wireOk").GetBoolean();
            var macosExpect = c.GetProperty("macos");
            var expectedMacosOk = macosExpect.GetProperty("ok").GetBoolean();

            var wireCheck = OperatorChannelProtocol.CheckDesktopListsWire(frameDoc.RootElement);
            Assert.True(wireCheck.Ok == expectedWireOk, $"desktop-lists wire '{name}': expected {expectedWireOk}, got {wireCheck.Ok} ({wireCheck.InvalidCode})");

            var macosCheck = OperatorChannelProtocol.CheckDesktopLists(frameDoc.RootElement, DoctorFindingPlatform.Macos);
            if (expectedMacosOk)
            {
                Assert.True(macosCheck.Ok, $"desktop-lists macos '{name}': expected ok, got {macosCheck.InvalidCode}");
                Assert.NotNull(OperatorChannelProtocol.BuildDesktopListsFields(macosCheck.Lists!, DoctorFindingPlatform.Macos));
            }
            else
            {
                Assert.False(macosCheck.Ok, $"desktop-lists macos '{name}': expected invalid");
                Assert.Equal(macosExpect.GetProperty("code").GetString(), macosCheck.InvalidCode);
            }
        }
    }

    [Fact]
    public void DesktopOpenNoticeGoldenMatchesWireAndMacosDomainChecks()
    {
        using var doc = GoldenFixtures.Load("operator-channel", "desktop-open-notice.json");
        var cases = doc.RootElement.GetProperty("cases").EnumerateArray().ToList();
        Assert.True(cases.Count > 10);

        foreach (var c in cases)
        {
            var name = c.GetProperty("name").GetString()!;
            using var frameDoc = ExpandToDocument(c.GetProperty("frame"));
            var expectedWireOk = c.GetProperty("wireOk").GetBoolean();
            var expectedMacosOk = c.GetProperty("macosOk").GetBoolean();

            var wireCheck = OperatorChannelProtocol.CheckDesktopOpenNoticeWire(frameDoc.RootElement);
            Assert.True(wireCheck.Ok == expectedWireOk, $"desktop-open-notice wire '{name}': expected {expectedWireOk}, got {wireCheck.Ok}");

            var parsed = OperatorChannelProtocol.ParseDesktopOpenNotice(frameDoc.RootElement, DoctorFindingPlatform.Macos);
            Assert.True((parsed is not null) == expectedMacosOk, $"desktop-open-notice macos '{name}': expected {expectedMacosOk}");
            if (parsed is not null)
            {
                Assert.Equal(frameDoc.RootElement.GetProperty("app").GetString(), parsed.App);
                Assert.Equal(frameDoc.RootElement.GetProperty("via").GetString(), OperatorChannelProtocol.ToWireString(parsed.Via));
            }
        }
    }

    [Fact]
    public void WindowsDesktopListsAndOpenNoticeEnforceWindowsIdentitiesAndRuntimeSelfApp()
    {
        var runtimeSelf = new WindowsRuntimeSelfIdentity(
            PackageFamilyName: "Kalebtec.Browxai_8wekyb3d8bbwe",
            PackageRootPath: @"C:\Program Files\WindowsApps\Kalebtec.Browxai_1.0.0.0_x64__8wekyb3d8bbwe");

        using var validDoc = JsonDocument.Parse("""
            {
              "v": 1,
              "type": "desktop-lists",
              "alwaysAllow": ["path:C:\\Program Files\\Notepad++\\notepad++.exe", "aumid:Microsoft.WindowsNotepad_8wekyb3d8bbwe!App"],
              "permaban": ["path:C:\\Tools\\bank.exe"]
            }
            """);
        var ok = OperatorChannelProtocol.CheckDesktopLists(validDoc.RootElement, DoctorFindingPlatform.Windows, runtimeSelf);
        Assert.True(ok.Ok, $"Expected valid Windows desktop-lists, got {ok.InvalidCode}");
        Assert.NotNull(OperatorChannelProtocol.BuildDesktopListsFields(ok.Lists!, DoctorFindingPlatform.Windows, runtimeSelf));

        // Rejects built-in Windows permaban (consent.exe, CredentialUIBroker.exe, LogonUI.exe).
        using var uacDoc = JsonDocument.Parse("""
            {"v":1,"type":"desktop-lists","alwaysAllow":["path:C:\\Windows\\System32\\consent.exe"],"permaban":[]}
            """);
        var uacRes = OperatorChannelProtocol.CheckDesktopLists(uacDoc.RootElement, DoctorFindingPlatform.Windows, runtimeSelf);
        Assert.False(uacRes.Ok);
        Assert.Equal("built-in-ban", uacRes.InvalidCode);

        // Rejects runtime self-app by Package Family Name and by package root path.
        using var selfPfnDoc = JsonDocument.Parse("""
            {"v":1,"type":"desktop-lists","alwaysAllow":["aumid:Kalebtec.Browxai_8wekyb3d8bbwe!App"],"permaban":[]}
            """);
        var selfPfnRes = OperatorChannelProtocol.CheckDesktopLists(selfPfnDoc.RootElement, DoctorFindingPlatform.Windows, runtimeSelf);
        Assert.False(selfPfnRes.Ok);
        Assert.Equal("self-app", selfPfnRes.InvalidCode);

        using var selfRootDoc = JsonDocument.Parse("""
            {"v":1,"type":"desktop-lists","alwaysAllow":["path:C:\\Program Files\\WindowsApps\\Kalebtec.Browxai_1.0.0.0_x64__8wekyb3d8bbwe\\Resources\\node\\node.exe"],"permaban":[]}
            """);
        var selfRootRes = OperatorChannelProtocol.CheckDesktopLists(selfRootDoc.RootElement, DoctorFindingPlatform.Windows, runtimeSelf);
        Assert.False(selfRootRes.Ok);
        Assert.Equal("self-app", selfRootRes.InvalidCode);

        // Rejects NTFS ADS, 8.3 short names, forward slashes, traversal, UNC paths, and case-insensitive duplicates.
        string[] badPaths =
        [
            @"path:C:\Tools\app.exe::$DATA",
            @"path:C:\PROGRA~1\App\app.exe",
            @"path:C:/Tools/app.exe",
            @"path:C:\Tools\..\app.exe",
            @"path:\\server\share\app.exe",
            @"path:C:\Tools\app.exe.",
            @"aumid:NoBangHere",
        ];
        foreach (var bad in badPaths)
        {
            var json = $"{{\"v\":1,\"type\":\"desktop-lists\",\"alwaysAllow\":[{StrictJson.EncodeStringLiteral(bad)}],\"permaban\":[]}}";
            using var badDoc = JsonDocument.Parse(json);
            var badRes = OperatorChannelProtocol.CheckDesktopLists(badDoc.RootElement, DoctorFindingPlatform.Windows, runtimeSelf);
            Assert.False(badRes.Ok, $"Expected invalid Windows identity for '{bad}'");
            Assert.Equal("invalid-desktop-lists", badRes.InvalidCode);
        }

        // Windows desktop-open-notice accepts valid Windows path/aumid and rejects self/built-in ban.
        using var okNoticeDoc = JsonDocument.Parse("""
            {"v":1,"type":"desktop-open-notice","app":"aumid:Microsoft.WindowsNotepad_8wekyb3d8bbwe!App","via":"always-allow"}
            """);
        var okNotice = OperatorChannelProtocol.ParseDesktopOpenNotice(okNoticeDoc.RootElement, DoctorFindingPlatform.Windows, runtimeSelf);
        Assert.NotNull(okNotice);
        Assert.Equal(OperatorDesktopOpenVia.AlwaysAllow, okNotice!.Via);

        using var badNoticeDoc = JsonDocument.Parse("""
            {"v":1,"type":"desktop-open-notice","app":"aumid:Kalebtec.Browxai_8wekyb3d8bbwe!App","via":"always-allow-high-reach"}
            """);
        Assert.Null(OperatorChannelProtocol.ParseDesktopOpenNotice(badNoticeDoc.RootElement, DoctorFindingPlatform.Windows, runtimeSelf));
    }

    [Fact]
    public void FramingBufferDecodeEncodeAndOutgoingAnswerEnforceBounds()
    {
        var buf = new OperatorLineBuffer();
        var r1 = buf.Append("{\"a\":1}\n{\"b\""u8);
        Assert.Equal(OperatorLineBufferOutcomeKind.Lines, r1.Kind);
        Assert.Single(r1.Lines);
        Assert.Equal("{\"a\":1}", Encoding.UTF8.GetString(r1.Lines[0]));

        var r2 = buf.Append(":2}\n"u8);
        Assert.Equal(OperatorLineBufferOutcomeKind.Lines, r2.Kind);
        Assert.Single(r2.Lines);
        Assert.Equal("{\"b\":2}", Encoding.UTF8.GetString(r2.Lines[0]));

        var empty = buf.Append(ReadOnlySpan<byte>.Empty);
        Assert.Equal(OperatorLineBufferOutcomeKind.Lines, empty.Kind);
        Assert.Empty(empty.Lines);

        // Exact limit passes; limit + 1 overflows.
        var atLimit = new OperatorLineBuffer();
        var maxChunk = Enumerable.Repeat((byte)'a', OperatorChannelProtocol.MaxFrameBytes).ToArray();
        var waitOutcome = atLimit.Append(maxChunk);
        Assert.Equal(OperatorLineBufferOutcomeKind.Lines, waitOutcome.Kind);
        Assert.Empty(waitOutcome.Lines);
        var flushOutcome = atLimit.Append([(byte)'\n']);
        Assert.Equal(OperatorLineBufferOutcomeKind.Lines, flushOutcome.Kind);
        Assert.Single(flushOutcome.Lines);
        Assert.Equal(OperatorChannelProtocol.MaxFrameBytes, flushOutcome.Lines[0].Length);

        var overBuf = new OperatorLineBuffer();
        var overChunk = Enumerable.Repeat((byte)'a', OperatorChannelProtocol.MaxFrameBytes + 1).ToArray();
        Assert.Equal(OperatorLineBufferOutcomeKind.Overflow, overBuf.Append(overChunk).Kind);

        var overLineBuf = new OperatorLineBuffer();
        var overLine = overChunk.Concat([(byte)'\n']).ToArray();
        Assert.Equal(OperatorLineBufferOutcomeKind.Overflow, overLineBuf.Append(overLine).Kind);

        // Frame decoding.
        Assert.Equal(OperatorFrameDecode.FromFrame("hello"), OperatorChannelProtocol.DecodeFrame("{\"v\":1,\"type\":\"hello\"}"u8));
        Assert.Equal(OperatorFrameDecode.FromFrame("x"), OperatorChannelProtocol.DecodeFrame("{\"v\":1.0,\"type\":\"x\"}"u8));
        Assert.Equal(OperatorFrameDecode.WrongVersion, OperatorChannelProtocol.DecodeFrame("{\"v\":2,\"type\":\"hello\"}"u8));
        Assert.Equal(OperatorFrameDecode.WrongVersion, OperatorChannelProtocol.DecodeFrame("{\"v\":true,\"type\":\"hello\"}"u8));
        Assert.Equal(OperatorFrameDecode.WrongVersion, OperatorChannelProtocol.DecodeFrame("{\"v\":\"1\",\"type\":\"hello\"}"u8));
        Assert.Equal(OperatorFrameDecode.WrongVersion, OperatorChannelProtocol.DecodeFrame("{\"type\":\"hello\"}"u8));
        Assert.Equal(OperatorFrameDecode.Malformed, OperatorChannelProtocol.DecodeFrame("{\"v\":1}"u8));
        Assert.Equal(OperatorFrameDecode.Malformed, OperatorChannelProtocol.DecodeFrame("[1]"u8));
        Assert.Equal(OperatorFrameDecode.Malformed, OperatorChannelProtocol.DecodeFrame("not json"u8));

        // Frame encoding.
        var encoded = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "welcome",
            ["nonce"] = "ab",
            ["proof"] = "cd",
        });
        Assert.NotNull(encoded);
        Assert.Equal((byte)'\n', encoded![^1]);
        Assert.Equal(1, encoded.Count(b => b == (byte)'\n'));
        Assert.Equal(OperatorFrameDecode.FromFrame("welcome"), OperatorChannelProtocol.DecodeFrame(encoded.AsSpan(0, encoded.Length - 1)));

        Assert.Null(OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?>
        {
            ["type"] = "x",
            ["s"] = new string('a', OperatorChannelProtocol.MaxFrameBytes),
        }));

        var slashEncoded = OperatorChannelProtocol.EncodeFrame(new Dictionary<string, object?> { ["type"] = "a/b" });
        Assert.NotNull(slashEncoded);
        Assert.Contains("a/b", Encoding.UTF8.GetString(slashEncoded!), StringComparison.Ordinal);

        // Outgoing answer strips disallowed grants and fails closed on invalid shapes.
        var deskReq = new OperatorRequest(
            Id: "req_1",
            Session: "default",
            Kind: OperatorPromptKind.Approval,
            Scope: "native_desktop_app",
            Tool: "open_session",
            Summary: "open",
            Prompt: "",
            Choices: [],
            Answers: [OperatorDecision.Approve, OperatorDecision.Deny],
            GrantScopes: ["session", "workspace"],
            Truncated: false,
            OmittedChoices: 0,
            DaemonTimeoutMs: 90_000,
            Rememberable: true);

        var deskOut = OperatorChannelProtocol.BuildOutgoingAnswer(
            deskReq,
            new OperatorUIAnswer(OperatorDecision.Approve, Grant: new OperatorGrant("session", 900)));
        Assert.Equal(OperatorDecision.Approve, deskOut.Decision);
        Assert.False(deskOut.Fields.ContainsKey("grant"));

        var remOnDeny = OperatorChannelProtocol.BuildOutgoingAnswer(
            deskReq,
            new OperatorUIAnswer(OperatorDecision.Deny, Remember: OperatorRemember.Saved));
        Assert.Equal(OperatorDecision.Deny, remOnDeny.Decision);
        Assert.False(remOnDeny.Fields.ContainsKey("remember"));
    }
}
