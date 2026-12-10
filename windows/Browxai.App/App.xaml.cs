#nullable enable

using System;
using Browxai.App.Host;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;

namespace Browxai.App;

/// <summary>
/// Headless WinUI 3 tray host application entry point (RFC 0028 W2d).
/// Acquires the single-instance mutex, initializes <see cref="HostCoordinator"/>,
/// and guarantees clean tray/pipe/Job-Object teardown on exit or unhandled exception.
/// </summary>
public partial class App : Application
{
    private HostCoordinator? _coordinator;

    public App()
    {
        InitializeComponent();
        UnhandledException += OnUnhandledException;
        AppDomain.CurrentDomain.ProcessExit += OnProcessExit;
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        var dispatcher = DispatcherQueue.GetForCurrentThread();
        _coordinator = new HostCoordinator(dispatcher);
        _coordinator.ShutdownRequested += () => _ = dispatcher.TryEnqueue(Exit);

        if (!_coordinator.TryStart())
        {
            _coordinator.Dispose();
            _coordinator = null;
            Exit();
        }
    }

    private void OnUnhandledException(object sender, Microsoft.UI.Xaml.UnhandledExceptionEventArgs e)
    {
        // Fail closed: tear down tray icon, operator pipe, and Job Object cleanly before exit.
        _coordinator?.Dispose();
        _coordinator = null;
    }

    private void OnProcessExit(object? sender, EventArgs e)
    {
        _coordinator?.Dispose();
        _coordinator = null;
    }
}
