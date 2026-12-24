#nullable enable

using System;
using System.Collections.Generic;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Settings;

/// <summary>
/// Destructive delete-both-only TPM key-family reset dialog wired to <see cref="TpmResetStateMachine"/>
/// and <see cref="HelperSealClient.ResetKeyFamilyAsync"/> (RFC 0028 W3 §2.4, S4, S5, S7).
/// Enforces Cancel default (<c>Esc</c>), 750 ms accidental-click guard, per-dialog 128-bit CSPRNG nonce +
/// observed-status digest, HWND-parented owner auth, and explicit <c>PartialReset</c>/<c>Indeterminate</c> copy.
/// </summary>
public sealed partial class TpmResetDialog : ContentDialog
{
    private readonly ISettingsHostBridge _bridge;
    private readonly AppStrings _strings;
    private readonly nint _parentHwnd;
    private readonly IReadOnlyList<string> _onDiskPermabans;
    private readonly IReadOnlyList<string> _inheritedEnvPermabans;
    private readonly TpmResetStateMachine _stateMachine = new();
    private readonly DispatcherQueueTimer _guardTimer;

    private TpmResetObservedStatus _observedStatus;
    private TpmResetDialogSession? _activeSession;
    private bool _resetting;

    public SealResetResult? ResetResult { get; private set; }

    public TpmResetDialog(
        ISettingsHostBridge bridge,
        nint parentHwnd,
        TpmResetObservedStatus observedStatus,
        IReadOnlyList<string> onDiskPermabans,
        IReadOnlyList<string> inheritedEnvPermabans)
    {
        _bridge = bridge;
        _strings = bridge.Strings;
        _parentHwnd = parentHwnd;
        _observedStatus = observedStatus;
        _onDiskPermabans = onDiskPermabans;
        _inheritedEnvPermabans = inheritedEnvPermabans;

        InitializeComponent();
        _guardTimer = DispatcherQueue.CreateTimer();
        _guardTimer.IsRepeating = false;
        _guardTimer.Interval = TimeSpan.FromMilliseconds(TpmResetStateMachine.AccidentalClickGuardMs);
        _guardTimer.Tick += OnGuardTimerTick;

        var title = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.title");
        Title = title;
        PrimaryButtonText = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.confirm");
        CloseButtonText = LocalizedAppStrings.Render(_strings, "settings-write.sheet.cancel");
        AutomationProperties.SetName(this, title);
        BodyText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.body");
        BansNoteText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.bans-note");
        AuthNoteText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.auth-note");

        Opened += (_, _) => OpenFreshSession(_observedStatus);
        // Cancel and Esc cannot dismiss a reset already in flight; its result would be lost.
        Closing += (_, args) => { if (_resetting) args.Cancel = true; };
        Closed += (_, _) =>
        {
            _guardTimer.Stop();
            if (ResetResult is not { Ok: true }) _stateMachine.CancelDialog();
        };
    }

    private void OnCloseButtonClick(ContentDialog sender, ContentDialogButtonClickEventArgs args)
    {
        if (_resetting) return;
        _guardTimer.Stop();
        _stateMachine.CancelDialog();
    }

    private void OpenFreshSession(TpmResetObservedStatus status, string? preserveMessage = null)
    {
        _guardTimer.Stop();
        IsPrimaryButtonEnabled = false;
        _observedStatus = status;

        var openRes = _stateMachine.OpenDialog(status);
        if (!openRes.IsSuccess || openRes.Session is null)
        {
            _activeSession = null;
            StatusText.Text = !string.IsNullOrEmpty(preserveMessage)
                ? preserveMessage
                : LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.not-eligible");
            return;
        }

        _activeSession = openRes.Session;
        StatusText.Text = !string.IsNullOrEmpty(preserveMessage)
            ? preserveMessage
            : LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.wait-hint");
        _guardTimer.Interval = TimeSpan.FromMilliseconds(TpmResetStateMachine.AccidentalClickGuardMs);
        _guardTimer.Start();
    }

