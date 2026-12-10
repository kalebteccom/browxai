#nullable enable

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Xml.Linq;
using Browxai.Core;
using Browxai.Platform.Windows;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class WindowsAppW2dInvariantsTests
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

    private static IEnumerable<string> AppSourceFiles()
    {
        return Directory.EnumerateFiles(AppDir, "*.*", SearchOption.AllDirectories)
            .Where(path =>
            {
                var rel = Path.GetRelativePath(AppDir, path).Replace('\\', '/');
                if (rel.StartsWith("bin/", StringComparison.OrdinalIgnoreCase)
                    || rel.StartsWith("obj/", StringComparison.OrdinalIgnoreCase)
                    || rel.StartsWith("Strings/", StringComparison.OrdinalIgnoreCase))
                {
                    return false;
                }
                return path.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)
                    || path.EndsWith(".xaml", StringComparison.OrdinalIgnoreCase);
            });
    }

    // --- S3: Passive Windows toast XML invariants ---

    [Fact]
    public void PassiveToastXmlBuilderEmitsZeroActionsAndSanitizesUntrustedPayloads()
    {
        var malicious = new PassiveToastNotice(
            Title: "\u202EBrowxai <script>\u001b[31m\r\nAlert",
            Body: "Opened \u2066\"Calc & Note\"\u0007\n<action content=\"Allow\"/>",
            ClickAction: ToastClickAction.OpenSettings);

        var xml = PassiveToastXmlBuilder.BuildXml(malicious);

        Assert.True(PassiveToastXmlBuilder.ValidatePassiveToastXml(xml));
        Assert.DoesNotContain("<actions", xml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("<action", xml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("<input", xml, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("\u202E", xml, StringComparison.Ordinal);
        Assert.DoesNotContain("\u2066", xml, StringComparison.Ordinal);
        Assert.DoesNotContain("\u001b", xml, StringComparison.Ordinal);
        Assert.Contains($"launch=\"{PassiveToastXmlBuilder.LaunchOpenSettings}\"", xml, StringComparison.Ordinal);

        var doc = XDocument.Parse(xml);
        Assert.Empty(doc.Descendants("actions"));
        Assert.Empty(doc.Descendants("action"));
        Assert.Empty(doc.Descendants("input"));

        // Verify passive click argument parsing fails closed on any unexpected value.
        Assert.Equal(ToastClickAction.OpenSettings, PassiveToastXmlBuilder.ParseLaunchArgument(PassiveToastXmlBuilder.LaunchOpenSettings));
        Assert.Equal(ToastClickAction.FocusApprovalWindow, PassiveToastXmlBuilder.ParseLaunchArgument(PassiveToastXmlBuilder.LaunchFocusApproval));
        Assert.Equal(ToastClickAction.None, PassiveToastXmlBuilder.ParseLaunchArgument(PassiveToastXmlBuilder.LaunchNone));
        Assert.Equal(ToastClickAction.None, PassiveToastXmlBuilder.ParseLaunchArgument("action=approve"));
        Assert.Equal(ToastClickAction.None, PassiveToastXmlBuilder.ParseLaunchArgument("action=allow"));
        Assert.Equal(ToastClickAction.None, PassiveToastXmlBuilder.ParseLaunchArgument(null));
    }

    [Fact]
    public void PassiveToastXmlValidatorRejectsActionButtonsAndDtd()
    {
        const string withAllowButton =
            "<toast launch=\"action=focus-approval\"><visual><binding template=\"ToastGeneric\"><text>Hi</text></binding></visual>" +
            "<actions><action content=\"Allow\" arguments=\"approve\"/></actions></toast>";
        Assert.False(PassiveToastXmlBuilder.ValidatePassiveToastXml(withAllowButton));

        const string withApproveLaunch =
            "<toast launch=\"action=approve\"><visual><binding template=\"ToastGeneric\"><text>Hi</text></binding></visual></toast>";
        Assert.False(PassiveToastXmlBuilder.ValidatePassiveToastXml(withApproveLaunch));

        const string withDtd =
            "<!DOCTYPE toast [<!ENTITY x \"y\">]><toast launch=\"action=none\"><visual><binding template=\"ToastGeneric\"><text>Hi</text></binding></visual></toast>";
        Assert.False(PassiveToastXmlBuilder.ValidatePassiveToastXml(withDtd));
    }

    // --- S11: Zero WebView2 anywhere in Browxai.App ---

    [Fact]
    public void BrowxaiAppHasZeroWebView2ReferencesOrUsage()
    {
        var csprojPath = Path.Combine(AppDir, "Browxai.App.csproj");
        var csprojDoc = XDocument.Load(csprojPath);
        var pkgRefs = csprojDoc.Descendants("PackageReference")
            .Select(e => e.Attribute("Include")?.Value ?? string.Empty)
            .ToList();

        Assert.DoesNotContain(pkgRefs, id => id.Contains("WebView2", StringComparison.OrdinalIgnoreCase));

        foreach (var file in AppSourceFiles())
        {
            var content = File.ReadAllText(file);
            // Strip comments so explanatory S11 docstrings do not trigger false positives; enforce zero code/XAML references.
            var withoutComments = Regex.Replace(content, @"//[^\r\n]*|/\*[\s\S]*?\*/|<!--[\s\S]*?-->", string.Empty);
            Assert.DoesNotContain("WebView2", withoutComments, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain("CoreWebView2", withoutComments, StringComparison.OrdinalIgnoreCase);
        }
    }

    // --- S12: Zero elevation (asInvoker) and PerMonitorV2 DPI manifest ---

    [Fact]
    public void AppManifestDeclaresAsInvokerZeroElevationAndPerMonitorV2Dpi()
    {
        var manifestPath = Path.Combine(AppDir, "app.manifest");
        Assert.True(File.Exists(manifestPath), "app.manifest must exist.");

        var doc = XDocument.Load(manifestPath);
        var execLevel = doc.Descendants().SingleOrDefault(e => e.Name.LocalName == "requestedExecutionLevel");
        Assert.NotNull(execLevel);
        Assert.Equal("asInvoker", execLevel!.Attribute("level")?.Value);
        Assert.Equal("false", execLevel.Attribute("uiAccess")?.Value);

        var raw = File.ReadAllText(manifestPath);
        Assert.DoesNotContain("requireAdministrator", raw, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("highestAvailable", raw, StringComparison.OrdinalIgnoreCase);

        var dpiAwareness = doc.Descendants().SingleOrDefault(e => e.Name.LocalName == "dpiAwareness");
        Assert.NotNull(dpiAwareness);
        Assert.Equal("PerMonitorV2", dpiAwareness!.Value.Trim());
    }

    // --- S2: 100% HostStringRenderer discipline (zero raw AppStrings.Render calls in Browxai.App) ---

    [Fact]
    public void BrowxaiAppNeverCallsAppStringsRenderDirectly()
    {
        var rawRenderCall = new Regex(@"\bAppStrings\.Render\s*\(", RegexOptions.CultureInvariant);
        foreach (var file in AppSourceFiles().Where(f => f.EndsWith(".cs", StringComparison.OrdinalIgnoreCase)))
        {
            var content = File.ReadAllText(file);
            var withoutComments = Regex.Replace(content, @"//[^\r\n]*|/\*[\s\S]*?\*/", string.Empty);
            Assert.False(
                rawRenderCall.IsMatch(withoutComments),
                $"{Path.GetFileName(file)} must route parameterized string rendering through HostStringRenderer, never AppStrings.Render directly.");
        }
    }

    // --- S1: Deny default, Always Allow unchecked/unfocused, PasswordBox for secrets ---

    [Fact]
    public void ApprovalAndHumanModalsEnforceDenyDefaultAlwaysAllowUncheckedAndSecretMasking()
    {
        var approvalXaml = File.ReadAllText(Path.Combine(AppDir, "Prompts", "ApprovalPromptWindow.xaml"));
        var approvalCs = File.ReadAllText(Path.Combine(AppDir, "Prompts", "ApprovalPromptWindow.xaml.cs"));
        var humanXaml = File.ReadAllText(Path.Combine(AppDir, "Prompts", "AwaitHumanWindow.xaml"));
        var humanCs = File.ReadAllText(Path.Combine(AppDir, "Prompts", "AwaitHumanWindow.xaml.cs"));

        // S1: Deny button precedes Allow button and receives initial focus.
        var denyIdx = approvalXaml.IndexOf("x:Name=\"DenyButton\"", StringComparison.Ordinal);
        var allowIdx = approvalXaml.IndexOf("x:Name=\"AllowButton\"", StringComparison.Ordinal);
        Assert.True(denyIdx > 0 && allowIdx > denyIdx, "DenyButton must precede AllowButton in ApprovalPromptWindow.xaml.");
        Assert.Contains("IsChecked=\"False\"", approvalXaml, StringComparison.Ordinal);
        Assert.Contains("DenyButton.Focus(FocusState.Programmatic)", approvalCs, StringComparison.Ordinal);
        Assert.Contains("PromptPress.Escape", approvalCs, StringComparison.Ordinal);
        Assert.Contains("content.AlwaysAllowCheckedByDefault", approvalCs, StringComparison.Ordinal);
        Assert.Contains("presenter.IsAlwaysOnTop = false;", approvalCs, StringComparison.Ordinal);

        // S1/Secret isolation: AwaitHumanWindow masks secrets in PasswordBox and clears buffer on close.
        Assert.Contains("<PasswordBox", humanXaml, StringComparison.Ordinal);
        Assert.Contains("PasswordRevealMode=\"Hidden\"", humanXaml, StringComparison.Ordinal);
        Assert.Contains("SecretInputBox.Password = string.Empty;", humanCs, StringComparison.Ordinal);
    }

    // --- S14 & S15: Deactivation-first flyout, zero WH_MOUSE_LL, non-truncating footer ---

    [Fact]
    public void TrayFlyoutEnforcesDeactivationFirstZeroMouseHookAndNonTruncatingFooter()
    {
        var flyoutXaml = File.ReadAllText(Path.Combine(AppDir, "Tray", "TrayFlyoutWindow.xaml"));
        var flyoutCs = File.ReadAllText(Path.Combine(AppDir, "Tray", "TrayFlyoutWindow.xaml.cs"));
        var trayHostCs = File.ReadAllText(Path.Combine(AppDir, "Tray", "TrayIconHost.cs"));

        // Non-truncating version footer (FooterAllowsTruncation == false).
        Assert.Contains("x:Name=\"FooterVersionText\"", flyoutXaml, StringComparison.Ordinal);
        Assert.Contains("TextTrimming=\"None\"", flyoutXaml, StringComparison.Ordinal);
        Assert.Contains("TextWrapping=\"Wrap\"", flyoutXaml, StringComparison.Ordinal);
        Assert.Contains("TextTrimming.None", flyoutCs, StringComparison.Ordinal);

        // Deactivation-first with UseMouseDismissHook strictly false and zero global input hooks.
        Assert.Contains("new(useMouseDismissHook: false)", flyoutCs, StringComparison.Ordinal);
        Assert.Contains("WindowActivationState.Deactivated", flyoutCs, StringComparison.Ordinal);
        Assert.Contains("presenter.IsAlwaysOnTop = _visibility.AllowTopmost;", flyoutCs, StringComparison.Ordinal);

        foreach (var file in AppSourceFiles())
        {
            var code = Regex.Replace(File.ReadAllText(file), @"//[^\r\n]*|/\*[\s\S]*?\*/|<!--[\s\S]*?-->", string.Empty);
            Assert.DoesNotContain("SetWindowsHookEx", code, StringComparison.Ordinal);
            Assert.DoesNotContain("WH_MOUSE_LL", code, StringComparison.Ordinal);
        }

        // Native Win32 tray icon & right-click fallback menu + NIM_DELETE cleanup.
        Assert.Contains("Shell_NotifyIconW", trayHostCs, StringComparison.Ordinal);
        Assert.Contains("CreatePopupMenu", trayHostCs, StringComparison.Ordinal);
        Assert.Contains("TrackPopupMenuEx", trayHostCs, StringComparison.Ordinal);
        Assert.Contains("NimDelete", trayHostCs, StringComparison.Ordinal);
    }

    // --- S4: HWND passed directly into WindowsOwnerAuthenticator ---

    [Fact]
    public void HostCoordinatorPassesRealWindowHandleToOwnerAuthenticator()
    {
        var coordCs = File.ReadAllText(Path.Combine(AppDir, "Host", "HostCoordinator.cs"));
        Assert.Contains("AuthenticateForOwnerProof(", coordCs, StringComparison.Ordinal);
        Assert.Contains("modal.WindowHandle", coordCs, StringComparison.Ordinal);
        Assert.Contains("_flyoutWindow?.WindowHandle", coordCs, StringComparison.Ordinal);
        Assert.Contains("BeginModalPrompt()", coordCs, StringComparison.Ordinal);
        Assert.Contains("SingleInstanceGuard.Acquire()", coordCs, StringComparison.Ordinal);
        Assert.Contains("IsRefusedForeignOwner", coordCs, StringComparison.Ordinal);
    }

    // --- Dependency pinning, packages.lock.json, and nuget.config ---

    [Fact]
    public void BrowxaiAppPinsExactNuGetVersionsWithLockFileAndNugetOrgMapping()
    {
        var csprojPath = Path.Combine(AppDir, "Browxai.App.csproj");
        var doc = XDocument.Load(csprojPath);

        Assert.Equal("true", doc.Descendants("RestorePackagesWithLockFile").SingleOrDefault()?.Value);
        Assert.Equal("true", doc.Descendants("TreatWarningsAsErrors").SingleOrDefault()?.Value);
        Assert.Equal("true", doc.Descendants("UseWinUI").SingleOrDefault()?.Value);
        Assert.Equal("None", doc.Descendants("WindowsPackageType").SingleOrDefault()?.Value);

        var pkgRefs = doc.Descendants("PackageReference").ToList();
        Assert.NotEmpty(pkgRefs);
        var exactPinRegex = new Regex(@"^\[\d+\.\d+\.\d+(?:\.\d+)?\]$", RegexOptions.CultureInvariant);
        foreach (var pkg in pkgRefs)
        {
            var id = pkg.Attribute("Include")?.Value ?? "(missing)";
            var ver = pkg.Attribute("Version")?.Value ?? string.Empty;
            Assert.Matches(exactPinRegex, ver);
            Assert.DoesNotContain("*", ver, StringComparison.Ordinal);
            Assert.False(string.IsNullOrWhiteSpace(id));
        }

        var lockPath = Path.Combine(AppDir, "packages.lock.json");
        Assert.True(File.Exists(lockPath), "windows/Browxai.App/packages.lock.json must be checked in.");
        using var lockDoc = JsonDocument.Parse(File.ReadAllText(lockPath));
        Assert.Equal(1, lockDoc.RootElement.GetProperty("version").GetInt32());

        var nugetCfg = XDocument.Load(Path.Combine(RepoRoot, "windows", "nuget.config"));
        var sources = nugetCfg.Descendants("packageSources").Descendants("add")
            .Select(e => e.Attribute("value")?.Value)
            .ToList();
        Assert.Single(sources);
        Assert.Equal("https://api.nuget.org/v3/index.json", sources[0]);
    }

    // --- S18: Repository hygiene inside windows/Browxai.App/ ---

    [Fact]
    public void BrowxaiAppSatisfiesS18HygieneRules()
    {
        var filesToScan = AppSourceFiles()
            .Append(Path.Combine(AppDir, "Browxai.App.csproj"))
            .Append(Path.Combine(AppDir, "app.manifest"));

        var bannedPhrase = "rather " + "than";
        var bannedStorePub = "8wekyb3" + "d8bbwe";
        var bannedHomePrefix = "/" + "Users/";

        foreach (var file in filesToScan)
        {
            var text = File.ReadAllText(file);
            Assert.DoesNotContain("\u2013", text, StringComparison.Ordinal);
            Assert.DoesNotContain("\u2014", text, StringComparison.Ordinal);
            Assert.DoesNotContain(bannedPhrase, text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(bannedStorePub, text, StringComparison.OrdinalIgnoreCase);
            Assert.DoesNotContain(bannedHomePrefix, text, StringComparison.Ordinal);
            Assert.DoesNotContain(".pfx", text, StringComparison.OrdinalIgnoreCase);
        }
    }
}
