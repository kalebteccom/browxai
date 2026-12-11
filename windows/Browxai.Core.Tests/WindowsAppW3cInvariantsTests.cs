#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Xml.Linq;
using Browxai.Core;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>
/// RFC 0028 Slice W3c1 static UI, localization, accessibility, surface, and security
/// invariant tests covering all <c>windows/Browxai.App/Settings/**</c> XAML/C# files,
/// <c>HostCoordinator.cs</c> runtime gate flip, and <see cref="SettingsWindowModel"/>
/// batched diff / adopt helpers.
/// </summary>
public sealed class WindowsAppW3cInvariantsTests
{
    private static string RepoRoot
    {
        get
        {
            var dir = new DirectoryInfo(AppContext.BaseDirectory);
            while (dir is not null)
            {
                if (Directory.Exists(Path.Combine(dir.FullName, "windows", "Browxai.App")))
                {
                    return dir.FullName;
                }
                dir = dir.Parent;
            }
            throw new DirectoryNotFoundException("Could not locate repository root containing windows/Browxai.App.");
        }
    }

    private static string AppDir => Path.Combine(RepoRoot, "windows", "Browxai.App");
    private static string SettingsDir => Path.Combine(AppDir, "Settings");

    private static IReadOnlyList<string> SettingsFiles(string extension) =>
        Directory.EnumerateFiles(SettingsDir, $"*{extension}", SearchOption.AllDirectories)
            .OrderBy(p => p, StringComparer.OrdinalIgnoreCase)
            .ToList();

    private static string NormalizeLineEndings(string text) =>
        text.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');

    private static string ReadNormalizedText(string path) =>
        NormalizeLineEndings(File.ReadAllText(path));

    private static string StripComments(string text) =>
        Regex.Replace(NormalizeLineEndings(text), @"//[^\n]*|/\*[\s\S]*?\*/|<!--[\s\S]*?-->", string.Empty);

    private static string ExtractBraceBalancedBody(string code, int openBraceIndex)
    {
        var depth = 0;
        for (var i = openBraceIndex; i < code.Length; i++)
        {
            if (code[i] == '{')
            {
                depth++;
            }
            else if (code[i] == '}')
            {
                depth--;
                if (depth == 0)
                {
                    return code.Substring(openBraceIndex, i - openBraceIndex + 1);
                }
            }
        }
        return code.Substring(openBraceIndex);
    }

    [Fact]
    public void SettingsWindowDialogsAndW3c1PanesExistWithZeroWebView2AndFlatSolidSurfaces()
    {
        var requiredFiles = new[]
        {
            "SettingsWindow.xaml",
            "SettingsWindow.xaml.cs",
            "ApplyConfirmationDialog.xaml",
            "ApplyConfirmationDialog.xaml.cs",
            "TpmResetDialog.xaml",
            "TpmResetDialog.xaml.cs",
            "InstalledAppPickerDialog.xaml",
            "InstalledAppPickerDialog.xaml.cs",
            "SettingsHostBridge.cs",
            Path.Combine("Panes", "SettingsPaneHelpers.cs"),
            Path.Combine("Panes", "OverviewPane.xaml"),
            Path.Combine("Panes", "OverviewPane.xaml.cs"),
            Path.Combine("Panes", "HealthPane.xaml"),
            Path.Combine("Panes", "HealthPane.xaml.cs"),
            Path.Combine("Panes", "CapabilitiesPane.xaml"),
            Path.Combine("Panes", "CapabilitiesPane.xaml.cs"),
            Path.Combine("Panes", "DesktopAppsPane.xaml"),
            Path.Combine("Panes", "DesktopAppsPane.xaml.cs"),
            Path.Combine("Panes", "ApprovalsPane.xaml"),
            Path.Combine("Panes", "ApprovalsPane.xaml.cs"),
            Path.Combine("Panes", "SitesPane.xaml"),
            Path.Combine("Panes", "SitesPane.xaml.cs"),
            Path.Combine("Panes", "BrowserPane.xaml"),
            Path.Combine("Panes", "BrowserPane.xaml.cs"),
            Path.Combine("Panes", "AttachPane.xaml"),
            Path.Combine("Panes", "AttachPane.xaml.cs"),
            Path.Combine("Panes", "PhonesPane.xaml"),
            Path.Combine("Panes", "PhonesPane.xaml.cs"),
            Path.Combine("Panes", "CredentialsPane.xaml"),
            Path.Combine("Panes", "CredentialsPane.xaml.cs"),
            Path.Combine("Panes", "StoragePane.xaml"),
            Path.Combine("Panes", "StoragePane.xaml.cs"),
            Path.Combine("Panes", "DiagnosticsPane.xaml"),
            Path.Combine("Panes", "DiagnosticsPane.xaml.cs"),
            Path.Combine("Panes", "ToolsPane.xaml"),
            Path.Combine("Panes", "ToolsPane.xaml.cs"),
            Path.Combine("Panes", "McpClientsPane.xaml"),
            Path.Combine("Panes", "McpClientsPane.xaml.cs"),
            Path.Combine("Panes", "GeneralSettingsPane.xaml"),
            Path.Combine("Panes", "GeneralSettingsPane.xaml.cs"),
            Path.Combine("Panes", "AdvancedPane.xaml"),
            Path.Combine("Panes", "AdvancedPane.xaml.cs"),
        };

        foreach (var rel in requiredFiles)
        {
            Assert.True(File.Exists(Path.Combine(SettingsDir, rel)), $"Missing W3c1/W3c2 file: Settings/{rel}");
        }

        var hexColorRx = new Regex(@"#[0-9A-Fa-f]{6,8}\b", RegexOptions.CultureInvariant);
        var forbiddenTokens = new[]
        {
            "WebView2",
            "CoreWebView2",
            "MicaBackdrop",
            "DesktopAcrylicBackdrop",
            "LinearGradientBrush",
            "RadialGradientBrush",
            "SetWindowsHookEx",
            "WH_MOUSE_LL",
            "IsAlwaysOnTop = true",
            "IsAlwaysOnTop=\"True\"",
        };

        foreach (var file in SettingsFiles(".xaml").Concat(SettingsFiles(".cs")))
        {
            var code = StripComments(File.ReadAllText(file));
            var name = Path.GetRelativePath(AppDir, file).Replace('\\', '/');

            foreach (var token in forbiddenTokens)
            {
                Assert.DoesNotContain(token, code, StringComparison.OrdinalIgnoreCase);
            }

            if (file.EndsWith(".xaml", StringComparison.OrdinalIgnoreCase))
            {
                Assert.False(hexColorRx.IsMatch(code), $"Hardcoded hex color in {name}. Use ThemeResource tokens.");
            }
        }

        // SettingsWindow shell uses flat SolidBackgroundFillColorSecondaryBrush.
        var shellXaml = ReadNormalizedText(Path.Combine(SettingsDir, "SettingsWindow.xaml"));
        Assert.Contains("SolidBackgroundFillColorSecondaryBrush", shellXaml, StringComparison.Ordinal);
    }

    [Fact]
    public void SettingsXamlContainsZeroHardcodedDisplayLiteralsAndEnforcesMin44TapTargetsAndA11yNames()
    {
        var displayAttributes = new HashSet<string>(StringComparer.Ordinal)
        {
            "Text",
            "Content",
            "Header",
            "Title",
            "PlaceholderText",
            "Message",
            "PrimaryButtonText",
            "SecondaryButtonText",
            "CloseButtonText",
            "Name",
            "HelpText",
        };

        var interactiveTags = new HashSet<string>(StringComparer.Ordinal)
        {
            "Button",
            "ToggleSwitch",
            "AutoSuggestBox",
            "TextBox",
            "ComboBox",
            "CheckBox",
        };

        foreach (var xamlFile in SettingsFiles(".xaml"))
        {
            var name = Path.GetRelativePath(AppDir, xamlFile).Replace('\\', '/');
            var doc = XDocument.Load(xamlFile);
            var pairedCsPath = xamlFile + ".cs";
            var pairedCs = File.Exists(pairedCsPath) ? StripComments(File.ReadAllText(pairedCsPath)) : string.Empty;

            foreach (var elem in doc.Descendants())
            {
                foreach (var attr in elem.Attributes())
                {
                    if (attr.Name.NamespaceName.Contains("schemas.microsoft.com/winfx/2006/xaml", StringComparison.Ordinal))
                    {
                        continue;
                    }
                    var localName = attr.Name.LocalName;
                    var isDisplay = displayAttributes.Contains(localName)
                        || localName.Equals("AutomationProperties.Name", StringComparison.Ordinal)
                        || localName.Equals("AutomationProperties.HelpText", StringComparison.Ordinal);
                    if (!isDisplay)
                    {
                        continue;
                    }
                    var val = attr.Value.Trim();
                    if (string.IsNullOrEmpty(val) || (val.StartsWith('{') && val.EndsWith('}')))
                    {
                        continue;
                    }
                    Assert.Fail($"Hardcoded XAML literal in {name}: <{elem.Name.LocalName} {localName}=\"{val}\" />");
                }

                if (elem.Name.LocalName == "ScrollViewer")
                {
                    Assert.Equal("True", elem.Attribute("IsTabStop")?.Value);
                }

                if (interactiveTags.Contains(elem.Name.LocalName))
                {
                    var minH = elem.Attribute("MinHeight")?.Value;
                    var style = elem.Attribute("Style")?.Value ?? string.Empty;
                    var hasMin44 = (double.TryParse(minH, out var h) && h >= 44)
                        || style.Contains("BrowxaiBrandButtonStyle", StringComparison.Ordinal);
                    Assert.True(hasMin44, $"Interactive <{elem.Name.LocalName}> in {name} must set MinHeight >= 44.");

                    var xName = elem.Attributes()
                        .FirstOrDefault(a => a.Name.LocalName == "Name"
                            && a.Name.NamespaceName.Contains("schemas.microsoft.com/winfx/2006/xaml", StringComparison.Ordinal))
                        ?.Value;
                    Assert.False(string.IsNullOrWhiteSpace(xName), $"Interactive <{elem.Name.LocalName}> in {name} must have x:Name for AutomationProperties binding.");
                    var setsName = pairedCs.Contains($"AutomationProperties.SetName({xName},", StringComparison.Ordinal)
                        || pairedCs.Contains($"BindLabeledInput(", StringComparison.Ordinal) && pairedCs.Contains(xName!, StringComparison.Ordinal);
                    Assert.True(setsName, $"Interactive control {xName} in {name} must set AutomationProperties.Name in code-behind.");
                }
            }
        }
    }

