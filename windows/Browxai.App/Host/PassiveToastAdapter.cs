#nullable enable

using System;
using Browxai.Core;
using Browxai.Platform.Windows;
using Microsoft.Windows.AppNotifications;

namespace Browxai.App.Host;

/// <summary>
/// Thin Windows App SDK toast notification adapter enforcing RFC 0028 section 4.1 (S3):
/// - Accepts ONLY <see cref="PassiveToastNotice"/> (structurally zero action buttons).
/// - Serializes and validates XML strictly via <see cref="PassiveToastXmlBuilder"/>
///   (zero <c>&lt;actions&gt;</c> / <c>&lt;action&gt;</c> elements, zero Allow/Approve buttons).
/// - Click activation routes ONLY to passive focus/settings actions (<see cref="ToastClickAction"/>).
/// </summary>
public sealed class PassiveToastAdapter : IDisposable
{
    private AppNotificationManager? _manager;
    private bool _registered;
    private bool _disposed;

    public event Action<ToastClickAction>? ToastActivated;

    public bool IsAvailable => _registered && !_disposed;

    /// <summary>
    /// Best-effort registration with Windows App SDK <see cref="AppNotificationManager"/>.
    /// Never throws if notifications are unavailable in an unpackaged or headless session.
    /// </summary>
    public void TryRegister()
    {
        if (_disposed || _registered)
        {
            return;
        }
        try
        {
            var manager = AppNotificationManager.Default;
            manager.NotificationInvoked += OnNotificationInvoked;
            manager.Register();
            _manager = manager;
            _registered = true;
        }
        catch
        {
            _manager = null;
            _registered = false;
        }
    }

    /// <summary>
    /// Show a strictly passive Windows toast notice (zero Allow/Approve buttons).
    /// Returns true if handed to the Windows notification platform; false if suppressed/unavailable.
    /// </summary>
    public bool TryShow(PassiveToastNotice notice)
    {
        ArgumentNullException.ThrowIfNull(notice);
        if (_disposed || !_registered || _manager is null)
        {
            return false;
        }

        var xml = PassiveToastXmlBuilder.BuildXml(notice);
        if (!PassiveToastXmlBuilder.ValidatePassiveToastXml(xml))
        {
            return false;
        }

        try
        {
            var notification = new AppNotification(xml);
            _manager.Show(notification);
            return true;
        }
        catch
        {
            return false;
        }
    }

    private void OnNotificationInvoked(AppNotificationManager sender, AppNotificationActivatedEventArgs args)
    {
        var action = PassiveToastXmlBuilder.ParseLaunchArgument(args.Argument);
        if (action != ToastClickAction.None)
        {
            ToastActivated?.Invoke(action);
        }
    }

    public void Dispose()
    {
        if (_disposed)
        {
            return;
        }
        _disposed = true;
        if (_manager is not null)
        {
            try
            {
                _manager.NotificationInvoked -= OnNotificationInvoked;
                if (_registered)
                {
                    _manager.Unregister();
                }
            }
            catch
            {
                // Ignore teardown races on exit.
            }
            _manager = null;
            _registered = false;
        }
    }
}
