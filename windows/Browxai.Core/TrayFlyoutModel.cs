#nullable enable

using System;
using System.Collections.Generic;
using System.Text.RegularExpressions;

namespace Browxai.Core;

public enum TrayIconStatus
{
    /// <summary>Neutral dot during first run or initial status probe.</summary>
    Neutral,

    /// <summary>Green dot: daemon running and healthy.</summary>
    Active,

    /// <summary>Amber dot: running or needs user attention (helper paused/unreachable, startup disabled, seal issue).</summary>
    Warning,

    /// <summary>Red dot: daemon stopped or failed.</summary>
    Stopped,
}

public enum DaemonRuntimeStatus
{
    Running,
    Stopped,
    Error,
    Unknown,
}

public sealed record DaemonRuntimeState(
    DaemonRuntimeStatus Status,
    int? Pid = null,
    string? Detail = null)
{
    public static DaemonRuntimeState Running(int? pid = null) => new(DaemonRuntimeStatus.Running, Pid: pid);
    public static readonly DaemonRuntimeState Stopped = new(DaemonRuntimeStatus.Stopped);
    public static DaemonRuntimeState Error(string detail) => new(DaemonRuntimeStatus.Error, Detail: detail);
    public static DaemonRuntimeState Unknown(string detail) => new(DaemonRuntimeStatus.Unknown, Detail: detail);
}

public enum DesktopHelperStatus
{
    Running,
    Paused,
    Off,
    Unreachable,
}

public sealed record DesktopHelperRuntimeState(
    DesktopHelperStatus Status,
    string? Version = null,
    string? Reason = null)
{
    public static DesktopHelperRuntimeState Running(string version) => new(DesktopHelperStatus.Running, Version: version);
    public static DesktopHelperRuntimeState Paused(string version) => new(DesktopHelperStatus.Paused, Version: version);
    public static readonly DesktopHelperRuntimeState Off = new(DesktopHelperStatus.Off);
    public static DesktopHelperRuntimeState Unreachable(string reason) => new(DesktopHelperStatus.Unreachable, Reason: reason);

    public bool IsStoppable => Status is DesktopHelperStatus.Running or DesktopHelperStatus.Paused;
}

public enum TrayPendingAction
{
    StartDaemon,
    StopDaemon,
    StartDesktopHelper,
    StopDesktopHelper,
    ToggleStartup,
}

public enum TrayActionKind
{
    None,
    StartDaemon,
    StopDaemon,
    StartDesktopHelper,
    StopDesktopHelper,
    EnableStartup,
    DisableStartup,
    OpenWindowsStartupSettings,
    OpenWizard,
    OpenBrowxai,
    Quit,
}

public sealed record TrayActionFeedback(
    string Message,
    string? ActionTitle = null,
    TrayActionKind Action = TrayActionKind.None,
    string? SettingsUri = null);

public enum TrayRowVisualState
{
    Ok,
    Warning,
    Off,
    Unknown,
}

public enum TrayRowControlKind
{
    None,
    Button,
    Toggle,
}

public sealed record TrayFlyoutRow(
    string Title,
    string Detail,
    TrayRowVisualState State,
    string? ActionTitle,
    TrayActionKind Action,
    bool ActionEnabled,
    TrayRowControlKind ControlKind = TrayRowControlKind.Button,
    bool ToggleIsOn = false,
    string? SettingsUri = null);

public sealed record NativeContextMenuItem(
    string Label,
    TrayActionKind Action,
    bool Enabled = true,
    bool IsSeparatorBefore = false);

public sealed record TrayStatusSnapshot(
    DaemonRuntimeState Daemon,
    DesktopHelperRuntimeState Helper,
    StartupRegistrationMode StartupMode,
    WindowsStartupState StartupState,
    string AppVersion,
    string ReleaseChannel = "store",
    string? NodeVersion = null,
    bool FirstRunCompleted = true,
    int FirstRunCurrentStep = 1,
    int FirstRunTotalSteps = 5,
    string? SealKeyStrength = null,
    string? SealFailureCode = null,
    bool ConfigReadOnly = false,
    string? StartupUnknownDetail = null);

