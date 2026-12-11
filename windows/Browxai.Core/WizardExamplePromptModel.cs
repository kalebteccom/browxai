#nullable enable

using System;
using System.Collections.Generic;

namespace Browxai.Core;

public enum WizardExampleDecisionKind
{
    None,
    Allow,
    Deny,
}

/// <summary>
/// Completely standalone, side-effect-free view model for the wizard's "Show an example"
/// approval prompt (RFC 0024 section 3, S12; RFC 0028 section 6.4, W4).
///
/// Structural isolation guarantee: this type holds ZERO references to
/// <see cref="OperatorPromptFlow"/>, <see cref="OwnerAuthProof"/>,
/// <see cref="AlwaysAllowPersistGrant"/>, or any settings/IPC writer. Clicking Allow or
/// Deny can only update local example feedback inside <see cref="WizardExamplePromptSession"/>.
/// </summary>
public sealed record WizardExamplePromptViewModel(
    string WindowTitle,
    string Badge,
    string Title,
    string CanonicalIdentityLine,
    string Informative,
    string Note,
    string DenyButtonTitle,
    string AllowButtonTitle,
    string CloseButtonTitle,
    bool SendsNothing,
    bool RecordsNothing);

/// <summary>
/// Local-only interactive state for the isolated example prompt dialog.
/// Pressing Allow or Deny updates only <see cref="LastDecision"/> and
/// <see cref="FeedbackMessage"/>; no IPC frame, auth proof, or disk write exists.
/// </summary>
public sealed class WizardExamplePromptSession
{
    private readonly AppStrings _strings;

    public WizardExamplePromptViewModel ViewModel { get; }
    public WizardExampleDecisionKind LastDecision { get; private set; } = WizardExampleDecisionKind.None;
    public string? FeedbackMessage { get; private set; }
    public int InteractionCount { get; private set; }

    public WizardExamplePromptSession(AppStrings? strings = null)
    {
        _strings = strings ?? AppStrings.EnglishFallback;
        ViewModel = WizardExamplePromptModel.Build(_strings);
    }

    public string PressDeny()
    {
        LastDecision = WizardExampleDecisionKind.Deny;
        InteractionCount++;
        FeedbackMessage = _strings.Text("windows.wizard.example.feedback-deny");
        return FeedbackMessage;
    }

    public string PressAllow()
    {
        LastDecision = WizardExampleDecisionKind.Allow;
        InteractionCount++;
        FeedbackMessage = _strings.Text("windows.wizard.example.feedback-allow");
        return FeedbackMessage;
    }
}

public static class WizardExamplePromptModel
{
    public static WizardExamplePromptViewModel Build(AppStrings? strings = null)
    {
        var s = strings ?? AppStrings.EnglishFallback;
        var sampleApp = OperatorPromptModel.SanitizeOneLine(s.Text("windows.wizard.example.sample-app"), OperatorPromptModel.AppNameMaxChars);
        var sampleSession = OperatorPromptModel.SanitizeOneLine(s.Text("windows.wizard.example.sample-session"), 60);
        var sampleSummary = OperatorPromptModel.SanitizeOneLine(s.Text("windows.wizard.example.sample-summary"), 140);

        var title = s.Text(
            "windows.wizard.example.title",
            new Dictionary<string, string>(StringComparer.Ordinal) { ["appName"] = sampleApp });

        var body = s.Text(
            "windows.wizard.example.body",
            new Dictionary<string, string>(StringComparer.Ordinal)
            {
                ["session"] = sampleSession,
                ["summary"] = sampleSummary,
            });

        return new WizardExamplePromptViewModel(
            WindowTitle: s.Text("wizard.example.window-title"),
            Badge: s.Text("wizard.example.badge"),
            Title: title,
            CanonicalIdentityLine: s.Text("windows.wizard.example.identity"),
            Informative: body,
            Note: s.Text("wizard.example.note"),
            DenyButtonTitle: s.Text("prompt.button.deny"),
            AllowButtonTitle: s.Text("prompt.button.allow"),
            CloseButtonTitle: s.Text("wizard.example.close"),
            SendsNothing: true,
            RecordsNothing: true);
    }
}
