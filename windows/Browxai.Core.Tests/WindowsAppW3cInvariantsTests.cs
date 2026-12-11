#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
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

    private static string StripComments(string text) =>
        Regex.Replace(text, @"//[^\r\n]*|/\*[\s\S]*?\*/|<!--[\s\S]*?-->", string.Empty);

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
            Path.Combine("Panes", "DesktopAppsPane.xaml"),
            Path.Combine("Panes", "DesktopAppsPane.xaml.cs"),
            Path.Combine("Panes", "ApprovalsPane.xaml"),
            Path.Combine("Panes", "ApprovalsPane.xaml.cs"),
            Path.Combine("Panes", "AdvancedPane.xaml"),
            Path.Combine("Panes", "AdvancedPane.xaml.cs"),
        };

        foreach (var rel in requiredFiles)
        {
            Assert.True(File.Exists(Path.Combine(SettingsDir, rel)), $"Missing W3c1 file: Settings/{rel}");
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
        var shellXaml = File.ReadAllText(Path.Combine(SettingsDir, "SettingsWindow.xaml"));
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
        var resetXaml = File.ReadAllText(Path.Combine(SettingsDir, "TpmResetDialog.xaml"));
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
}