    private void OnGuardTimerTick(DispatcherQueueTimer sender, object args)
    {
        if (_activeSession is null) { IsPrimaryButtonEnabled = false; return; }
        if (!_stateMachine.CanConfirmNow())
        {
            _guardTimer.Interval = TimeSpan.FromMilliseconds(50);
            _guardTimer.Start();
            return;
        }
        IsPrimaryButtonEnabled = !_bridge.IsConfigReadOnly;
        if (string.Equals(StatusText.Text, LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.wait-hint"), StringComparison.Ordinal))
            StatusText.Text = string.Empty;
    }

    private async void OnPrimaryButtonClick(ContentDialog sender, ContentDialogButtonClickEventArgs args)
    {
        var deferral = args.GetDeferral();
        IsPrimaryButtonEnabled = false;
        _guardTimer.Stop();
        _resetting = true;
        try
        {
            if (_bridge.IsConfigReadOnly)
            {
                StatusText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "config-readonly");
                args.Cancel = true;
                return;
            }
            if (_activeSession is null || !_stateMachine.CanConfirmNow())
            {
                StatusText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.wait-hint");
                args.Cancel = true;
                return;
            }

            var session = _activeSession;
            StatusText.Text = LocalizedAppStrings.Render(_strings, "windows.prompt.waiting-verification");
            var reason = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.auth-reason");
            var auth = await Task.Run(() => _bridge.AuthenticateOwner(_parentHwnd, reason, session.ResetDigest));
            if (!auth.IsAuthenticated || auth.Proof is null)
            {
                var err = auth.Status switch
                {
                    OwnerAuthenticationResult.Cancelled => LocalizedAppStrings.Render(_strings, "settings-write.auth.cancelled"),
                    OwnerAuthenticationResult.Unavailable => LocalizedAppStrings.Render(_strings, "windows.settings.apply.auth-unavailable"),
                    _ => LocalizedAppStrings.Render(_strings, "settings-write.auth.failed"),
                };
                _stateMachine.CancelDialog();
                OpenFreshSession(_observedStatus, err);
                args.Cancel = true;
                return;
            }

            // Fail closed when live seal probe returns null: NEVER fall back to the stale initial snapshot.
            var liveStatus = await _bridge.ProbeSealStatusAsync();
            if (liveStatus is null)
            {
                _stateMachine.CancelDialog();
                _activeSession = null;
                StatusText.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "seal-unreadable");
                args.Cancel = true;
                return;
            }

            var latestObserved = liveStatus.ToTpmResetObservedStatus(_onDiskPermabans, _inheritedEnvPermabans);
            var planRes = _stateMachine.PrepareResetPlan(session.DialogNonceHex, latestObserved);
            if (!planRes.IsSuccess || planRes.Plan is null)
            {
                var msg = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.not-eligible");
                OpenFreshSession(latestObserved, msg);
                args.Cancel = true;
                return;
            }

            StatusText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.working");
            var result = await _bridge.ResetTpmKeyFamilyAsync(auth.Proof, planRes.Plan);
            ResetResult = result;
            if (result.Ok)
            {
                StatusText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.success");
                return;
            }

            var failMsg = result.Indeterminate
                ? LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.indeterminate")
                : result.PartialReset
                    ? LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.partial")
                    : string.Equals(result.ErrorCode, "config-readonly", StringComparison.Ordinal)
                        ? SettingsLocalizationModel.FormatUserFacingError(_strings, "config-readonly")
                        : LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.failed");
            var afterProbe = await _bridge.ProbeSealStatusAsync();
            if (afterProbe is null)
            {
                _stateMachine.CancelDialog();
                _activeSession = null;
                StatusText.Text = failMsg;
                args.Cancel = true;
                return;
            }
            OpenFreshSession(afterProbe.ToTpmResetObservedStatus(_onDiskPermabans, _inheritedEnvPermabans), failMsg);
            args.Cancel = true;
        }
        catch (Exception)
        {
            _stateMachine.CancelDialog();
            _activeSession = null;
            StatusText.Text = LocalizedAppStrings.Render(_strings, "windows.settings.tpm-reset.failed");
            args.Cancel = true;
        }
        finally
        {
            _resetting = false;
            deferral.Complete();
        }
    }
}
