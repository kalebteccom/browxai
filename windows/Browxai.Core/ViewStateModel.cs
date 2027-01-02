namespace Browxai.Core;

/// <summary>
/// Nested busy tracking for a view that rebuilds its controls. A control built while busy is
/// created disabled, so the view must rebuild once the outermost operation ends.
/// </summary>
public sealed class BusyRenderGate
{
    private int _depth;
    private bool _stale;

    public bool IsBusy => _depth > 0;

    public void Enter() => _depth++;

    public void NoteRender()
    {
        if (_depth > 0) _stale = true;
    }

    /// <summary>True when the outermost operation just ended and the view must rebuild.</summary>
    public bool Exit()
    {
        if (_depth == 0 || --_depth > 0) return false;
        var stale = _stale;
        _stale = false;
        return stale;
    }
}

/// <summary>Footer rule for edits that are not yet in the edit session.</summary>
public static class SettingsDraftModel
{
    /// <summary>
    /// A focused field whose text differs from what it held at focus counts as an edit: it stages
    /// when the click on Apply or Discard moves focus.
    /// </summary>
    public static bool CanApply(bool canMutate, bool hasPending, string? focusedText, string? textAtFocus) =>
        canMutate
        && (hasPending
            || (textAtFocus is not null && !string.Equals(focusedText, textAtFocus, System.StringComparison.Ordinal)));

    /// <summary>
    /// Whether closing or reloading would lose an edit. A staged change always counts. Typed text
    /// counts only where it could be saved.
    /// </summary>
    public static bool HasUnsaved(bool canMutate, bool hasPending, string? focusedText, string? textAtFocus) =>
        hasPending || CanApply(canMutate, hasPending: false, focusedText, textAtFocus);

    /// <summary>
    /// Whether a field that loses focus should stage its text. Text that still matches what the
    /// field held at focus is the shown value, not an edit.
    /// </summary>
    public static bool ShouldStageOnBlur(string? text, string? textAtFocus) =>
        textAtFocus is null || !string.Equals(text, textAtFocus, System.StringComparison.Ordinal);
}

/// <summary>How a request to start the background service ended.</summary>
public enum DaemonStartResult
{
    Started,

    /// <summary>A stop was requested while the service was starting.</summary>
    Cancelled,
    Failed,
}

/// <summary>Messages shown after a request to start the background service.</summary>
public static class DaemonStartFeedbackModel
{
    /// <summary>String key for a start that failed, or null when there is no failure to show.</summary>
    public static string? FailureKey(DaemonStartResult result) =>
        result == DaemonStartResult.Failed ? "tray.feedback.service-start-failed" : null;
}

/// <summary>What the Health pane shows beside the findings list.</summary>
public static class HealthPaneModel
{
    public static bool ShowsServiceStopped(DaemonRuntimeStatus daemon) =>
        daemon is DaemonRuntimeStatus.Stopped or DaemonRuntimeStatus.Error;

    /// <summary>Everything looks good only with verified settings, no findings and a service that runs.</summary>
    public static bool ShowsAllClear(int findingCount, bool isFallbackRead, DaemonRuntimeStatus daemon) =>
        findingCount == 0 && !isFallbackRead && !ShowsServiceStopped(daemon);
}

/// <summary>Rebinding rule for a text field that is saved by its own button.</summary>
public static class DraftTextModel
{
    /// <summary>Keeps text the person has typed and not saved; otherwise shows the saved value.</summary>
    public static string Rebind(string current, string lastBound, string saved) =>
        string.Equals(current, lastBound, System.StringComparison.Ordinal) ? saved : current;
}