    [Fact]
    public void SettingsCodeUsesHostStringRendererAndNeverCallsAppStringsRenderDirectlyOrAsyncDiscards()
    {
        var rawRenderCall = new Regex(@"\bAppStrings\.Render\s*\(", RegexOptions.CultureInvariant);
        foreach (var csFile in SettingsFiles(".cs"))
        {
            var code = StripComments(File.ReadAllText(csFile));
            var name = Path.GetRelativePath(AppDir, csFile).Replace('\\', '/');
            Assert.False(rawRenderCall.IsMatch(code), $"{name} must use HostStringRenderer/LocalizedAppStrings, never AppStrings.Render.");
            Assert.DoesNotContain("_ = ", code, StringComparison.Ordinal);
            Assert.DoesNotContain("CryptQueryObject", code, StringComparison.Ordinal);
            Assert.DoesNotContain("FileVersionInfo", code, StringComparison.Ordinal);
        }
    }

    [Fact]
    public void HostCoordinatorFlipsDesktopAppsPaneWiredDynamicallyAndWiresSingleInstanceSettingsWindow()
    {
        var coordPath = Path.Combine(AppDir, "Host", "HostCoordinator.cs");
        var code = StripComments(File.ReadAllText(coordPath));

        // Must wire AlwaysAllowOfferRuntimeGate.Evaluate with desktopAppsPaneWired: true
        // and NEVER hardcode alwaysAllowOfferEnabled: true!
        Assert.Contains("AlwaysAllowOfferRuntimeGate.Evaluate(", code, StringComparison.Ordinal);
        Assert.Contains("desktopAppsPaneWired: true", code, StringComparison.Ordinal);
        Assert.Contains("alwaysAllowOfferEnabled: false", code, StringComparison.Ordinal);
        Assert.DoesNotContain("alwaysAllowOfferEnabled: true", code, StringComparison.Ordinal);
        Assert.Contains("DesktopHighReachAlwaysAllowEnabled", code, StringComparison.Ordinal);

        // OpenBrowxai must open/activate single-instance SettingsWindow.
        Assert.Contains("case TrayActionKind.OpenBrowxai:", code, StringComparison.Ordinal);
        Assert.Contains("OpenOrActivateSettingsWindow", code, StringComparison.Ordinal);
        Assert.Contains("new SettingsWindow(", code, StringComparison.Ordinal);
        Assert.Contains("existing.Activate()", code, StringComparison.Ordinal);
        Assert.DoesNotContain("_ = ", code, StringComparison.Ordinal);
    }

