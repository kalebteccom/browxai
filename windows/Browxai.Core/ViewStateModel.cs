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

/// <summary>Rebinding rule for a text field that is saved by its own button.</summary>
public static class DraftTextModel
{
    /// <summary>Keeps text the person has typed and not saved; otherwise shows the saved value.</summary>
    public static string Rebind(string current, string lastBound, string saved) =>
        string.Equals(current, lastBound, System.StringComparison.Ordinal) ? saved : current;
}