public sealed record TrayFlyoutViewModel(
    TrayIconStatus IconStatus,
    string Headline,
    string Subline,
    bool ServiceOn,
    TrayActionKind ServiceToggleAction,
    bool ServiceToggleEnabled,
    IReadOnlyList<TrayFlyoutRow> Rows,
    string? FinishSetupLine,
    TrayActionKind FinishSetupAction,
    string? Feedback,
    string? FeedbackActionTitle,
    TrayActionKind FeedbackAction,
    string? FeedbackSettingsUri,
    string OpenButtonTitle,
    string QuitButtonTitle,
    string FooterVersionText,
    string FooterTooltipText,
    int MinimumFooterWidthDip)
{
    /// <summary>S14 invariant: version footer string never truncates with ellipsis.</summary>
    public bool FooterAllowsTruncation => false;
}

public readonly record struct ScreenRect(int Left, int Top, int Width, int Height)
{
    public int Right => Left + Width;
    public int Bottom => Top + Height;
    public int CenterX => Left + (Width / 2);
    public int CenterY => Top + (Height / 2);

    public bool Contains(int x, int y) =>
        x >= Left && x < Right && y >= Top && y < Bottom;
}

public enum TaskbarEdge
{
    AutoDetect,
    Bottom,
    Top,
    Left,
    Right,
}

/// <summary>
/// Pure visibility, deactivation-first dismissal, modal handoff, and optional
/// mouse-down hook lifecycle controller for the Windows tray flyout
/// (RFC 0028 sections 6.1, 6.2; S14, S15).
/// </summary>
public sealed class TrayFlyoutVisibilityController
{
    /// <summary>
    /// S15 default: false (deactivation-first with zero global hooks).
    /// May only be set true if live Windows 11 QA proves deactivation misses a case.
    /// </summary>
    public bool UseMouseDismissHook { get; }

    public bool IsVisible { get; private set; }
    public bool IsModalActive { get; private set; }

    /// <summary>S14 invariant: flyout never uses persistent HWND_TOPMOST above system/approval dialogs.</summary>
    public bool AllowTopmost => false;

    /// <summary>
    /// S15 invariant: any optional WH_MOUSE_LL hook is installed strictly while the
    /// flyout is visible and no modal dialog is active; zero hooks remain while idle.
    /// </summary>
    public bool IsMouseHookInstalled => UseMouseDismissHook && IsVisible && !IsModalActive;

    public TrayFlyoutVisibilityController(bool useMouseDismissHook = false)
    {
        UseMouseDismissHook = useMouseDismissHook;
    }

    public bool OnTrayIconLeftClick()
    {
        if (IsModalActive)
        {
            IsVisible = false;
            return false;
        }
        IsVisible = !IsVisible;
        return IsVisible;
    }

    public void OnDeactivated()
    {
        IsVisible = false;
    }

    public bool OnEscapePressed()
    {
        if (!IsVisible)
        {
            return false;
        }
        IsVisible = false;
        return true;
    }

    public void OnOtherWindowActivated()
    {
        IsVisible = false;
    }

    /// <summary>
    /// S14 invariant: close the tray flyout cleanly before presenting an approval
    /// prompt, Windows Hello sheet, or UAC dialog so the flyout never covers it.
    /// </summary>
    public void OnModalPresenting()
    {
        IsModalActive = true;
        IsVisible = false;
    }

    public void OnModalClosed()
    {
        IsModalActive = false;
    }

    /// <summary>S15 invariant: guaranteed unhook on crash or process exit.</summary>
    public void OnCrashOrExit()
    {
        IsVisible = false;
        IsModalActive = false;
    }

    /// <summary>
    /// Evaluate whether an outside input event should dismiss the flyout.
    /// S15 invariant: captures mouse-down events only (never keyboard events),
    /// ignores events while hidden/modal, and ignores clicks inside flyout or tray anchor.
    /// </summary>
    public bool ShouldDismissOnOutsideInput(
        bool isMouseDown,
        int screenX,
        int screenY,
        ScreenRect flyoutBounds,
        ScreenRect? trayAnchorBounds)
    {
        if (!isMouseDown || !IsVisible || IsModalActive)
        {
            return false;
        }
        if (flyoutBounds.Contains(screenX, screenY))
        {
            return false;
        }
        if (trayAnchorBounds is { } anchor && anchor.Contains(screenX, screenY))
        {
            return false;
        }
        return true;
    }
}