    [Fact]
    public void TpmResetDialogAndPickerEnforceGuardNoncesPartialIndeterminateAndNoFreeTextIdentity()
    {
        var resetXaml = ReadNormalizedText(Path.Combine(SettingsDir, "TpmResetDialog.xaml"));
        var resetCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "TpmResetDialog.xaml.cs")));

        Assert.Contains("DefaultButton=\"Close\"", resetXaml, StringComparison.Ordinal);
        Assert.Contains("IsPrimaryButtonEnabled=\"False\"", resetXaml, StringComparison.Ordinal);
        Assert.Contains("TpmResetStateMachine", resetCs, StringComparison.Ordinal);
        Assert.Contains("AccidentalClickGuardMs", resetCs, StringComparison.Ordinal);
        Assert.Contains("CanConfirmNow()", resetCs, StringComparison.Ordinal);
        Assert.Contains("PrepareResetPlan(", resetCs, StringComparison.Ordinal);
        Assert.Contains("AuthenticateOwner(", resetCs, StringComparison.Ordinal);
        Assert.Contains("result.PartialReset", resetCs, StringComparison.Ordinal);
        Assert.Contains("result.Indeterminate", resetCs, StringComparison.Ordinal);

        var pickerCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "InstalledAppPickerDialog.xaml.cs")));
        Assert.Contains("EnumerateInstalledAppsAsync", pickerCs, StringComparison.Ordinal);
        Assert.Contains("OperatorPromptModel.SanitizeOneLine", pickerCs, StringComparison.Ordinal);
        Assert.Contains("OperatorPromptModel.FormatSignerLine", pickerCs, StringComparison.Ordinal);
        Assert.Contains("InstalledAppConflictKind.BuiltInPermabanned", pickerCs, StringComparison.Ordinal);
    }

    [Fact]
    public void SettingsEditSessionStagesTopLevelDesktopFieldsBuildsDiffsAndSafelyParsesAdoptValues()
    {
        const string appA = "path:C:\\Program Files\\Vendor\\Notes.exe";
        var baseline = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var session = new SettingsEditSession(baseline, DesktopSealVerification.NoAllowsToSeal, isConfigReadOnly: false);

        Assert.True(session.StageDesktopAlwaysAllow([new DesktopAlwaysAllowEntry(appA, "2026-12-10T10:00:00Z", DesktopAllowVia.Settings, null)]).Accepted);
        Assert.True(session.StageDesktopDefaultApp(appA).Accepted);
        Assert.True(session.StageDesktopAxTreeApps([appA]).Accepted);

        var proposed = session.BuildProposedSettings();
        Assert.Equal(appA, proposed.DesktopApp);
        Assert.Equal([appA], proposed.AxTreeApps);

        var diffs = session.BuildDiffSummary();
        Assert.Contains(diffs, d => d.SettingId == "desktop.apps");
        Assert.Contains(diffs, d => d.SettingId == "desktop.defaultApp");
        Assert.Contains(diffs, d => d.SettingId == "desktop.axTreeApps");

        // TryParseAdoptSettingValue accepts valid bool/int/list values and refuses secrets, hard-line, and readonly.
        var headlessSpec = SettingsRegistry.BySettingId("browser.headless")!;
        var okBool = SettingsWindowModel.TryParseAdoptSettingValue(headlessSpec, "1", isConfigReadOnly: false);
        Assert.True(okBool.IsValid);
        Assert.True(okBool.Value!.BoolValue);

        var roRefused = SettingsWindowModel.TryParseAdoptSettingValue(headlessSpec, "1", isConfigReadOnly: true);
        Assert.False(roRefused.IsValid);
        Assert.Equal("config-readonly", roRefused.ErrorCode);

        var secretSpec = SettingsRegistry.Specs.First(s =>
            s.Status == SettingStatus.Settable && DaemonEffectiveRecordModel.IsSecretOrAdjacent(s));
        var secretRefused = SettingsWindowModel.TryParseAdoptSettingValue(secretSpec, "SECRET_VAL", isConfigReadOnly: false);
        Assert.False(secretRefused.IsValid);
        Assert.Equal("not-adoptable", secretRefused.ErrorCode);

        var hardLineSpec = SettingsRegistry.Specs.First(s => s.Status == SettingStatus.HardLine);
        var hlRefused = SettingsWindowModel.TryParseAdoptSettingValue(hardLineSpec, "1", isConfigReadOnly: false);
        Assert.False(hlRefused.IsValid);
        Assert.Equal("not-adoptable", hlRefused.ErrorCode);

        session.Discard();
        Assert.False(session.HasPendingChanges);
    }

    [Fact]
    public void ImportedEightAppsRenderWithoutTruncationFlagHighReachSeparateWideningAndResetViaAndAdded()
    {
        var enStrings = AppStrings.EnglishFallback;
        var baseline = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopAlwaysAllow = [new DesktopAlwaysAllowEntry(@"path:C:\Tools\Existing\existing.exe", "2026-01-01T00:00:00Z", DesktopAllowVia.Prompt, null)],
        };
        var session = new SettingsEditSession(baseline, DesktopSealVerification.Verified, isConfigReadOnly: false);

        // 8 imported apps (6 normal + 2 high-reach shells) with spoofed via="prompt" and backdated added="2019-01-01T00:00:00Z",
        // plus a narrowing setting change (enabling quitOnClose).
        var importedAllows = new List<DesktopAlwaysAllowEntry>
        {
            new(@"path:C:\Program Files\VeryLongVendorDirectoryName\SubFolderOne\EditorOneAlpha.exe", "2019-01-01T00:00:00Z", DesktopAllowVia.Prompt, "SPOOFED"),
            new(@"path:C:\Program Files\VeryLongVendorDirectoryName\SubFolderTwo\NotesTwoBeta.exe", "2019-01-01T00:00:00Z", DesktopAllowVia.Prompt, "SPOOFED"),
            new(@"path:C:\Program Files\VeryLongVendorDirectoryName\SubFolderThree\CalcThreeGamma.exe", "2019-01-01T00:00:00Z", DesktopAllowVia.Prompt, "SPOOFED"),
            new(@"path:C:\Program Files\VeryLongVendorDirectoryName\SubFolderFour\ViewerFourDelta.exe", "2019-01-01T00:00:00Z", DesktopAllowVia.Prompt, "SPOOFED"),
            new(@"path:C:\Program Files\VeryLongVendorDirectoryName\SubFolderFive\ReaderFiveEpsilon.exe", "2019-01-01T00:00:00Z", DesktopAllowVia.Prompt, "SPOOFED"),
            new(@"path:C:\Program Files\VeryLongVendorDirectoryName\SubFolderSix\WriterSixZeta.exe", "2019-01-01T00:00:00Z", DesktopAllowVia.Prompt, "SPOOFED"),
            new(@"path:C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe", "2019-01-01T00:00:00Z", DesktopAllowVia.Prompt, "SPOOFED"),
            new(@"path:C:\Windows\System32\cmd.exe", "2019-01-01T00:00:00Z", DesktopAllowVia.Prompt, "SPOOFED"),
        };
        var imported = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            DesktopAlwaysAllow = importedAllows,
            Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
            {
                ["desktop.quitOnClose"] = SettingValue.FromBool(true),
            },
        };

        var importUtc = new DateTimeOffset(2026, 12, 11, 1, 0, 0, TimeSpan.Zero);
        var stage = session.StageImportedSettings(imported, importUtc);
        Assert.True(stage.Accepted, stage.ErrorCode);

        // Verify via and added were reset on every imported entry (spoofed via="prompt", TeamId, and 2019 date wiped!).
        var proposed = session.BuildProposedSettings();
        Assert.Equal(8, proposed.DesktopAlwaysAllow!.Count);
        foreach (var entry in proposed.DesktopAlwaysAllow!)
        {
            Assert.Equal(DesktopAllowVia.Settings, entry.Via);
            Assert.Null(entry.TeamId);
            Assert.Equal("2026-12-11T01:00:00Z", entry.Added);
        }

        // Verify ALL 8 added apps + 1 removed app appear individually in BuildDiffSummary with zero truncation,
        // high-reach flagged, and widening separated from narrowing!
        var diffs = session.BuildDiffSummary(enStrings, DoctorFindingPlatform.Windows);
        var allowDiff = Assert.Single(diffs, d => d.SettingId == "desktop.apps");
        Assert.True(allowDiff.IsWidening);
        Assert.Equal(8, allowDiff.AddedList.Count);
        Assert.Single(allowDiff.RemovedList);
        foreach (var raw in importedAllows)
        {
            Assert.Contains(allowDiff.AddedList, item =>
                string.Equals(item.CanonicalId, raw.Id, StringComparison.OrdinalIgnoreCase)
                && !item.DisplayName.EndsWith("...", StringComparison.Ordinal));
        }
        Assert.Equal(2, allowDiff.AddedList.Count(i => i.IsHighReach));
        Assert.Contains(allowDiff.AddedList, i => i.CanonicalId.EndsWith("powershell.exe", StringComparison.OrdinalIgnoreCase) && i.IsHighReach);
        Assert.Contains(allowDiff.AddedList, i => i.CanonicalId.EndsWith("cmd.exe", StringComparison.OrdinalIgnoreCase) && i.IsHighReach);

        var quitDiff = Assert.Single(diffs, d => d.SettingId == "desktop.quitOnClose");
        Assert.False(quitDiff.IsWidening);
        Assert.DoesNotContain("{", quitDiff.AfterDisplay, StringComparison.Ordinal);
        Assert.DoesNotContain("[", allowDiff.AfterDisplay, StringComparison.Ordinal);
    }

    [Fact]
    public void LocalizationModelCoversAllSettingsFormatsPlainErrorsWithoutRawCodesAndGeneralPaneTitleIsGeneral()
    {
        var enStrings = AppStrings.EnglishFallback;

        // Every Settable and HardLine setting has an explicit localized title catalog key.
        foreach (var spec in SettingsRegistry.Specs.Where(s => s.Status is SettingStatus.Settable or SettingStatus.HardLine))
        {
            Assert.True(
                SettingsLocalizationModel.SettingTitleCatalogKeys.TryGetValue(spec.Id, out var key),
                $"Missing SettingTitleCatalogKeys entry for {spec.Id}");
            Assert.True(AppStrings.EnglishFallbackTable.ContainsKey(key!), $"Missing EN catalog key {key}");
            var title = SettingsLocalizationModel.ResolveSettingTitle(enStrings, spec.Id);
            Assert.False(string.IsNullOrWhiteSpace(title));
        }

        // General pane title is "General" (not "Settings" inside "Browxai Settings").
        var generalPane = Assert.Single(SettingsWindowModel.Panes, p => p.Pane == SettingsWindowPane.GeneralSettings);
        Assert.Equal("General", generalPane.Title);
        Assert.Equal("General", AppStrings.EnglishFallbackTable["windows.settings.pane.general"]);

        // FormatUserFacingError maps every known error code to plain human text with zero raw kebab-case codes!
        var codes = new[]
        {
            "config-readonly",
            "file-changed-concurrently",
            "seal-store-locked",
            "seal-dpapi-fallback",
            "seal-reset-required",
            "seal-stale-generation",
            "seal-user-presence-required",
            "post-replace-dacl-rolled-back",
            "post-replace-dacl-warning",
            "non-exportable-key",
            "invalid-int",
            "export-write-failed",
            "file-read-failed",
            "unknown-internal-kebab-code",
        };
        foreach (var code in codes)
        {
            var rendered = SettingsLocalizationModel.FormatUserFacingError(enStrings, code);
            Assert.False(string.IsNullOrWhiteSpace(rendered));
            Assert.DoesNotContain(code, rendered, StringComparison.OrdinalIgnoreCase);
        }

        // High-reach picker warning and plain seal protection summaries render cleanly without raw enum jargon.
        var hrWarning = SettingsLocalizationModel.FormatHighReachPickerWarning(enStrings, "Windows Terminal", "shell");
        Assert.Contains("Windows Terminal", hrWarning, StringComparison.Ordinal);
        var sealPlain = SettingsLocalizationModel.FormatSealProtectionSummary(enStrings, SealStoreHealthState.HealthyCngKsp, SealKeyStrength.CngKsp);
        Assert.DoesNotContain("cng-ksp", sealPlain, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void ReviewPolishSecurityAndUiInvariantsHoldAcrossSettingsAndHostCoordinator()
    {
        // 1. DaemonSupervisor resets LastSealStoreHealth fail-closed at top of StartDaemonAsync.
        var supervisorPath = Path.Combine(RepoRoot, "windows", "Browxai.Platform.Windows", "DaemonSupervisor.cs");
        var supervisorCode = StripComments(File.ReadAllText(supervisorPath));
        var startIdx = supervisorCode.IndexOf("StartDaemonAsync(", StringComparison.Ordinal);
        var resetIdx = supervisorCode.IndexOf("LastSealStoreHealth = SealStoreHealthState.MissingOrUnreadableFailClosed", startIdx, StringComparison.Ordinal);
        Assert.True(startIdx >= 0 && resetIdx > startIdx && resetIdx - startIdx < 600,
            "DaemonSupervisor.StartDaemonAsync must reset LastSealStoreHealth fail-closed before any early return.");

        // 2. HostCoordinator probes live seal health on desktop prompts, enforces H5 in TPM reset, and guards shutdown.
        var coordCode = StripComments(File.ReadAllText(Path.Combine(AppDir, "Host", "HostCoordinator.cs")));
        Assert.Contains("ProbeLiveSealHealthAsync", coordCode, StringComparison.Ordinal);
        Assert.Contains("isConfigReadOnly: _supervisor?.IsConfigReadOnly == true", coordCode, StringComparison.Ordinal);
        Assert.Contains("!_isShuttingDown && !_disposed", coordCode, StringComparison.Ordinal);

        // 3. TpmResetDialog fails closed when live probe returns null (never falls back to _observedStatus).
        var resetCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "TpmResetDialog.xaml.cs")));
        Assert.Contains("if (liveStatus is null)", resetCs, StringComparison.Ordinal);
        Assert.DoesNotContain("?? _observedStatus", resetCs, StringComparison.Ordinal);
        Assert.DoesNotContain("?? latestObserved", resetCs, StringComparison.Ordinal);

        // 4. InstalledAppPickerDialog has NO ListView nested inside ScrollViewer, handles load error, warns on high-reach.
        var pickerXaml = ReadNormalizedText(Path.Combine(SettingsDir, "InstalledAppPickerDialog.xaml"));
        Assert.DoesNotContain("<ScrollViewer", pickerXaml, StringComparison.Ordinal);
        Assert.Contains("HighReachWarningBar", pickerXaml, StringComparison.Ordinal);
        var pickerCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "InstalledAppPickerDialog.xaml.cs")));
        Assert.Contains("windows.settings.picker.load-error", pickerCs, StringComparison.Ordinal);
        Assert.Contains("FormatHighReachPickerWarning", pickerCs, StringComparison.Ordinal);

        // 5. SettingsWindow guards Closing and Reload for unsaved changes and blocks edits on fallback reads.
        var winCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "SettingsWindow.xaml.cs")));
        Assert.Contains("AppWindow.Closing += OnAppWindowClosing", winCs, StringComparison.Ordinal);
        Assert.Contains("ConfirmDiscardUnsavedChangesAsync", winCs, StringComparison.Ordinal);
        Assert.Contains("snap.IsFallbackRead", winCs, StringComparison.Ordinal);

        // 6. DesktopAppsPane subscribes/unsubscribes live DesktopListsOutOfSyncChanged and shows degraded seal banner.
        var desktopCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "DesktopAppsPane.xaml.cs")));
        Assert.Contains("_bridge.DesktopListsOutOfSyncChanged +=", desktopCs, StringComparison.Ordinal);
        Assert.Contains("_bridge.DesktopListsOutOfSyncChanged -=", desktopCs, StringComparison.Ordinal);
        Assert.Contains("DegradedSealInfoBar", desktopCs, StringComparison.Ordinal);
        Assert.Contains("ToLocalTime().ToString(", desktopCs, StringComparison.Ordinal);

        // 7. Zero " | " pipe separators or literal "\"unknown\"" fallbacks across Settings C# files.
        foreach (var csFile in SettingsFiles(".cs"))
        {
            var code = StripComments(File.ReadAllText(csFile));
            var rel = Path.GetRelativePath(AppDir, csFile).Replace('\\', '/');
            Assert.DoesNotContain("\" | \"", code, StringComparison.Ordinal);
            Assert.DoesNotContain("?? \"unknown\"", code, StringComparison.Ordinal);
            Assert.DoesNotContain(": \"unknown\"", code, StringComparison.Ordinal);

            // Every async void handler must contain a try/catch guard so UI exceptions never crash the process.
            // Verify identically against both LF-normalized and CRLF-converted text so checkout line endings
            // never affect the scan.
            var crlfStripped = StripComments(code.Replace("\n", "\r\n", StringComparison.Ordinal));
            Assert.Equal(code, crlfStripped);
            foreach (Match m in Regex.Matches(code, @"\basync\s+void\s+\w+\s*\([^)]*\)\s*\{"))
            {
                var openBrace = m.Index + m.Length - 1;
                var body = ExtractBraceBalancedBody(code, openBrace);
                Assert.True(
                    body.Contains("try", StringComparison.Ordinal) && body.Contains("catch", StringComparison.Ordinal),
                    $"async void handler in {rel} must be wrapped in try/catch.");
            }
        }
    }

    [Fact]
    public void ConfirmationDiffPreservesFullUntruncatedPathAndAumidCanonicalIdentitiesUpTo1024Chars()
    {
        var enStrings = AppStrings.EnglishFallback;
        var longSegment = new string('a', 70);
        var longSpoofedExplorer = $@"path:C:\Users\Public\{longSegment}\{longSegment}\{longSegment}\explorer.exe";
        const string fullAumid = "aumid:Contoso.FakeApp_0000000000000!MaliciousTargetAppId";
        Assert.True(longSpoofedExplorer.Length > 220);

        var baseline = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var session = new SettingsEditSession(baseline, DesktopSealVerification.NoAllowsToSeal, isConfigReadOnly: false);
        Assert.True(session.StageDesktopAlwaysAllow(
        [
            new DesktopAlwaysAllowEntry(longSpoofedExplorer, "2026-12-11T01:00:00Z", DesktopAllowVia.Settings, null),
            new DesktopAlwaysAllowEntry(fullAumid, "2026-12-11T01:00:00Z", DesktopAllowVia.Settings, null),
        ]).Accepted);

        var diffs = session.BuildDiffSummary(enStrings, DoctorFindingPlatform.Windows);
        var allowDiff = Assert.Single(diffs, d => d.SettingId == "desktop.apps");
        Assert.Equal(2, allowDiff.AddedList.Count);

        var pathLine = Assert.Single(allowDiff.AddedList, l => l.CanonicalId.StartsWith("path:", StringComparison.Ordinal));
        Assert.True(pathLine.IsDesktopIdentity);
        Assert.Equal(longSpoofedExplorer, pathLine.CanonicalId);
        Assert.DoesNotContain("...", pathLine.CanonicalId, StringComparison.Ordinal);

        var aumidLine = Assert.Single(allowDiff.AddedList, l => l.CanonicalId.StartsWith("aumid:", StringComparison.Ordinal));
        Assert.True(aumidLine.IsDesktopIdentity);
        Assert.Equal(fullAumid, aumidLine.CanonicalId);
        Assert.Contains("!MaliciousTargetAppId", aumidLine.CanonicalId, StringComparison.Ordinal);

        // ApplyConfirmationDialog renders the full CanonicalId on a wrapped, selectable line.
        var dialogCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "ApplyConfirmationDialog.xaml.cs")));
        Assert.Contains("item.CanonicalId", dialogCs, StringComparison.Ordinal);
        Assert.Contains("IsTextSelectionEnabled = true", dialogCs, StringComparison.Ordinal);
        Assert.Contains("MaxCanonicalIdentityDisplayChars", dialogCs, StringComparison.Ordinal);
    }

    [Fact]
    public void FailedImportPreservesExistingPendingEditsIntactAndAdvancedPaneConfirmsWhenDirty()
    {
        var baseline = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var session = new SettingsEditSession(baseline, DesktopSealVerification.NoAllowsToSeal, isConfigReadOnly: false);

        // Stage an existing unsaved edit.
        Assert.True(session.StageSetting("browser.headless", SettingValue.FromBool(true)).Accepted);
        Assert.True(session.HasPendingChanges);

        // 1. Import containing a non-exportable key fails and preserves existing pending edits.
        var nonExportable = SettingsRegistry.Specs.First(s =>
            s.Status == SettingStatus.Settable && !s.Exportable && s.Env is not null && s.FileKey is null);
        var badNonExportable = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
            {
                [nonExportable.Id] = SettingValue.FromString("blocked"),
            },
        };
        var res1 = session.StageImportedSettings(badNonExportable);
        Assert.False(res1.Accepted);
        Assert.True(session.HasPendingChanges);
        Assert.True(session.BuildProposedSettings().Settings["browser.headless"].BoolValue);

        // 2. Import containing an invalid out-of-range int setting value fails BEFORE discarding existing pending edits!
        var badOutOfRange = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
            {
                ["browser.headless"] = SettingValue.FromBool(false),
                ["desktop.maxInputsPerSecond"] = SettingValue.FromInt(-999),
            },
        };
        var res2 = session.StageImportedSettings(badOutOfRange);
        Assert.False(res2.Accepted);
        Assert.True(session.HasPendingChanges);
        Assert.True(session.BuildProposedSettings().Settings["browser.headless"].BoolValue);

        // AdvancedPane prompts for unsaved changes before running import.
        var advCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "AdvancedPane.xaml.cs")));
        Assert.Contains("ConfirmDiscardBeforeImportAsync", advCs, StringComparison.Ordinal);
    }

    [Fact]
    public void AdvancedSnapshotDistinguishesMachineScopeFromUserScopeEnvOverrides()
    {
        var entries = new Dictionary<string, EffectiveSettingEntry>(StringComparer.Ordinal)
        {
            ["browser.headless"] = new("browser.headless", EffectiveSettingSource.LaunchEnvironment, false, "1", null),
            ["browser.channel"] = new("browser.channel", EffectiveSettingSource.LaunchEnvironment, false, "msedge", null),
        };
        var record = new DaemonEffectiveRecord(
            1, 1234, 1_700_000_000_000, "2026-12-11T01:00:00Z",
            new EffectiveSettingsFileMetadata(
                DaemonEffectiveRecordModel.WindowsDefaultSettingsDisplayPath,
                2, "2026-12-11T01:00:00Z", EffectiveHandoffStatus.Applied, null, null, SealKeyStrength.CngKsp),
            entries);

        var adv = SettingsWindowModel.BuildAdvancedSnapshot(
            record,
            isConfigReadOnly: false,
            resetStatus: null,
            strings: AppStrings.EnglishFallback,
            isMachineScopeEnvVar: env => string.Equals(env, "BROWX_HEADLESS", StringComparison.Ordinal));

        var machineRow = Assert.Single(adv.Rows, r => r.Id == "browser.headless");
        Assert.True(machineRow.IsLaunchEnvOverride);
        Assert.True(machineRow.IsMachineScopeEnvOverride);
        Assert.Null(machineRow.PowerShellUnsetHint);

        var userRow = Assert.Single(adv.Rows, r => r.Id == "browser.channel");
        Assert.True(userRow.IsLaunchEnvOverride);
        Assert.False(userRow.IsMachineScopeEnvOverride);
        Assert.Contains("[Environment]::SetEnvironmentVariable('BROWX_CHANNEL',$null,'User')", userRow.PowerShellUnsetHint!, StringComparison.Ordinal);

        Assert.True(AppStrings.EnglishFallbackTable.ContainsKey("windows.settings.advanced.machine-env-hint"));
        Assert.Contains("System properties", AppStrings.EnglishFallbackTable["windows.settings.advanced.machine-env-hint"], StringComparison.Ordinal);
    }

    [Fact]
    public void AllSixteenPanesAreLiveWithZeroPlaceholdersAndEnforceW3c2SecurityAndUxInvariants()
    {
        var winXaml = ReadNormalizedText(Path.Combine(SettingsDir, "SettingsWindow.xaml"));
        var winCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "SettingsWindow.xaml.cs")));

        // Zero W3c2 placeholders remain anywhere in SettingsWindow or AppStrings.
        Assert.DoesNotContain("PlaceholderScrollViewer", winXaml, StringComparison.Ordinal);
        Assert.DoesNotContain("PlaceholderTitleText", winXaml, StringComparison.Ordinal);
        Assert.DoesNotContain("PlaceholderBodyText", winXaml, StringComparison.Ordinal);
        Assert.DoesNotContain("windows.settings.placeholder.body", winCs, StringComparison.Ordinal);
        Assert.False(AppStrings.EnglishFallbackTable.ContainsKey("windows.settings.placeholder.body"));

        // Every single one of the 16 SettingsWindowPane enum values is registered live.
        foreach (var pane in Enum.GetValues<SettingsWindowPane>())
        {
            Assert.Contains($"RegisterPane(SettingsWindowPane.{pane},", winCs, StringComparison.Ordinal);
        }

        // Diagnostics & MCP Clients panes never call ShellExecute or Process.Start directly.
        foreach (var rel in new[] { "DiagnosticsPane.xaml.cs", "McpClientsPane.xaml.cs", "StoragePane.xaml.cs", "CapabilitiesPane.xaml.cs" })
        {
            var code = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", rel)));
            Assert.DoesNotContain("ShellExecute", code, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("Process.Start", code, StringComparison.Ordinal);
            Assert.DoesNotContain("cmd.exe", code, StringComparison.OrdinalIgnoreCase);
        }

        // Credentials pane strictly shows H3 "set"/"not set" and never stages hard-line secrets.
        var credCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "CredentialsPane.xaml.cs")));
        Assert.Contains("FormatCredentialPresence", credCs, StringComparison.Ordinal);
        Assert.Contains("windows.settings.advanced.value-set", credCs, StringComparison.Ordinal);
        Assert.Contains("windows.settings.advanced.value-not-set", credCs, StringComparison.Ordinal);
        Assert.DoesNotContain("StageString(\"credentials.oathtoolSeeds\"", credCs, StringComparison.Ordinal);
        Assert.DoesNotContain("StageString(\"credentials.captchaApiKey\"", credCs, StringComparison.Ordinal);

        // Phones pane explicitly marks iOS macOS-only on Windows and provides Android limits Expander.
        var phonesCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "PhonesPane.xaml.cs")));
        Assert.Contains("windows.settings.phones.ios-macos-only", phonesCs, StringComparison.Ordinal);
        Assert.Contains("new Expander", phonesCs, StringComparison.Ordinal);
        Assert.DoesNotContain("StageString(\"phones.ios", phonesCs, StringComparison.Ordinal);

        // General pane requires explicit consent for unpackaged startup and never promises "the next update".
        var generalCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "GeneralSettingsPane.xaml.cs")));
        Assert.Contains("ConfirmUnpackagedStartupConsentAsync", generalCs, StringComparison.Ordinal);
        Assert.Contains("OpenWindowsStartupSettingsAsync", generalCs, StringComparison.Ordinal);
        Assert.Contains("SetLanguage", generalCs, StringComparison.Ordinal);
        foreach (var val in AppStrings.EnglishFallbackTable.Values)
        {
            Assert.DoesNotContain("the next update", val, StringComparison.OrdinalIgnoreCase);
        }

        // SettingsHostBridge wires ConfigJsonRepairAdapter, McpClientConfigAdapter (both with explicit
        // isConfigReadOnlyProvider), SafeLogRevealAdapter, and DoctorFindingsModel.
        var bridgeCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "SettingsHostBridge.cs")));
        Assert.Contains("new ConfigJsonRepairAdapter(defaultConfigPath, isConfigReadOnlyProvider:", bridgeCs, StringComparison.Ordinal);
        Assert.Contains("new McpClientConfigAdapter(isConfigReadOnlyProvider:", bridgeCs, StringComparison.Ordinal);
        Assert.Contains("new SafeLogRevealAdapter(", bridgeCs, StringComparison.Ordinal);
        Assert.Contains("ResolveAndValidateWindowsStorageWorkspacePath(", bridgeCs, StringComparison.Ordinal);
        Assert.Contains("DoctorFindingsModel.FindingsFrom(", bridgeCs, StringComparison.Ordinal);

        // Every pane XAML has zero nested ListView inside ScrollViewer.
        foreach (var xamlFile in SettingsFiles(".xaml"))
        {
            var text = ReadNormalizedText(xamlFile);
            if (text.Contains("<ScrollViewer", StringComparison.Ordinal))
            {
                Assert.DoesNotContain("<ListView", text, StringComparison.Ordinal);
            }
        }
    }

    [Fact]
    public void StoreOnlyOperationalReaderWorkspacePluginsSummaryAndW3c2ErrorMappingsWorkCleanly()
    {
        var cfgJson = System.Text.Encoding.UTF8.GetBytes(
            """{ "user": { "actionTimeoutMs": 15000, "defaultDevice": "Desktop Chrome", "defaultViewport": { "width": 1440, "height": 900 } } }""");
        var sv = ConfigJsonRepairModel.ReadStoreOnlyOperationalValues(cfgJson);
        Assert.Equal(15000, sv.ActionTimeoutMs);
        Assert.Equal("Desktop Chrome", sv.DefaultDevice);
        Assert.Equal(1440, sv.DefaultViewportWidth);
        Assert.Equal(900, sv.DefaultViewportHeight);

        var malformedSv = ConfigJsonRepairModel.ReadStoreOnlyOperationalValues(System.Text.Encoding.UTF8.GetBytes("{not-json"));
        Assert.Null(malformedSv.ActionTimeoutMs);
        Assert.Null(malformedSv.DefaultDevice);

        var pluginsReadable = SettingsWindowModel.ParseWorkspacePluginsJsonSummary(
            System.Text.Encoding.UTF8.GetBytes("""{ "plugins": ["a", "b", "c"] }"""));
        Assert.True(pluginsReadable.Exists);
        Assert.True(pluginsReadable.Readable);
        Assert.Equal(3, pluginsReadable.PluginCount);

        var pluginsBad = SettingsWindowModel.ParseWorkspacePluginsJsonSummary(
            System.Text.Encoding.UTF8.GetBytes("not-json"));
        Assert.True(pluginsBad.Exists);
        Assert.False(pluginsBad.Readable);

        var en = AppStrings.EnglishFallback;
        var extraCodes = new[]
        {
            "invalid-toml",
            "script-shim-refused",
            "nothing-to-repair",
            "workspace-overlaps-browxai-state",
            "workspace-overlaps-user-profile",
            "outside-log-root",
            "target-not-found",
            "shell-open-failed",
            "invalid-npm-package-name",
            "invalid-action-timeout",
            "task-scheduler-register-failed",
        };
        foreach (var code in extraCodes)
        {
            var rendered = SettingsLocalizationModel.FormatUserFacingError(en, code);
            Assert.False(string.IsNullOrWhiteSpace(rendered));
            Assert.DoesNotContain(code, rendered, StringComparison.OrdinalIgnoreCase);
        }
    }

    [Fact]
    public void NpmPackageNameValidatorAndToolsPluginsStageRejectAllSixCases()
    {
        var invalidCases = new[]
        {
            "..",
            "../x",
            @"..\..\x",
            "file:../x",
            "https://evil.example/pkg",
            "@scope//x",
            "UppercasePkg",
        };

        var baseline = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var session = new SettingsEditSession(baseline, DesktopSealVerification.NoAllowsToSeal, isConfigReadOnly: false);

        foreach (var bad in invalidCases)
        {
            Assert.Equal("invalid-npm-package-name", SettingsValidators.ValidateNpmPackageName(bad));
            var json = System.Text.Json.JsonDocument.Parse(System.Text.Json.JsonSerializer.Serialize(new[] { bad }));
            var jsonRes = SettingsValidators.ValidateJsonValue("npm-package-name-list", json.RootElement);
            Assert.False(jsonRes.IsValid, $"Expected JSON validator rejection for {bad}");
            Assert.Equal("invalid-npm-package-name", jsonRes.ErrorCode);

            var stageRes = session.StageSetting("tools.plugins", SettingValue.FromStringList([bad]));
            Assert.False(stageRes.Accepted, $"Expected StageSetting rejection for {bad}");
            Assert.Equal("invalid-npm-package-name", stageRes.ErrorCode);

            var imported = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
                {
                    ["tools.plugins"] = SettingValue.FromStringList([bad]),
                },
            };
            var importRes = session.StageImportedSettings(imported);
            Assert.False(importRes.Accepted, $"Expected StageImportedSettings rejection for {bad}");
            Assert.Equal("invalid-npm-package-name", importRes.ErrorCode);
        }

        // Valid scoped, unscoped, and internal-dot npm package names (exact TS/Swift parity, including a..b) succeed.
        foreach (var good in new[] { "@scope/valid-pkg", "valid-pkg", "a..b" })
        {
            Assert.Null(SettingsValidators.ValidateNpmPackageName(good));
            var json = System.Text.Json.JsonDocument.Parse(System.Text.Json.JsonSerializer.Serialize(new[] { good }));
            Assert.True(SettingsValidators.ValidateJsonValue("npm-package-name-list", json.RootElement).IsValid);
        }

        var okStage = session.StageSetting("tools.plugins", SettingValue.FromStringList(["@scope/valid-pkg", "valid-pkg", "a..b"]));
        Assert.True(okStage.Accepted, okStage.ErrorCode);
        Assert.Equal(["@scope/valid-pkg", "valid-pkg", "a..b"], session.BuildProposedSettings().Settings["tools.plugins"].StringListValue);
    }

    [Fact]
    public void PaneTriggeredRefreshPreservesPendingEditsAndRoutesToNonEditRefresh()
    {
        var baseline = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var session = new SettingsEditSession(baseline, DesktopSealVerification.NoAllowsToSeal, isConfigReadOnly: false);

        Assert.False(SettingsWindowModel.ShouldPreservePendingSessionOnPaneRefresh(null));
        Assert.False(SettingsWindowModel.ShouldPreservePendingSessionOnPaneRefresh(session));

        Assert.True(session.StageSetting("browser.headless", SettingValue.FromBool(true)).Accepted);
        Assert.True(SettingsWindowModel.ShouldPreservePendingSessionOnPaneRefresh(session));
        Assert.True(session.HasPendingChanges);
        Assert.True(session.BuildProposedSettings().Settings["browser.headless"].BoolValue);

        var winCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "SettingsWindow.xaml.cs")));
        Assert.Contains("_healthPane.ReloadRequested += () => ObserveUiTask(RefreshNonEditSnapshotAsync());", winCs, StringComparison.Ordinal);
        Assert.Contains("_capabilitiesPane.ReloadRequested += () => ObserveUiTask(RefreshNonEditSnapshotAsync());", winCs, StringComparison.Ordinal);
        Assert.Contains("_browserPane.ReloadRequested += () => ObserveUiTask(RefreshNonEditSnapshotAsync());", winCs, StringComparison.Ordinal);
        Assert.Contains("SettingsWindowModel.ShouldPreservePendingSessionOnPaneRefresh(_session)", winCs, StringComparison.Ordinal);
        Assert.Contains("FileSettings = _snapshot.FileSettings", winCs, StringComparison.Ordinal);
        Assert.Contains("ExpectedBeforeBytes = _snapshot.ExpectedBeforeBytes", winCs, StringComparison.Ordinal);
    }

    [Fact]
    public void CapabilitiesPaneUsesSavedBaselineRfc0020ConfirmationOwnerAuthAndCoversAllTwentyCapabilities()
    {
        var en = AppStrings.EnglishFallback;
        var esDoc = XDocument.Load(Path.Combine(AppDir, "Strings", "es-ES", "Resources.resw"));
        var esDict = esDoc.Root!.Elements("data")
            .ToDictionary(d => d.Attribute("name")!.Value, d => d.Element("value")!.Value, StringComparer.Ordinal);
        var es = AppStrings.FromReswTable(esDict);

        // Every single one of the 20 offered capabilities has explicit EN & ES display names and plain descriptions.
        var allCapabilities = Capabilities.TierTable.Where(e => e.Tier.OfferedInPane()).Select(e => e.Name).ToList();
        Assert.Equal(20, allCapabilities.Count);
        foreach (var cap in allCapabilities)
        {
            Assert.True(SettingsLocalizationModel.CapabilityCatalogKeys.TryGetValue(cap, out var keys), $"Missing CapabilityCatalogKeys for {cap}");
            Assert.True(AppStrings.EnglishFallbackTable.ContainsKey(keys.TitleKey), $"Missing EN title key {keys.TitleKey}");
            Assert.True(AppStrings.EnglishFallbackTable.ContainsKey(keys.DescKey), $"Missing EN desc key {keys.DescKey}");

            var enTitle = SettingsLocalizationModel.FormatCapabilityDisplayName(en, cap);
            var enDesc = SettingsLocalizationModel.FormatCapabilityDescription(en, cap);
            var esTitle = SettingsLocalizationModel.FormatCapabilityDisplayName(es, cap);
            var esDesc = SettingsLocalizationModel.FormatCapabilityDescription(es, cap);

            Assert.False(string.IsNullOrWhiteSpace(enTitle));
            Assert.False(string.IsNullOrWhiteSpace(enDesc));
            Assert.False(string.IsNullOrWhiteSpace(esTitle));
            Assert.False(string.IsNullOrWhiteSpace(esDesc));
            Assert.NotEqual(cap, enTitle);
            Assert.NotEqual(cap, esTitle);
            Assert.NotEqual(enDesc, esDesc);
        }

        // CapabilitiesPane repairs strictly from SeededBaseline (never unsaved toggles), confirms per RFC 0020 §5.2
        // naming %USERPROFILE%\.browxai\config.json and verbatim HumanGate warnings, and passes an unconsumed
        // OwnerAuthProof to the host/bridge for atomic host-side consumption per RFC 0020 §9.1.
        var capCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "CapabilitiesPane.xaml.cs")));
        var repairIdx = capCs.IndexOf("private async Task RunRepairAsync", StringComparison.Ordinal);
        Assert.True(repairIdx > 0);
        var repairBody = capCs.Substring(repairIdx);
        Assert.Contains("_session.SeededBaseline.Capabilities", repairBody, StringComparison.Ordinal);
        Assert.DoesNotContain("BuildProposedSettings", repairBody, StringComparison.Ordinal);
        Assert.DoesNotContain(".Consume(", repairBody, StringComparison.Ordinal);
        Assert.Contains("ConfirmRepairDialogAsync", repairBody, StringComparison.Ordinal);
        Assert.Contains(@"%USERPROFILE%\.browxai\config.json", repairBody, StringComparison.Ordinal);
        Assert.Contains("FormatCapabilityDescription(_strings, cap)", repairBody, StringComparison.Ordinal);
        Assert.Contains("ComputeCapabilityRepairDigest(", repairBody, StringComparison.Ordinal);
        Assert.Contains("_bridge.AuthenticateOwner(", repairBody, StringComparison.Ordinal);

        // Capability risk wording parity against src/util/capabilities.ts CAPABILITY_WARNINGS.
        var capTs = ReadNormalizedText(Path.Combine(RepoRoot, "src", "util", "capabilities.ts"));
        Assert.Contains("with your real cookies and logins", capTs, StringComparison.Ordinal);
        Assert.Contains("screenshots are not masked", capTs, StringComparison.Ordinal);
        Assert.Contains("approve the confirmation prompts that hold its own actions", capTs, StringComparison.Ordinal);
        Assert.Contains("permission, file-picker and notification policies", capTs, StringComparison.Ordinal);

        var byobDesc = SettingsLocalizationModel.FormatCapabilityDescription(en, "byob-attach");
        Assert.Contains("real cookies and logins", byobDesc, StringComparison.OrdinalIgnoreCase);

        var secretsDesc = SettingsLocalizationModel.FormatCapabilityDescription(en, "secrets");
        Assert.Contains("screenshots are not masked", secretsDesc, StringComparison.OrdinalIgnoreCase);

        var selfApproveTitle = SettingsLocalizationModel.FormatCapabilityDisplayName(en, "self-approval");
        var selfApproveDesc = SettingsLocalizationModel.FormatCapabilityDescription(en, "self-approval");
        Assert.DoesNotContain("routine", selfApproveTitle, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("routine", selfApproveDesc, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("confirmation prompts that hold its own actions", selfApproveDesc, StringComparison.OrdinalIgnoreCase);

        var humanGateDesc = SettingsLocalizationModel.FormatCapabilityDescription(en, "human-gate-override");
        Assert.Contains("permission", humanGateDesc, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("file-picker", humanGateDesc, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("notification", humanGateDesc, StringComparison.OrdinalIgnoreCase);

        var tierHumanGate = AppStrings.EnglishFallbackTable["windows.settings.capabilities.tier-human-gate"];
        Assert.Contains("turning on", tierHumanGate, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Approval check", tierHumanGate, StringComparison.OrdinalIgnoreCase);
    }

    private sealed class PassOwnerAuthenticator : IOwnerAuthenticator
    {
        public OwnerAuthenticationResult Authenticate(string reason) => OwnerAuthenticationResult.Authenticated;
    }

    [Fact]
    public async Task HostConfigJsonRepairEnforcesOwnerAuthProofForHumanGateUnmasking()
    {
        var tempDir = Path.Combine(GoldenFixtures.GetCanonicalTempPath(), "browxai-w3c2-proof-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tempDir);
        try
        {
            var cfgPath = Path.Combine(tempDir, "config.json");
            var initialBytes = System.Text.Encoding.UTF8.GetBytes("{\"user\":{\"capabilities\":[\"read\",\"navigation\"]}}\n");
            var fileStore = new Browxai.Platform.Windows.WindowsPrivateSettingsFileStore(
                ownerSidProvider: null, afterReplaceBeforePostDaclHook: null, rollbackOverride: null, requireParentDpDacl: false);
            fileStore.WriteAtomicWithBackup(cfgPath, backupPath: null, initialBytes);

            var adapter = new Browxai.Platform.Windows.ConfigJsonRepairAdapter(
                cfgPath,
                isConfigReadOnlyProvider: () => false,
                fileStore: fileStore);

            var authenticator = new PassOwnerAuthenticator();
            IReadOnlyList<string> ceiling = ["read", "navigation", "self-approval"];
            var unmasked = ConfigJsonRepairModel.ComputeUnmaskedCapabilities(["read", "navigation"], ceiling);
            var expectedDigest = ConfigJsonRepairModel.ComputeCapabilityRepairDigest(cfgPath, CapabilityRepairMode.AddMissing, unmasked);

            // 1. Null proof refused fail-closed with zero disk mutation.
            var nullRes = await adapter.RepairCapabilitiesAsync(initialBytes, ceiling, CapabilityRepairMode.AddMissing, ownerAuthProof: null);
            Assert.False(nullRes.Ok);
            Assert.Equal("owner-auth-required", nullRes.ErrorCode);
            Assert.Equal(initialBytes, File.ReadAllBytes(cfgPath));

            // 2. Mismatched digest proof refused fail-closed with zero disk mutation.
            var wrongProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(authenticator, "repair", "wrong-digest").Proof!;
            var wrongRes = await adapter.RepairCapabilitiesAsync(initialBytes, ceiling, CapabilityRepairMode.AddMissing, ownerAuthProof: wrongProof);
            Assert.False(wrongRes.Ok);
            Assert.Equal("owner-auth-required", wrongRes.ErrorCode);
            Assert.Equal(initialBytes, File.ReadAllBytes(cfgPath));

            // 3. Expired proof refused fail-closed with zero disk mutation.
            long fakeClockMs = 1_000;
            var expiredProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(
                authenticator, "repair", expectedDigest, monotonicNowMs: () => fakeClockMs, ttlMs: 1_000).Proof!;
            fakeClockMs = 5_000;
            var expRes = await adapter.RepairCapabilitiesAsync(initialBytes, ceiling, CapabilityRepairMode.AddMissing, ownerAuthProof: expiredProof);
            Assert.False(expRes.Ok);
            Assert.Equal("owner-auth-required", expRes.ErrorCode);
            Assert.Equal(initialBytes, File.ReadAllBytes(cfgPath));

            // 4. Valid bound proof succeeds ONCE and atomically consumes the proof.
            var validProof = OwnerAuthAndGateModel.AuthenticateForOwnerProof(authenticator, "repair", expectedDigest).Proof!;
            var okRes = await adapter.RepairCapabilitiesAsync(initialBytes, ceiling, CapabilityRepairMode.AddMissing, ownerAuthProof: validProof);
            Assert.True(okRes.Ok, okRes.ErrorCode);
            Assert.True(validProof.IsConsumed);
            Assert.Contains("\"self-approval\"", File.ReadAllText(cfgPath), StringComparison.Ordinal);

            // 5. Replaying the exact same consumed proof on a restored file fails closed with zero mutation.
            fileStore.WriteAtomicWithBackup(cfgPath, backupPath: null, initialBytes);
            var replayRes = await adapter.RepairCapabilitiesAsync(initialBytes, ceiling, CapabilityRepairMode.AddMissing, ownerAuthProof: validProof);
            Assert.False(replayRes.Ok);
            Assert.Equal("owner-auth-required", replayRes.ErrorCode);
            Assert.Equal(initialBytes, File.ReadAllBytes(cfgPath));
        }
        finally
        {
            if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true);
        }
    }

    [Fact]
    public void McpClientsPaneIsolatesPostWriteRefreshFromWriteErrorHandling()
    {
        var mcpCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "McpClientsPane.xaml.cs")));
        var applyIdx = mcpCs.IndexOf("ApplyMcpClientOperationAsync(", StringComparison.Ordinal);
        var inspectIdx = mcpCs.IndexOf("InspectMcpClientsAsync(", applyIdx, StringComparison.Ordinal);
        Assert.True(applyIdx > 0 && inspectIdx > applyIdx);
        var between = mcpCs.Substring(applyIdx, inspectIdx - applyIdx);
        Assert.Contains("catch (Exception)", between, StringComparison.Ordinal);
        Assert.Contains("windows.settings.mcp.action-updated-refresh-failed", mcpCs, StringComparison.Ordinal);
        Assert.Contains("windows.settings.mcp.action-removed-refresh-failed", mcpCs, StringComparison.Ordinal);
        Assert.Contains("windows.settings.mcp.empty", mcpCs, StringComparison.Ordinal);
        Assert.Contains("windows.settings.common.loading", mcpCs, StringComparison.Ordinal);
    }

    [Fact]
    public void ApplyTimeStorageValidationRefusesImportedBadPathsAndIsWiredInBridgeAndCoordinator()
    {
        const string localState = @"C:\Users\tester\AppData\Local\Browxai";
        const string roamingState = @"C:\Users\tester\AppData\Roaming\browxai";
        const string profileDir = @"C:\Users\tester";

        // Imported UNC, device, Browxai state overlap, user-profile overlap, extensionsDir overlap, and profile traversal fail closed.
        var badCases = new (string SettingId, string Value)[]
        {
            ("storage.workspace", @"\\evil-server\share\ws"),
            ("storage.workspace", @"\\?\C:\Work\ws"),
            ("storage.workspace", @"\\.\C:\Work\ws"),
            ("storage.workspace", @"C:\Users\tester\AppData\Local\Browxai\sub"),
            ("storage.workspace", @"C:\Users\tester\AppData\Roaming\browxai\sub"),
            ("storage.workspace", @"C:\Users\tester"),
            ("storage.extensionsDir", @"\\evil-server\share\ext"),
            ("storage.extensionsDir", @"C:\Users\tester\AppData\Local\Browxai"),
            ("storage.defaultProfile", "../escape"),
            ("storage.defaultProfile", @"\\evil-server\share\prof"),
        };

        foreach (var (settingId, badValue) in badCases)
        {
            var proposed = new DaemonSettings
            {
                Version = DaemonSettings.VersionV2,
                Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
                {
                    [settingId] = SettingValue.FromString(badValue),
                },
            };
            var check = Browxai.Platform.Windows.SafeLogRevealAdapter.ValidateProposedStorageSettingsForApply(
                proposed, localState, roamingState, profileDir);
            Assert.False(check.Allowed, $"Expected refusal for {settingId}={badValue}");
            Assert.Equal(settingId, check.FailedSettingId);

            // User-facing error names the localized setting title + plain reason with zero raw IDs/codes.
            var formatted = SettingsLocalizationModel.FormatUserFacingError(AppStrings.EnglishFallback, check.ToUserFacingErrorCode());
            var expectedTitle = SettingsLocalizationModel.ResolveSettingTitle(AppStrings.EnglishFallback, settingId);
            Assert.Contains(expectedTitle, formatted, StringComparison.Ordinal);
            Assert.DoesNotContain(settingId, formatted, StringComparison.Ordinal);
            Assert.DoesNotContain("storage-setting:", formatted, StringComparison.Ordinal);
        }

        // Unchanged pre-existing CLI-set workspace in baseline NEVER blocks unrelated settings Applies!
        var cliBaseline = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
            {
                ["storage.workspace"] = SettingValue.FromString(profileDir),
            },
        };
        var unrelatedProposed = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
            {
                ["storage.workspace"] = SettingValue.FromString(profileDir),
                ["browser.headless"] = SettingValue.FromBool(true),
            },
        };
        var unrelatedCheck = Browxai.Platform.Windows.SafeLogRevealAdapter.ValidateProposedStorageSettingsForApply(
            unrelatedProposed, localState, roamingState, profileDir, baselineSettings: cliBaseline);
        Assert.True(unrelatedCheck.Allowed, unrelatedCheck.ErrorCode);

        // Clean isolated workspace + extensions dir + safe profile name succeed.
        var okProposed = new DaemonSettings
        {
            Version = DaemonSettings.VersionV2,
            Settings = new Dictionary<string, SettingValue>(StringComparer.Ordinal)
            {
                ["storage.workspace"] = SettingValue.FromString(@"C:\Work\browxai-ws"),
                ["storage.extensionsDir"] = SettingValue.FromString(@"C:\Work\browxai-ext"),
                ["storage.defaultProfile"] = SettingValue.FromString("work-profile"),
            },
        };
        var okCheck = Browxai.Platform.Windows.SafeLogRevealAdapter.ValidateProposedStorageSettingsForApply(
            okProposed, localState, roamingState, profileDir);
        Assert.True(okCheck.Allowed, okCheck.ErrorCode);

        // Both SettingsHostBridge and HostCoordinator run Apply-time storage validation right before writing.
        var bridgeCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "SettingsHostBridge.cs")));
        var coordCs = StripComments(File.ReadAllText(Path.Combine(AppDir, "Host", "HostCoordinator.cs")));
        Assert.Contains("ValidateProposedStorageSettingsForApply(", bridgeCs, StringComparison.Ordinal);
        Assert.Contains("ValidateProposedStorageSettingsForApply(", coordCs, StringComparison.Ordinal);
    }

    [Fact]
    public void W3c2ReviewSecurityAndUxInvariantsHoldAcrossAllSixteenPanes()
    {
        // 1. diagnostics.retentionDays enforces upper bound (3650).
        var baseline = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var session = new SettingsEditSession(baseline, DesktopSealVerification.NoAllowsToSeal, isConfigReadOnly: false);
        Assert.False(session.StageSetting("diagnostics.retentionDays", SettingValue.FromInt(3651)).Accepted);
        Assert.True(session.StageSetting("diagnostics.retentionDays", SettingValue.FromInt(3650)).Accepted);
        Assert.True(session.StageSetting("diagnostics.retentionDays", SettingValue.FromInt(0)).Accepted);

        // 2. SettingsHostBridge & HostCoordinator wire real StartupRegistration-backed ServiceRegistered (never HasBundledRuntime or true).
        var bridgeCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "SettingsHostBridge.cs")));
        Assert.DoesNotContain("ServiceRegistered = true", bridgeCs, StringComparison.Ordinal);
        Assert.Contains("ServiceRegistered = startupState == WindowsStartupState.Unknown", bridgeCs, StringComparison.Ordinal);
        Assert.Contains("RepairUserConfigCapabilitiesAsync(", bridgeCs, StringComparison.Ordinal);
        Assert.Contains("OwnerAuthProof? ownerAuthProof", bridgeCs, StringComparison.Ordinal);

        var coordCs = StripComments(File.ReadAllText(Path.Combine(AppDir, "Host", "HostCoordinator.cs")));
        Assert.Contains("RepairUserConfigCapabilitiesForUiAsync", coordCs, StringComparison.Ordinal);
        var svcRegIdx = coordCs.IndexOf("isServiceRegistered:", StringComparison.Ordinal);
        Assert.True(svcRegIdx > 0);
        var svcRegLine = coordCs.Substring(svcRegIdx, Math.Min(180, coordCs.Length - svcRegIdx));
        Assert.DoesNotContain("HasBundledRuntime", svcRegLine, StringComparison.Ordinal);

        // 3. SettingsWindow tracks in-flight busy pane count (including ApplyConfirmationDialog) and guards language switching.
        var winCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "SettingsWindow.xaml.cs")));
        Assert.Contains("_busyPaneCount", winCs, StringComparison.Ordinal);
        Assert.Contains("SetLanguageSwitchEnabled(!IsAnyPaneBusy)", winCs, StringComparison.Ordinal);
        Assert.Contains("if (IsAnyPaneBusy) return;", winCs, StringComparison.Ordinal);
        var applyMethodIdx = winCs.IndexOf("private async Task OpenApplyDialogAsync", StringComparison.Ordinal);
        var nextMethodIdx = winCs.IndexOf("private async Task OpenTpmResetDialogAsync", applyMethodIdx, StringComparison.Ordinal);
        Assert.True(applyMethodIdx > 0 && nextMethodIdx > applyMethodIdx);
        var applyMethodBody = winCs.Substring(applyMethodIdx, nextMethodIdx - applyMethodIdx);
        Assert.Contains("OnPaneBusyChanged(true)", applyMethodBody, StringComparison.Ordinal);
        Assert.Contains("OnPaneBusyChanged(false)", applyMethodBody, StringComparison.Ordinal);

        // 4. GeneralSettingsPane: single-flight guard, consent inside try, startup outside H5 read-only, SetLanguageSwitchEnabled.
        var generalCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "GeneralSettingsPane.xaml.cs")));
        Assert.Contains("_startupToggleInFlight", generalCs, StringComparison.Ordinal);
        Assert.Contains("SetLanguageSwitchEnabled(", generalCs, StringComparison.Ordinal);
        Assert.Contains("windows.settings.general.startup-readonly-note", generalCs, StringComparison.Ordinal);
        var startupMethodIdx = generalCs.IndexOf("HandleStartupToggledAsync(", StringComparison.Ordinal);
        Assert.True(startupMethodIdx > 0);
        var tryIdx = generalCs.IndexOf("try", startupMethodIdx, StringComparison.Ordinal);
        var consentIdx = generalCs.IndexOf("ConfirmUnpackagedStartupConsentAsync", tryIdx, StringComparison.Ordinal);
        Assert.True(tryIdx > 0 && consentIdx > tryIdx, "ConfirmUnpackagedStartupConsentAsync must execute inside try block.");

        // 5. CredentialsPane displays localized "unknown" when EffectiveRecord is null and distinct nativeSecretNames description.
        var credCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "CredentialsPane.xaml.cs")));
        Assert.Contains("windows.settings.credentials.value-unknown", credCs, StringComparison.Ordinal);
        Assert.Contains("windows.settings.credentials.native-names-desc", credCs, StringComparison.Ordinal);

        // 6. PhonesPane uses theme disabled brush (no Opacity hardcode); OverviewPane has no duplicate Apply button;
        //    HealthPane checks IsFallbackRead before showing all-clear; StoragePane clears refused paths.
        var phonesCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "PhonesPane.xaml.cs")));
        Assert.DoesNotContain("Opacity", phonesCs, StringComparison.Ordinal);

        var overviewCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "OverviewPane.xaml.cs")));
        Assert.DoesNotContain("ApplyRequested", overviewCs, StringComparison.Ordinal);

        var healthCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "HealthPane.xaml.cs")));
        Assert.Contains("snapshot.IsFallbackRead", healthCs, StringComparison.Ordinal);
        Assert.Contains("windows.settings.health.fallback-notice", healthCs, StringComparison.Ordinal);

        var storageCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "StoragePane.xaml.cs")));
        Assert.Contains("ClearRefusedInput(", storageCs, StringComparison.Ordinal);

        // 7. All 16 panes set AutomationProperties.Name on their ScrollViewer via ConfigurePaneScrollViewer.
        foreach (var paneCs in Directory.EnumerateFiles(Path.Combine(SettingsDir, "Panes"), "*Pane.xaml.cs"))
        {
            var code = StripComments(File.ReadAllText(paneCs));
            var rel = Path.GetFileName(paneCs);
            Assert.True(
                code.Contains("ConfigurePaneScrollViewer(PaneScrollViewer,", StringComparison.Ordinal),
                $"{rel} must set AutomationProperties.Name on PaneScrollViewer via ConfigurePaneScrollViewer.");
        }
    }

    [Fact]
    public void HighReachBrowserStagesIntoNoPromptListWithRiskWarningOwnerProofAndBuiltInPermabansStayRefused()
    {
        var en = AppStrings.EnglishFallback;
        var esDoc = XDocument.Load(Path.Combine(AppDir, "Strings", "es-ES", "Resources.resw"));
        var esDict = esDoc.Root!.Elements("data")
            .ToDictionary(d => d.Attribute("name")!.Value, d => d.Element("value")!.Value, StringComparer.Ordinal);
        var es = AppStrings.FromReswTable(esDict);

        var runtimeSelf = new WindowsRuntimeSelfIdentity(
            PackageFamilyName: "Example.Browxai_0000000000000",
            PackageRootPath: @"C:\Program Files\WindowsApps\Example.Browxai_1.0.0.0_x64__0000000000000",
            InstallRootPath: @"C:\Apps\BrowxaiUnpackaged");

        const string arcExe = @"path:C:\Program Files\BrowserCompany\Arc\Application\arc.exe";
        const string chromeExe = @"path:C:\Program Files\Google\Chrome\Application\chrome.exe";

        var baseline = new DaemonSettings { Version = DaemonSettings.VersionV2 };
        var session = new SettingsEditSession(baseline, DesktopSealVerification.NoAllowsToSeal, isConfigReadOnly: false);

        // High-reach browser stages cleanly into the no-prompt list behind fresh owner proof.
        var staged = session.StageDesktopAlwaysAllow(
        [
            new DesktopAlwaysAllowEntry(arcExe, "2026-12-11T15:00:00Z", DesktopAllowVia.Settings, TeamId: null),
            new DesktopAlwaysAllowEntry(chromeExe, "2026-12-11T15:00:00Z", DesktopAllowVia.Settings, TeamId: null),
        ]);
        Assert.True(staged.Accepted, staged.ErrorCode);

        var gate = session.EvaluatePendingGate(DoctorFindingPlatform.Windows, runtimeSelf);
        Assert.Null(gate.InvalidCode);
        Assert.Equal(SettingGate.Owner, gate.Gate);
        Assert.True(gate.NeedsOwnerAuthentication);

        var encoded = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(
            session.BuildProposedSettings(), DoctorFindingPlatform.Windows, runtimeSelf);
        Assert.True(encoded.IsSuccess, encoded.Error?.Code);

        // ApplyConfirmationDialog model flags high-reach browser entries with full untruncated canonical IDs.
        var diffs = session.BuildDiffSummary(en, DoctorFindingPlatform.Windows, runtimeSelf);
        var allowDiff = Assert.Single(diffs, d => d.SettingId == "desktop.apps");
        Assert.Equal("Apps that open without asking", allowDiff.Title);
        Assert.True(allowDiff.IsWidening);
        Assert.Equal(SettingGate.Owner, allowDiff.ItemGate);
        Assert.Equal(2, allowDiff.AddedList.Count);
        foreach (var expectedId in new[] { arcExe, chromeExe })
        {
            var line = Assert.Single(allowDiff.AddedList, l => string.Equals(l.CanonicalId, expectedId, StringComparison.Ordinal));
            Assert.True(line.IsDesktopIdentity);
            Assert.True(line.IsHighReach);
            Assert.Equal("browser", line.HighReachCategory);
            Assert.DoesNotContain("...", line.CanonicalId, StringComparison.Ordinal);
        }

        // Plain-language risk warnings in EN and ES name browser risk and no-prompt opening without false prompts-every-time claims.
        var pickerWarnEn = SettingsLocalizationModel.FormatHighReachPickerWarning(en, "Arc", "browser");
        var pickerWarnEs = SettingsLocalizationModel.FormatHighReachPickerWarning(es, "Arc", "browser");
        Assert.Contains("browser", pickerWarnEn, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("signed-in accounts", pickerWarnEn, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("without asking", pickerWarnEn, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("asks you first", pickerWarnEn, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("navegador", pickerWarnEs, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("sin preguntarte", pickerWarnEs, StringComparison.OrdinalIgnoreCase);

        var applyWarnEn = SettingsLocalizationModel.FormatHighReachRiskWarning(en, "chrome.exe", "browser");
        var applyWarnEs = SettingsLocalizationModel.FormatHighReachRiskWarning(es, "chrome.exe", "browser");
        Assert.Contains("signed-in accounts", applyWarnEn, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("tus cuentas", applyWarnEs, StringComparison.OrdinalIgnoreCase);

        // Windows system-settings category maps to system tool without leaking macOS copy.
        var sysWarnEn = SettingsLocalizationModel.FormatHighReachPickerWarning(en, "Task Manager", "system-settings");
        var sysWarnEs = SettingsLocalizationModel.FormatHighReachPickerWarning(es, "Task Manager", "system-settings");
        Assert.Contains("system tool", sysWarnEn, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Mac", sysWarnEn, StringComparison.Ordinal);
        Assert.Contains("app del sistema", sysWarnEs, StringComparison.OrdinalIgnoreCase);

        // ApplyConfirmationDialog and DesktopAppsPane wire high-reach risk warning and no-prompt title/badges.
        var dialogCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "ApplyConfirmationDialog.xaml.cs")));
        Assert.Contains("FormatHighReachRiskWarning", dialogCs, StringComparison.Ordinal);
        var desktopCs = StripComments(File.ReadAllText(Path.Combine(SettingsDir, "Panes", "DesktopAppsPane.xaml.cs")));
        Assert.Contains("windows.settings.title.desktop-apps", desktopCs, StringComparison.Ordinal);
        Assert.Contains("DesktopHighReach.CategoryForWindows", desktopCs, StringComparison.Ordinal);

        // Built-in permabanned apps and Browxai self-app stay refused fail-closed.
        foreach (var forbiddenId in new[]
        {
            @"path:C:\Windows\System32\consent.exe",
            @"path:C:\Apps\BrowxaiUnpackaged\Resources\helpers\browxai-desktop-helper.exe",
            "aumid:Example.Browxai_0000000000000!App",
        })
        {
            var badSession = new SettingsEditSession(baseline, DesktopSealVerification.NoAllowsToSeal, isConfigReadOnly: false);
            Assert.True(badSession.StageDesktopAlwaysAllow(
                [new DesktopAlwaysAllowEntry(forbiddenId, "2026-12-11T15:00:00Z", DesktopAllowVia.Settings, TeamId: null)]).Accepted);
            var badGate = badSession.EvaluatePendingGate(DoctorFindingPlatform.Windows, runtimeSelf);
            Assert.NotNull(badGate.InvalidCode);
            var badEncode = DaemonSettingsWriteModel.EncodeDaemonSettingsV2Only(
                badSession.BuildProposedSettings(), DoctorFindingPlatform.Windows, runtimeSelf);
            Assert.False(badEncode.IsSuccess, $"Expected fail-closed refusal for {forbiddenId}");
        }
    }

    [Fact]
    public void WindowsDesktopAppsCopyUsesNoPromptWordingInEnglishAndSpanishWithZeroContradictions()
    {
        var en = AppStrings.EnglishFallback;
        var esDoc = XDocument.Load(Path.Combine(AppDir, "Strings", "es-ES", "Resources.resw"));
        var esDict = esDoc.Root!.Elements("data")
            .ToDictionary(d => d.Attribute("name")!.Value, d => d.Element("value")!.Value, StringComparer.Ordinal);
        var es = AppStrings.FromReswTable(esDict);

        // List title, intro, picker, toast, approvals, and updates reflect the no-prompt model in EN and ES.
        Assert.Equal("Apps that open without asking", en.Text("windows.settings.title.desktop-apps"));
        Assert.Equal("Apps que se abren sin preguntar", es.Text("windows.settings.title.desktop-apps"));

        var allowSubEn = en.Text("windows.settings.desktop.allow-subtitle");
        var allowSubEs = es.Text("windows.settings.desktop.allow-subtitle");
        Assert.Contains("without asking", allowSubEn, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("still allowed", allowSubEn, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("asks for your approval", allowSubEn, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("sin preguntar", allowSubEs, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("sigue permitida", allowSubEs, StringComparison.OrdinalIgnoreCase);

        var pickerTitleEn = en.Text("windows.settings.picker.title-allow");
        var pickerTitleEs = es.Text("windows.settings.picker.title-allow");
        Assert.Contains("without asking", pickerTitleEn, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("sin preguntar", pickerTitleEs, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("Opens without asking", en.Text("windows.settings.picker.badge-allowed"));
        Assert.Equal("Abre sin preguntar", es.Text("windows.settings.picker.badge-allowed"));

        // Windows updates row honestly states Microsoft Store automatic updates and standalone behavior.
        var updatesEn = en.Text("windows.settings.general.updates-desc");
        var updatesEs = es.Text("windows.settings.general.updates-desc");
        Assert.Contains("Microsoft Store", updatesEn, StringComparison.Ordinal);
        Assert.Contains("Microsoft Store", updatesEs, StringComparison.Ordinal);
        Assert.DoesNotContain("in this build", updatesEn, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("esta compilación", updatesEs, StringComparison.OrdinalIgnoreCase);

        // Passive toast uses the Windows no-prompt key cleanly.
        var toast = Browxai.Platform.Windows.HostStringRenderer.FormatDesktopOpenNotice(en, "Arc");
        Assert.Contains("without asking", toast.Body, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("Always Allowed", toast.Body, StringComparison.OrdinalIgnoreCase);

        var checkedKeys = new[]
        {
            "windows.toast.opened-body",
            "windows.settings.title.desktop-apps",
            "windows.settings.desktop.allow-subtitle",
            "windows.settings.desktop.ax-tree-desc",
            "windows.settings.picker.title-allow",
            "windows.settings.picker.badge-allowed",
            "windows.settings.picker.high-reach-warning",
            "windows.settings.approvals.desktop-desc",
            "windows.settings.tpm-reset.body",
            "windows.settings.seal.always-allow-hidden-banner",
            "windows.settings.err.seal-degraded",
            "windows.settings.widen.allow-app-one",
            "windows.settings.widen.allow-app-many",
            "windows.settings.general.updates-desc",
        };
        foreach (var key in checkedKeys)
        {
            foreach (var text in new[] { en.Text(key), es.Text(key) })
            {
                Assert.DoesNotContain("Always Allowed", text, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("siempre permitidas", text, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("every session open asks you first", text, StringComparison.OrdinalIgnoreCase);
                Assert.DoesNotContain("\u2013", text, StringComparison.Ordinal);
                Assert.DoesNotContain("\u2014", text, StringComparison.Ordinal);
            }
        }
    }
}
