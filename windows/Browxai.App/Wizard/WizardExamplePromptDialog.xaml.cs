#nullable enable

using System;
using Browxai.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;

namespace Browxai.App.Wizard;

/// <summary>
/// Completely isolated standalone "Example" approval prompt dialog (RFC 0024 S12;
/// RFC 0028 section 6.4, W4).
/// Backed exclusively by <see cref="WizardExamplePromptSession"/>: pressing Allow or Deny
/// updates ONLY local example feedback text and is structurally incapable of dispatching
/// IPC answers, invoking owner authentication, or writing settings to disk.
/// </summary>
public sealed partial class WizardExamplePromptDialog : ContentDialog
{
    private readonly WizardExamplePromptSession _session;

    public WizardExamplePromptSession Session => _session;

    public WizardExamplePromptDialog(AppStrings strings)
    {
        ArgumentNullException.ThrowIfNull(strings);
        _session = new WizardExamplePromptSession(strings);
        InitializeComponent();
        BindContent();
    }

    private void BindContent()
    {
        var vm = _session.ViewModel;
        Title = vm.WindowTitle;
        CloseButtonText = vm.CloseButtonTitle;
        AutomationProperties.SetName(this, vm.WindowTitle);

        ExampleBadgeText.Text = vm.Badge;
        PromptTitleText.Text = vm.Title;
        IdentityText.Text = vm.CanonicalIdentityLine;
        PromptBodyText.Text = vm.Informative;
        ExampleNoteText.Text = vm.Note;

        ExampleDenyButton.Content = vm.DenyButtonTitle;
        ExampleAllowButton.Content = vm.AllowButtonTitle;
        AutomationProperties.SetName(ExampleDenyButton, vm.DenyButtonTitle);
        AutomationProperties.SetName(ExampleAllowButton, vm.AllowButtonTitle);
        ExampleFeedbackText.Text = string.Empty;
    }

    private void OnExampleDenyClick(object sender, RoutedEventArgs e)
    {
        ExampleFeedbackText.Text = _session.PressDeny();
        RaiseFeedbackLiveAnnouncement();
    }

    private void OnExampleAllowClick(object sender, RoutedEventArgs e)
    {
        ExampleFeedbackText.Text = _session.PressAllow();
        RaiseFeedbackLiveAnnouncement();
    }

    private void RaiseFeedbackLiveAnnouncement()
    {
        var peer = FrameworkElementAutomationPeer.FromElement(ExampleFeedbackText);
        peer?.RaiseAutomationEvent(AutomationEvents.LiveRegionChanged);
    }
}