/// <summary>
/// Pure Windows tray flyout state machine, icon status resolver, native fallback
/// context menu builder, DPI-scaled anchor calculator, and non-truncating footer
/// formatter (RFC 0028 sections 6.1, 6.2; S14, S15; RFC 0016 G13).
/// </summary>
public static class TrayFlyoutModel
{
    public const int DefaultFlyoutWidthDip = 360;
    public const int DefaultHorizontalInsetDip = 16;
    public const int DefaultCornerRadiusDip = 8;
    public const int DefaultAnchorGapDip = 8;
    public const int DefaultWorkAreaMarginDip = 8;
    public const int ApproxCharWidthDip = 7;
    public const int FooterPaddingDip = 16;

    private static readonly Regex SecretUrlPattern = new(
        @"\b[a-zA-Z][a-zA-Z0-9+.-]*://[^\s""'<>]+",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly Regex SecretAuthHeaderPattern = new(
        @"\b(?:authorization\s*[:=]\s*(?:bearer|basic|token)\s+[^\s,;]+|(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,})",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly Regex SecretKeyValuePattern = new(
        @"\b(?:token|secret|password|passwd|pwd|api[_-]?key|access[_-]?key|private[_-]?key|cookie|session[_-]?id)\s*[:=]\s*[^\s,;""']+",
        RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly Regex SecretJwtPattern = new(
        @"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?\b",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    private static readonly Regex SecretHexOrHighEntropyPattern = new(
        @"\b(?:[0-9a-fA-F]{24,}|[A-Za-z0-9+/_=-]{32,})\b",
        RegexOptions.CultureInvariant | RegexOptions.Compiled);

    /// <summary>
    /// Sanitize an untrusted status detail, error reason, or feedback string for display
    /// in the tray flyout and tooltip: strips bidi/control/escape characters and masks
    /// secret-shaped tokens, credentials, authorization headers, JWTs, and URL query/userinfo
    /// components so secrets never leak into tray UI text.
    /// </summary>
    public static string SanitizeSafeStatusDetail(string? raw, int maxChars)
    {
        if (string.IsNullOrWhiteSpace(raw) || maxChars <= 0)
        {
            return "";
        }

        // Clean bidi/control/escapes over a generous prefix before masking so long
        // secret tokens at the start are caught cleanly before final truncation.
        var cleaned = OperatorPromptModel.SanitizeOneLine(raw, Math.Max(maxChars * 4, 256));
        if (string.IsNullOrEmpty(cleaned))
        {
            return "";
        }

        var masked = SecretUrlPattern.Replace(cleaned, match => MaskUrlToken(match.Value));
        masked = SecretAuthHeaderPattern.Replace(masked, "[redacted]");
        masked = SecretJwtPattern.Replace(masked, "[redacted]");
        masked = SecretKeyValuePattern.Replace(masked, "[redacted]");
        masked = SecretHexOrHighEntropyPattern.Replace(masked, "[redacted]");
        return OperatorPromptModel.SanitizeOneLine(masked, maxChars);
    }

    private static string MaskUrlToken(string rawUrl)
    {
        if (Uri.TryCreate(rawUrl, UriKind.Absolute, out var uri)
            && !string.IsNullOrEmpty(uri.Scheme)
            && !string.IsNullOrEmpty(uri.Host))
        {
            var hasSensitive = !string.IsNullOrEmpty(uri.UserInfo)
                || !string.IsNullOrEmpty(uri.Query)
                || !string.IsNullOrEmpty(uri.Fragment);
            if (!hasSensitive)
            {
                return rawUrl;
            }
            var port = uri.IsDefaultPort ? "" : $":{uri.Port}";
            return $"{uri.Scheme}://{uri.Host}{port}{uri.AbsolutePath}[redacted]";
        }
        return "[redacted]";
    }

    public static TrayIconStatus ComputeIconStatus(TrayStatusSnapshot snapshot)
    {
        if (!snapshot.FirstRunCompleted)
        {
            return TrayIconStatus.Neutral;
        }

        if (snapshot.Daemon.Status is DaemonRuntimeStatus.Stopped or DaemonRuntimeStatus.Error)
        {
            return TrayIconStatus.Stopped;
        }

        if (snapshot.Daemon.Status == DaemonRuntimeStatus.Unknown)
        {
            return TrayIconStatus.Warning;
        }

        if (snapshot.Helper.Status is DesktopHelperStatus.Paused or DesktopHelperStatus.Unreachable)
        {
            return TrayIconStatus.Warning;
        }

        if (!string.IsNullOrWhiteSpace(snapshot.SealFailureCode))
        {
            return TrayIconStatus.Warning;
        }

        if (snapshot.StartupState == WindowsStartupState.DisabledByUser)
        {
            return TrayIconStatus.Warning;
        }

        return TrayIconStatus.Active;
    }

    public static TrayFlyoutViewModel BuildFlyoutModel(
        TrayStatusSnapshot snapshot,
        TrayPendingAction? pendingAction = null,
        TrayActionFeedback? feedback = null,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var busy = pendingAction.HasValue;
        var iconStatus = ComputeIconStatus(snapshot);

        var (headline, subline) = ResolveHeader(snapshot, iconStatus, s);

        string? finishSetupLine = null;
        var finishSetupAction = TrayActionKind.None;
        if (!snapshot.FirstRunCompleted)
        {
            var total = Math.Max(1, snapshot.FirstRunTotalSteps);
            var step = Math.Clamp(snapshot.FirstRunCurrentStep, 1, total);
            finishSetupLine = s.Text(
                "tray.action.finish-setup",
                new Dictionary<string, string>(StringComparer.Ordinal)
                {
                    ["step"] = step.ToString(),
                    ["total"] = total.ToString(),
                });
            finishSetupAction = TrayActionKind.OpenWizard;
        }

        var serviceOn = snapshot.Daemon.Status == DaemonRuntimeStatus.Running;
        var serviceToggleAction = serviceOn ? TrayActionKind.StopDaemon : TrayActionKind.StartDaemon;

        var rows = new List<TrayFlyoutRow>
        {
            BuildDaemonRow(snapshot.Daemon, s),
            BuildHelperRow(snapshot.Helper, pendingAction, busy, s),
            BuildStartupRow(snapshot, busy, s),
        };

        var footerVersion = FormatFooterVersion(snapshot.AppVersion);
        var minFooterWidth = ComputeFooterMinimumWidthDip(footerVersion);
        var footerTooltip = FormatFooterTooltip(snapshot);

        var sanitizedFeedback = SanitizeSafeStatusDetail(feedback?.Message, 160);
        var feedbackText = string.IsNullOrEmpty(sanitizedFeedback) ? null : sanitizedFeedback;
        var feedbackBtn = feedbackText is null ? null : feedback?.ActionTitle;

        return new TrayFlyoutViewModel(
            IconStatus: iconStatus,
            Headline: headline,
            Subline: subline,
            ServiceOn: serviceOn,
            ServiceToggleAction: serviceToggleAction,
            ServiceToggleEnabled: !busy,
            Rows: rows,
            FinishSetupLine: finishSetupLine,
            FinishSetupAction: finishSetupAction,
            Feedback: feedbackText,
            FeedbackActionTitle: feedbackBtn,
            FeedbackAction: feedbackBtn is null ? TrayActionKind.None : feedback?.Action ?? TrayActionKind.None,
            FeedbackSettingsUri: feedbackBtn is null ? null : feedback?.SettingsUri,
            OpenButtonTitle: s.Text("popover.footer.open"),
            QuitButtonTitle: s.Text("popover.footer.quit"),
            FooterVersionText: footerVersion,
            FooterTooltipText: footerTooltip,
            MinimumFooterWidthDip: minFooterWidth);
    }

    public static TrayFlyoutViewModel BuildLoadingModel(string appVersion = "0.0.0", AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var footerVersion = FormatFooterVersion(appVersion);
        return new TrayFlyoutViewModel(
            IconStatus: TrayIconStatus.Neutral,
            Headline: s.Text("tray.status.checking"),
            Subline: s.Text("tray.status.reading"),
            ServiceOn: false,
            ServiceToggleAction: TrayActionKind.None,
            ServiceToggleEnabled: false,
            Rows: [],
            FinishSetupLine: null,
            FinishSetupAction: TrayActionKind.None,
            Feedback: null,
            FeedbackActionTitle: null,
            FeedbackAction: TrayActionKind.None,
            FeedbackSettingsUri: null,
            OpenButtonTitle: s.Text("popover.footer.open"),
            QuitButtonTitle: s.Text("popover.footer.quit"),
            FooterVersionText: footerVersion,
            FooterTooltipText: footerVersion,
            MinimumFooterWidthDip: ComputeFooterMinimumWidthDip(footerVersion));
    }

    /// <summary>
    /// Build the crisp native right-click fallback context menu (RFC 0028 section 6.1, S14).
    /// Always gives immediate access to Start/Stop Service, Open Browxai, Stop Desktop Helper
    /// when active (RFC 0016 G13), and Quit Browxai.
    /// </summary>
    public static IReadOnlyList<NativeContextMenuItem> BuildNativeContextMenu(
        TrayStatusSnapshot snapshot,
        TrayPendingAction? pendingAction = null,
        AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var busy = pendingAction.HasValue;
        var serviceRunning = snapshot.Daemon.Status == DaemonRuntimeStatus.Running;
        var items = new List<NativeContextMenuItem>
        {
            serviceRunning
                ? new NativeContextMenuItem(s.Text("tray.action.stop-service"), TrayActionKind.StopDaemon, Enabled: !busy)
                : new NativeContextMenuItem(s.Text("tray.action.start-service"), TrayActionKind.StartDaemon, Enabled: !busy),
            new NativeContextMenuItem(s.Text("popover.footer.open"), TrayActionKind.OpenBrowxai, Enabled: true),
            new NativeContextMenuItem(s.Text("tray.action.open-wizard"), TrayActionKind.OpenWizard, Enabled: true),
        };

        if (snapshot.Helper.IsStoppable)
        {
            items.Add(new NativeContextMenuItem(
                s.Text("tray.action.stop-helper"),
                TrayActionKind.StopDesktopHelper,
                Enabled: !busy,
                IsSeparatorBefore: true));
        }

        items.Add(new NativeContextMenuItem(
            s.Text("tray.action.quit-app"),
            TrayActionKind.Quit,
            Enabled: true,
            IsSeparatorBefore: true));

        return items;
    }

    public static string FormatFooterVersion(string? appVersion)
    {
        var clean = OperatorPromptModel.SanitizeOneLine(appVersion, 40);
        if (string.IsNullOrEmpty(clean))
        {
            return "Browxai";
        }
        var prefixed = clean.StartsWith("v", StringComparison.OrdinalIgnoreCase)
            ? clean[1..]
            : clean;
        return $"Browxai v{prefixed}";
    }

    public static int ComputeFooterMinimumWidthDip(string footerVersionText)
    {
        var len = Math.Max(8, footerVersionText.Length);
        return (len * ApproxCharWidthDip) + FooterPaddingDip;
    }

    public static string FormatFooterTooltip(TrayStatusSnapshot snapshot)
    {
        var lines = new List<string>
        {
            FormatFooterVersion(snapshot.AppVersion),
        };

        var channel = SanitizeSafeStatusDetail(snapshot.ReleaseChannel, 32);
        if (!string.IsNullOrEmpty(channel))
        {
            lines.Add($"Channel: {channel}");
        }

        var node = SanitizeSafeStatusDetail(snapshot.NodeVersion, 32);
        if (!string.IsNullOrEmpty(node))
        {
            lines.Add($"Bundled Node: {node}");
        }

        var daemonStatus = snapshot.Daemon.Status switch
        {
            DaemonRuntimeStatus.Running => snapshot.Daemon.Pid is { } pid ? $"Running (PID {pid})" : "Running",
            DaemonRuntimeStatus.Stopped => "Stopped",
            DaemonRuntimeStatus.Error => "Error",
            _ => "Unknown",
        };
        lines.Add($"Service: {daemonStatus}");

        var helperStatus = snapshot.Helper.Status switch
        {
            DesktopHelperStatus.Running => string.IsNullOrWhiteSpace(snapshot.Helper.Version)
                ? "Running"
                : $"Running (v{SanitizeSafeStatusDetail(snapshot.Helper.Version, 24)})",
            DesktopHelperStatus.Paused => "Paused",
            DesktopHelperStatus.Off => "Off",
            _ => "Not answering",
        };
        lines.Add($"Desktop helper: {helperStatus}");

        if (!string.IsNullOrWhiteSpace(snapshot.SealKeyStrength))
        {
            lines.Add($"Seal store: {SanitizeSafeStatusDetail(snapshot.SealKeyStrength, 32)}");
        }

        if (snapshot.ConfigReadOnly)
        {
            lines.Add("Config mode: Read-only");
        }

        return string.Join("\n", lines);
    }

    /// <summary>
    /// Compute pixel bounds for the tray flyout window anchored to <paramref name="trayIconRect"/>
    /// (from <c>Shell_NotifyIconGetRect</c>) and clamped inside <paramref name="workArea"/>
    /// (<c>MONITORINFO.rcWork</c>) at <paramref name="dpiScale"/> (1.0 = 100%, 2.0 = 200%, 2.5 = 250%).
    /// </summary>
    public static ScreenRect ComputeFlyoutBounds(
        ScreenRect trayIconRect,
        int flyoutWidthDip,
        int flyoutHeightDip,
        ScreenRect workArea,
        double dpiScale = 1.0,
        TaskbarEdge taskbarEdge = TaskbarEdge.AutoDetect)
    {
        var scale = Math.Clamp(double.IsFinite(dpiScale) ? dpiScale : 1.0, 1.0, 4.0);
        var width = Math.Max(1, (int)Math.Round(flyoutWidthDip * scale));
        var height = Math.Max(1, (int)Math.Round(flyoutHeightDip * scale));
        var gap = (int)Math.Round(DefaultAnchorGapDip * scale);
        var margin = (int)Math.Round(DefaultWorkAreaMarginDip * scale);

        var edge = taskbarEdge == TaskbarEdge.AutoDetect
            ? DetectTaskbarEdge(trayIconRect, workArea)
            : taskbarEdge;

        int rawX;
        int rawY;
        switch (edge)
        {
            case TaskbarEdge.Top:
                rawX = trayIconRect.CenterX - (width / 2);
                rawY = Math.Max(trayIconRect.Bottom, workArea.Top) + gap;
                break;
            case TaskbarEdge.Left:
                rawX = Math.Max(trayIconRect.Right, workArea.Left) + gap;
                rawY = trayIconRect.CenterY - (height / 2);
                break;
            case TaskbarEdge.Right:
                rawX = Math.Min(trayIconRect.Left, workArea.Right) - width - gap;
                rawY = trayIconRect.CenterY - (height / 2);
                break;
            default:
                // Bottom taskbar (or auto-hide bottom default): anchor above tray icon.
                rawX = trayIconRect.CenterX - (width / 2);
                rawY = Math.Min(trayIconRect.Top, workArea.Bottom) - height - gap;
                break;
        }

        var clampedX = ClampAxis(rawX, width, workArea.Left, workArea.Right, margin);
        var clampedY = ClampAxis(rawY, height, workArea.Top, workArea.Bottom, margin);
        return new ScreenRect(clampedX, clampedY, width, height);
    }

    private static TaskbarEdge DetectTaskbarEdge(ScreenRect trayIconRect, ScreenRect workArea)
    {
        if (trayIconRect.Top >= workArea.Bottom)
        {
            return TaskbarEdge.Bottom;
        }
        if (trayIconRect.Bottom <= workArea.Top)
        {
            return TaskbarEdge.Top;
        }
        if (trayIconRect.Right <= workArea.Left)
        {
            return TaskbarEdge.Left;
        }
        if (trayIconRect.Left >= workArea.Right)
        {
            return TaskbarEdge.Right;
        }

        // Auto-hide taskbar overlaps workArea edge: pick closest workArea side.
        var distBottom = Math.Abs(workArea.Bottom - trayIconRect.Bottom);
        var distTop = Math.Abs(trayIconRect.Top - workArea.Top);
        var distLeft = Math.Abs(trayIconRect.Left - workArea.Left);
        var distRight = Math.Abs(workArea.Right - trayIconRect.Right);
        var minDist = Math.Min(Math.Min(distBottom, distTop), Math.Min(distLeft, distRight));
        if (minDist == distBottom) return TaskbarEdge.Bottom;
        if (minDist == distTop) return TaskbarEdge.Top;
        if (minDist == distLeft) return TaskbarEdge.Left;
        return TaskbarEdge.Right;
    }

    private static int ClampAxis(int desired, int size, int minBound, int maxBound, int margin)
    {
        var lo = minBound + margin;
        var hi = maxBound - size - margin;
        if (hi >= lo)
        {
            return Math.Clamp(desired, lo, hi);
        }
        return minBound;
    }

    private static (string Headline, string Subline) ResolveHeader(
        TrayStatusSnapshot snapshot,
        TrayIconStatus status,
        AppStrings s)
    {
        if (!snapshot.FirstRunCompleted)
        {
            return (s.Text("tray.status.finish-setup"), s.Text("tray.status.finish-setup-subline"));
        }

        return status switch
        {
            TrayIconStatus.Active => (s.Text("tray.status.running"), s.Text("tray.status.running-subline")),
            TrayIconStatus.Stopped => snapshot.Daemon.Status == DaemonRuntimeStatus.Error
                ? (s.Text("tray.status.stopped-error"), string.IsNullOrWhiteSpace(snapshot.Daemon.Detail)
                    ? s.Text("tray.status.stopped-error-subline")
                    : SanitizeSafeStatusDetail(snapshot.Daemon.Detail, 96))
                : (s.Text("tray.status.stopped"), s.Text("tray.status.stopped-subline")),
            TrayIconStatus.Warning => ResolveAttentionHeader(snapshot, s),
            _ => (s.Text("tray.status.checking"), s.Text("tray.status.reading")),
        };
    }

    private static (string Headline, string Subline) ResolveAttentionHeader(TrayStatusSnapshot snapshot, AppStrings s)
    {
        if (snapshot.Daemon.Status == DaemonRuntimeStatus.Unknown)
        {
            return (s.Text("tray.status.unreadable"), s.Text("tray.status.unreadable-subline"));
        }
        if (!string.IsNullOrWhiteSpace(snapshot.SealFailureCode))
        {
            return (s.Text("tray.status.needs-attention"), s.Text("tray.status.seal-paused"));
        }
        if (snapshot.Helper.Status == DesktopHelperStatus.Unreachable)
        {
            return (s.Text("tray.status.needs-attention"), s.Text("tray.status.helper-unanswered"));
        }
        if (snapshot.Helper.Status == DesktopHelperStatus.Paused)
        {
            return (s.Text("tray.status.needs-attention"), s.Text("tray.status.helper-paused"));
        }
        if (snapshot.StartupState == WindowsStartupState.DisabledByUser)
        {
            return (s.Text("tray.status.needs-attention"), s.Text("tray.status.startup-disabled"));
        }
        return (s.Text("tray.status.needs-attention"), s.Text("tray.status.review-health"));
    }

    private static TrayFlyoutRow BuildDaemonRow(DaemonRuntimeState daemon, AppStrings s)
    {
        var title = s.Text("tray.row.service");
        return daemon.Status switch
        {
            DaemonRuntimeStatus.Running => new TrayFlyoutRow(
                Title: title,
                Detail: daemon.Pid is { } pid
                    ? s.Text("tray.row.detail.running-pid", new Dictionary<string, string>(StringComparer.Ordinal) { ["pid"] = pid.ToString() })
                    : s.Text("tray.status.running"),
                State: TrayRowVisualState.Ok,
                ActionTitle: null,
                Action: TrayActionKind.None,
                ActionEnabled: false,
                ControlKind: TrayRowControlKind.None),
            DaemonRuntimeStatus.Stopped => new TrayFlyoutRow(
                Title: title,
                Detail: s.Text("tray.status.stopped"),
                State: TrayRowVisualState.Off,
                ActionTitle: null,
                Action: TrayActionKind.None,
                ActionEnabled: false,
                ControlKind: TrayRowControlKind.None),
            DaemonRuntimeStatus.Error => new TrayFlyoutRow(
                Title: title,
                Detail: string.IsNullOrWhiteSpace(daemon.Detail)
                    ? s.Text("tray.row.detail.error")
                    : s.Text("tray.row.detail.error-detail", new Dictionary<string, string>(StringComparer.Ordinal) { ["detail"] = SanitizeSafeStatusDetail(daemon.Detail, 60) }),
                State: TrayRowVisualState.Warning,
                ActionTitle: null,
                Action: TrayActionKind.None,
                ActionEnabled: false,
                ControlKind: TrayRowControlKind.None),
            _ => new TrayFlyoutRow(
                Title: title,
                Detail: string.IsNullOrWhiteSpace(daemon.Detail)
                    ? s.Text("tray.row.detail.unknown")
                    : s.Text("tray.row.detail.unknown-detail", new Dictionary<string, string>(StringComparer.Ordinal) { ["detail"] = SanitizeSafeStatusDetail(daemon.Detail, 60) }),
                State: TrayRowVisualState.Unknown,
                ActionTitle: null,
                Action: TrayActionKind.None,
                ActionEnabled: false,
                ControlKind: TrayRowControlKind.None),
        };
    }

    private static TrayFlyoutRow BuildHelperRow(
        DesktopHelperRuntimeState helper,
        TrayPendingAction? pendingAction,
        bool busy,
        AppStrings s)
    {
        var title = s.Text("tray.row.helper");
        return helper.Status switch
        {
            DesktopHelperStatus.Running => new TrayFlyoutRow(
                Title: title,
                Detail: string.IsNullOrWhiteSpace(helper.Version)
                    ? s.Text("tray.status.running")
                    : s.Text("tray.row.detail.running-version", new Dictionary<string, string>(StringComparer.Ordinal) { ["version"] = OperatorPromptModel.SanitizeOneLine(helper.Version, 24) }),
                State: TrayRowVisualState.Ok,
                ActionTitle: pendingAction == TrayPendingAction.StopDesktopHelper ? s.Text("tray.action.stopping") : s.Text("tray.action.stop"),
                Action: TrayActionKind.StopDesktopHelper,
                ActionEnabled: !busy,
                ControlKind: TrayRowControlKind.Button),
            DesktopHelperStatus.Paused => new TrayFlyoutRow(
                Title: title,
                Detail: s.Text("tray.row.detail.paused"),
                State: TrayRowVisualState.Warning,
                ActionTitle: pendingAction == TrayPendingAction.StopDesktopHelper ? s.Text("tray.action.stopping") : s.Text("tray.action.stop"),
                Action: TrayActionKind.StopDesktopHelper,
                ActionEnabled: !busy,
                ControlKind: TrayRowControlKind.Button),
            DesktopHelperStatus.Off => new TrayFlyoutRow(
                Title: title,
                Detail: s.Text("tray.row.detail.off"),
                State: TrayRowVisualState.Off,
                ActionTitle: null,
                Action: TrayActionKind.None,
                ActionEnabled: false,
                ControlKind: TrayRowControlKind.None),
            _ => new TrayFlyoutRow(
                Title: title,
                Detail: s.Text("tray.row.detail.not-answering"),
                State: TrayRowVisualState.Warning,
                ActionTitle: null,
                Action: TrayActionKind.None,
                ActionEnabled: false,
                ControlKind: TrayRowControlKind.None),
        };
    }

    private static TrayFlyoutRow BuildStartupRow(TrayStatusSnapshot snapshot, bool busy, AppStrings s)
    {
        var title = s.Text("tray.row.startup");
        var presentation = StartupTaskModel.MapState(
            snapshot.StartupMode,
            snapshot.StartupState,
            busy,
            SanitizeSafeStatusDetail(snapshot.StartupUnknownDetail, 60),
            s);

        var visual = presentation.VisualState switch
        {
            StartupRowVisualState.On => TrayRowVisualState.Ok,
            StartupRowVisualState.Off => TrayRowVisualState.Off,
            StartupRowVisualState.Warning => TrayRowVisualState.Warning,
            StartupRowVisualState.Locked => presentation.IsEnabled ? TrayRowVisualState.Ok : TrayRowVisualState.Warning,
            _ => TrayRowVisualState.Unknown,
        };

        var action = presentation.Action switch
        {
            StartupRowActionKind.EnableMsixStartupTask or StartupRowActionKind.EnableUnpackagedScheduledTask =>
                TrayActionKind.EnableStartup,
            StartupRowActionKind.DisableMsixStartupTask or StartupRowActionKind.RemoveUnpackagedScheduledTask =>
                TrayActionKind.DisableStartup,
            StartupRowActionKind.OpenWindowsStartupSettings => TrayActionKind.OpenWindowsStartupSettings,
            _ => TrayActionKind.None,
        };

        if (presentation.ToggleVisible)
        {
            return new TrayFlyoutRow(
                Title: title,
                Detail: presentation.DetailText,
                State: visual,
                ActionTitle: null,
                Action: action,
                ActionEnabled: presentation.ToggleInteractive,
                ControlKind: TrayRowControlKind.Toggle,
                ToggleIsOn: presentation.IsEnabled,
                SettingsUri: presentation.SettingsUri);
        }

        return new TrayFlyoutRow(
            Title: title,
            Detail: presentation.DetailText,
            State: visual,
            ActionTitle: presentation.ActionTitle,
            Action: action,
            ActionEnabled: presentation.Action == StartupRowActionKind.OpenWindowsStartupSettings,
            ControlKind: presentation.ActionTitle is null ? TrayRowControlKind.None : TrayRowControlKind.Button,
            ToggleIsOn: false,
            SettingsUri: presentation.SettingsUri);
    }
}
