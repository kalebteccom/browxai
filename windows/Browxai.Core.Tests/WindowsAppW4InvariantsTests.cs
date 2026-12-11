#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Xunit;

namespace Browxai.Core.Tests;

/// <summary>
/// RFC 0028 Slice W4 static UI, localization, accessibility, surface, and security
/// invariant tests covering all <c>windows/Browxai.App/Wizard/**</c> XAML/C# files,
/// <c>WizardExamplePromptDialog</c> structural isolation, and <c>HostCoordinator</c>
/// default-on wizard wiring.
/// </summary>
public sealed class WindowsAppW4InvariantsTests
{
    private static string AppDir => Path.Combine(GoldenFixtures.RepoRoot, "windows", "Browxai.App");
    private static string WizardDir => Path.Combine(AppDir, "Wizard");

    private static IReadOnlyList<string> WizardFiles(string extension) =>
        Directory.EnumerateFiles(WizardDir, $"*{extension}", SearchOption.AllDirectories)
            .OrderBy(p => p, StringComparer.OrdinalIgnoreCase)
            .ToList();

    private static string NormalizeLineEndings(string text) =>
        text.Replace("\r\n", "\n", StringComparison.Ordinal).Replace('\r', '\n');

    private static string StripComments(string text) =>
        Regex.Replace(NormalizeLineEndings(text), @"//[^\n]*|/\*[\s\S]*?\*/|<!--[\s\S]*?-->", string.Empty);

    private static string ExtractBraceBalancedBody(string code, int openBraceIndex)
    {
        var depth = 0;
        for (var i = openBraceIndex; i < code.Length; i++)
        {
            if (code[i] == '{') depth++;
            else if (code[i] == '}')
            {
                depth--;
                if (depth == 0) return code.Substring(openBraceIndex, i - openBraceIndex + 1);
            }
        }
        return code.Substring(openBraceIndex);
    }

