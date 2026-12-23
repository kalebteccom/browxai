#nullable enable

using System;

namespace Browxai.Core;

/// <summary>
/// Monotonic clickjacking activation guard for operator modal windows
/// (RFC 0028 W2d security review item 3).
///
/// Confirm/Allow actions are disabled for <see cref="ActivationGuardMs"/> (750 ms)
/// monotonic after EVERY window activation event, while Deny / Cancel / Escape
/// stay enabled immediately at t = 0 ms.
/// </summary>
public sealed class PromptActivationGuard
{
    public const long ActivationGuardMs = 750;

    private readonly Func<long> _monotonicNowMs;
    private long _lastActivatedAtMs;
    private bool _hasBeenActivated;

    public PromptActivationGuard(Func<long>? monotonicNowMs = null)
    {
        _monotonicNowMs = monotonicNowMs ?? (() => Environment.TickCount64);
    }

    /// <summary>Record a window activation event, restarting the 750 ms confirm guard.</summary>
    public void OnActivated()
    {
        _lastActivatedAtMs = _monotonicNowMs();
        _hasBeenActivated = true;
    }

    /// <summary>Deny / Cancel / Escape are ALWAYS permitted immediately at t = 0 ms.</summary>
    public bool IsDenyActionAllowed => true;

    /// <summary>
    /// Confirm / Allow / Submit actions are permitted ONLY once at least
    /// <see cref="ActivationGuardMs"/> (750 ms) monotonic have elapsed since the
    /// most recent <see cref="OnActivated"/> event.
    /// </summary>
    public bool IsConfirmActionAllowed
    {
        get
        {
            if (!_hasBeenActivated)
            {
                return false;
            }
            var elapsed = _monotonicNowMs() - _lastActivatedAtMs;
            return elapsed >= ActivationGuardMs;
        }
    }

    public long RemainingGuardMs
    {
        get
        {
            if (!_hasBeenActivated)
            {
                return ActivationGuardMs;
            }
            var elapsed = _monotonicNowMs() - _lastActivatedAtMs;
            if (elapsed < 0)
            {
                return ActivationGuardMs;
            }
            return elapsed >= ActivationGuardMs ? 0 : ActivationGuardMs - elapsed;
        }
    }
}

/// <summary>
/// Pure testable modal interaction controller backing <c>ApprovalPromptWindow</c>
/// and <c>AwaitHumanWindow</c> (RFC 0028 S1, clickjacking 750 ms guard, close=Abandoned).
/// </summary>
public sealed class PromptModalController
{
    private readonly PromptContent _content;
    private readonly PromptActivationGuard _guard;
    private bool _completed;

    public PromptModalController(PromptContent content, Func<long>? monotonicNowMs = null)
    {
        ArgumentNullException.ThrowIfNull(content);
        _content = content;
        _guard = new PromptActivationGuard(monotonicNowMs);
    }

    public PromptContent Content => _content;
    public PromptActivationGuard Guard => _guard;
    public bool IsCompleted => _completed;

    /// <summary>S1 invariant: initial keyboard focus on approval modals is always Deny (index 0).</summary>
    public int InitialFocusButtonIndex => _content.DefaultButtonIndex;

    public bool IsAlwaysAllowVisible =>
        _content.CanRemember && _content.Accessory.Kind == PromptAccessoryKind.AlwaysAllow;

    public bool IsAlwaysAllowCheckedInitially => _content.AlwaysAllowCheckedByDefault;

    public bool IsAllowOrConfirmEnabledNow => !_completed && _guard.IsConfirmActionAllowed;

    public bool IsAlwaysAllowEnabledNow => IsAlwaysAllowVisible && IsAllowOrConfirmEnabledNow;

    public void OnActivated()
    {
        if (!_completed)
        {
            _guard.OnActivated();
        }
    }

    /// <summary>
    /// Returns true if pressing button <paramref name="buttonIndex"/> is currently allowed.
    /// Safe refusal actions (Deny, Abort, Confirm(false)) are ALWAYS enabled at t = 0 ms;
    /// affirmative actions (Allow, Done, Confirm(true), Pick, PickSelected, SubmitText)
    /// require the 750 ms activation guard to have elapsed. PickSelected also requires
    /// <paramref name="selected"/>: the list opens with nothing picked.
    /// </summary>
    public bool IsButtonEnabledNow(int buttonIndex, int? selected = null)
    {
        if (_completed || buttonIndex < 0 || buttonIndex >= _content.Actions.Count)
        {
            return false;
        }
        if (_content.Actions[buttonIndex].Kind == PromptActionKind.PickSelected && selected is not >= 0)
        {
            return false;
        }
        return IsImmediateRefusalAction(_content.Actions[buttonIndex])
            || _guard.IsConfirmActionAllowed;
    }

    public static bool IsImmediateRefusalAction(PromptAction action) => action.Kind switch
    {
        PromptActionKind.Deny => true,
        PromptActionKind.Abort => true,
        PromptActionKind.Confirm when action.ConfirmValue == false => true,
        _ => false,
    };

    /// <summary>
    /// Attempt to deliver a button press. Returns <c>null</c> (rejecting the click)
    /// if the button is guarded by the 750 ms activation window or the modal is already completed.
    /// </summary>
    public PromptReturn? TryPressButton(
        int buttonIndex,
        int? selected = null,
        string? text = null,
        bool rememberAlways = false)
    {
        if (!IsButtonEnabledNow(buttonIndex, selected))
        {
            return null;
        }
        _completed = true;
        var safeRemember = IsAlwaysAllowVisible && rememberAlways;
        return new PromptReturn(
            PromptPress.Button(buttonIndex),
            Selected: selected,
            Text: text,
            RememberAlways: safeRemember);
    }

    /// <summary>Escape always succeeds immediately (at t = 0 ms) unless already completed.</summary>
    public PromptReturn? TryPressEscape()
    {
        if (_completed)
        {
            return null;
        }
        _completed = true;
        return new PromptReturn(PromptPress.Escape);
    }

    /// <summary>Closing the window without a button press always yields Abandoned (refusal).</summary>
    public PromptReturn? OnWindowClosed()
    {
        if (_completed)
        {
            return null;
        }
        _completed = true;
        return new PromptReturn(PromptPress.Abandoned);
    }
}