    [Fact]
    public void WizardWindowAndDialogExistWithFlatSolidSurfacesZeroWebView2AndZeroBackdrop()
    {
        var required = new[]
        {
            "WizardHostBridge.cs",
            "WizardWindow.xaml",
            "WizardWindow.xaml.cs",
            "WizardExamplePromptDialog.xaml",
            "WizardExamplePromptDialog.xaml.cs",
        };
        foreach (var rel in required)
        {
            Assert.True(File.Exists(Path.Combine(WizardDir, rel)), $"Missing W4 file: Wizard/{rel}");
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

        foreach (var file in WizardFiles(".xaml").Concat(WizardFiles(".cs")))
        {
            var code = StripComments(File.ReadAllText(file));
            var name = Path.GetRelativePath(AppDir, file).Replace('\\', '/');
            foreach (var token in forbiddenTokens)
            {
                Assert.DoesNotContain(token, code, StringComparison.OrdinalIgnoreCase);
            }
            if (file.EndsWith(".xaml", StringComparison.OrdinalIgnoreCase))
            {
                Assert.False(hexColorRx.IsMatch(code), $"Hardcoded hex color in {name}.");
            }
        }

        var shellXaml = NormalizeLineEndings(File.ReadAllText(Path.Combine(WizardDir, "WizardWindow.xaml")));
        Assert.Contains("SolidBackgroundFillColorSecondaryBrush", shellXaml, StringComparison.Ordinal);
        var dialogXaml = NormalizeLineEndings(File.ReadAllText(Path.Combine(WizardDir, "WizardExamplePromptDialog.xaml")));
        Assert.Contains("SolidBackgroundFillColorSecondaryBrush", dialogXaml, StringComparison.Ordinal);
    }

    [Fact]
    public void WizardXamlEnforcesZeroHardcodedDisplayLiteralsMin44TapTargetsAndA11yNames()
    {
        var displayAttributes = new HashSet<string>(StringComparer.Ordinal)
        {
            "Text", "Content", "Header", "Title", "PlaceholderText",
            "Message", "PrimaryButtonText", "SecondaryButtonText", "CloseButtonText",
            "Name", "HelpText",
        };
        var interactiveTags = new HashSet<string>(StringComparer.Ordinal)
        {
            "Button", "ToggleSwitch", "AutoSuggestBox", "TextBox", "ComboBox", "CheckBox",
        };

        foreach (var xamlFile in WizardFiles(".xaml"))
        {
            var name = Path.GetRelativePath(AppDir, xamlFile).Replace('\\', '/');
            var doc = XDocument.Load(xamlFile);
            var pairedCsPath = xamlFile + ".cs";
            var pairedCs = File.Exists(pairedCsPath) ? StripComments(File.ReadAllText(pairedCsPath)) : string.Empty;

            var text = NormalizeLineEndings(File.ReadAllText(xamlFile));
            if (text.Contains("<ScrollViewer", StringComparison.Ordinal))
            {
                Assert.DoesNotContain("<ListView", text, StringComparison.Ordinal);
            }

            foreach (var elem in doc.Descendants())
            {
                foreach (var attr in elem.Attributes())
                {
                    if (attr.Name.NamespaceName.Contains("schemas.microsoft.com/winfx/2006/xaml", StringComparison.Ordinal))
                    {
                        continue;
                    }
                    var localName = attr.Name.LocalName;
                    if (!displayAttributes.Contains(localName)
                        && !localName.Equals("AutomationProperties.Name", StringComparison.Ordinal)
                        && !localName.Equals("AutomationProperties.HelpText", StringComparison.Ordinal))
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
                    Assert.False(string.IsNullOrWhiteSpace(xName), $"Interactive <{elem.Name.LocalName}> in {name} must have x:Name.");
                    Assert.True(
                        pairedCs.Contains($"AutomationProperties.SetName({xName},", StringComparison.Ordinal),
                        $"Interactive control {xName} in {name} must set AutomationProperties.Name in code-behind.");
                }
            }
        }
    }

    [Fact]
    public void WizardCodeUsesHostStringRendererTryCatchAsyncVoidAndExampleDialogIsIsolated()
    {
        var rawRenderCall = new Regex(@"\bAppStrings\.Render\s*\(", RegexOptions.CultureInvariant);
        foreach (var csFile in WizardFiles(".cs"))
        {
            var code = StripComments(File.ReadAllText(csFile));
            var rel = Path.GetRelativePath(AppDir, csFile).Replace('\\', '/');
            Assert.False(rawRenderCall.IsMatch(code), $"{rel} must use LocalizedAppStrings/HostStringRenderer.");
            Assert.DoesNotContain("_ = ", code, StringComparison.Ordinal);
            Assert.DoesNotContain("ShellExecute", code, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("Process.Start", code, StringComparison.Ordinal);

            foreach (Match m in Regex.Matches(code, @"\basync\s+void\s+\w+\s*\([^)]*\)\s*\{"))
            {
                var openBrace = m.Index + m.Length - 1;
                var body = ExtractBraceBalancedBody(code, openBrace);
                Assert.True(
                    body.Contains("try", StringComparison.Ordinal) && body.Contains("catch", StringComparison.Ordinal),
                    $"async void handler in {rel} must be wrapped in try/catch.");
            }
        }

        // WizardExamplePromptDialog MUST NEVER touch OperatorPromptFlow, OperatorPipeServer, DaemonSettingsWriter, or OwnerAuthProof.
        var exampleCs = StripComments(File.ReadAllText(Path.Combine(WizardDir, "WizardExamplePromptDialog.xaml.cs")));
        Assert.Contains("WizardExamplePromptSession", exampleCs, StringComparison.Ordinal);
        Assert.DoesNotContain("OperatorPromptFlow", exampleCs, StringComparison.Ordinal);
        Assert.DoesNotContain("OperatorPipeServer", exampleCs, StringComparison.Ordinal);
        Assert.DoesNotContain("DaemonSettingsWriter", exampleCs, StringComparison.Ordinal);
        Assert.DoesNotContain("OwnerAuthProof", exampleCs, StringComparison.Ordinal);
        Assert.DoesNotContain("AlwaysAllowPersistGrant", exampleCs, StringComparison.Ordinal);

        // HostCoordinator wires default-on auto-open + OpenWizard with ZERO new opt-in env flags.
        var coordCode = StripComments(File.ReadAllText(Path.Combine(AppDir, "Host", "HostCoordinator.cs")));
        Assert.Contains("WizardStateModel.ShouldAutoOpenWizard(", coordCode, StringComparison.Ordinal);
        Assert.Contains("OpenOrActivateWizardWindow(", coordCode, StringComparison.Ordinal);
        Assert.Contains("new WizardWindow(", coordCode, StringComparison.Ordinal);
        Assert.DoesNotContain("BROWX_ENABLE_WIZARD", coordCode, StringComparison.Ordinal);
        Assert.DoesNotContain("BROWX_WIZARD", coordCode, StringComparison.Ordinal);
    }
}
