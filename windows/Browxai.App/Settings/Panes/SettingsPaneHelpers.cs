#nullable enable

using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Browxai.App.Host;
using Browxai.Core;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Windows.System;

namespace Browxai.App.Settings.Panes;

/// <summary>
/// Shared WinUI 3 pane layout, validation, and accessibility helpers for all W3c2 Settings panes.
/// Enforces flat solid ThemeResource surfaces, <c>MinHeight="44"</c> tap targets,
/// <see cref="AutomationProperties.NameProperty"/> / <see cref="AutomationProperties.HelpTextProperty"/>,
/// <see cref="OperatorPromptModel.SanitizeOneLine"/> sanitization, and localized error formatting.
/// </summary>
internal static class SettingsPaneHelpers
{
    public sealed record ComboOption(string? Value, string Label)
    {
        public override string ToString() => Label;
    }

    public static void ConfigurePaneScrollViewer(ScrollViewer scrollViewer, string paneTitle)
    {
        scrollViewer.IsTabStop = true;
        AutomationProperties.SetName(scrollViewer, OperatorPromptModel.SanitizeOneLine(paneTitle, 120));
    }

    public static void SetFeedback(TextBlock feedbackText, string? message, bool isWarningOrError = false)
    {
        feedbackText.MinHeight = 36;
        feedbackText.Text = string.IsNullOrWhiteSpace(message)
            ? string.Empty
            : OperatorPromptModel.SanitizeOneLine(message, 320);
        feedbackText.Foreground = SettingsUiHelpers.ResolveBrush(
            isWarningOrError ? "BrowxaiStatusWarningBrush" : "TextFillColorSecondaryBrush");
    }

    /// <summary>
    /// Creates a consistent flat non-closable warning <see cref="InfoBar"/> for widening notices.
    /// </summary>
    public static InfoBar MakeWideningInfoBar(string message, bool isOpen = true)
    {
        var safe = OperatorPromptModel.SanitizeOneLine(message, 320);
        var bar = new InfoBar
        {
            Severity = InfoBarSeverity.Warning,
            IsClosable = false,
            IsOpen = isOpen,
            Message = safe,
        };
        AutomationProperties.SetName(bar, safe);
        return bar;
    }

    public static Border MakeSectionCard(string? title, string? subtitle, params UIElement[] children)
    {
        var panel = new StackPanel { Spacing = 10 };
        if (!string.IsNullOrWhiteSpace(title))
        {
            panel.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(title, 140),
                Style = SettingsUiHelpers.ResolveStyle("SubtitleTextBlockStyle"),
                TextWrapping = TextWrapping.Wrap,
            });
        }
        if (!string.IsNullOrWhiteSpace(subtitle))
        {
            panel.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(subtitle, 320),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }
        foreach (var child in children)
        {
            panel.Children.Add(child);
        }
        return new Border
        {
            Padding = new Thickness(14),
            CornerRadius = new CornerRadius(8),
            BorderThickness = new Thickness(1),
            BorderBrush = SettingsUiHelpers.ResolveBrush("CardStrokeColorDefaultBrush"),
            Background = SettingsUiHelpers.ResolveBrush("CardBackgroundFillColorDefaultBrush"),
            Child = panel,
        };
    }

    public static (StackPanel Row, TextBlock ValueText) MakeKeyValueRow(string label, string value, bool selectable = false)
    {
        var panel = new StackPanel { Spacing = 2 };
        panel.Children.Add(new TextBlock
        {
            Text = OperatorPromptModel.SanitizeOneLine(label, 120),
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        });
        var valueBlock = new TextBlock
        {
            Text = OperatorPromptModel.SanitizeOneLine(value, 320),
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
            IsTextSelectionEnabled = selectable,
        };
        panel.Children.Add(valueBlock);
        return (panel, valueBlock);
    }

    public static (Grid Row, ToggleSwitch Toggle) MakeToggleRow(
        AppStrings strings,
        string title,
        string? description,
        string? riskHelpText,
        Action<bool> onToggled,
        bool isWarningRisk = false)
    {
        var grid = new Grid { ColumnSpacing = 12 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var labels = new StackPanel { Spacing = 3 };
        labels.Children.Add(new TextBlock
        {
            Text = OperatorPromptModel.SanitizeOneLine(title, 140),
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });
        if (!string.IsNullOrWhiteSpace(description))
        {
            labels.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(description, 280),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }
        if (!string.IsNullOrWhiteSpace(riskHelpText))
        {
            labels.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(riskHelpText, 280),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush(isWarningRisk ? "BrowxaiStatusWarningBrush" : "TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }
        Grid.SetColumn(labels, 0);
        grid.Children.Add(labels);

        var toggle = new ToggleSwitch
        {
            MinWidth = 0,
            MinHeight = 44,
            OnContent = LocalizedAppStrings.Render(strings, "tray.a11y.toggle-on"),
            OffContent = LocalizedAppStrings.Render(strings, "tray.a11y.toggle-off"),
            VerticalAlignment = VerticalAlignment.Center,
        };
        AutomationProperties.SetName(toggle, OperatorPromptModel.SanitizeOneLine(title, 140));
        var help = riskHelpText ?? description;
        if (!string.IsNullOrWhiteSpace(help))
        {
            AutomationProperties.SetHelpText(toggle, OperatorPromptModel.SanitizeOneLine(help, 280));
        }
        toggle.Toggled += (_, _) => onToggled(toggle.IsOn);
        Grid.SetColumn(toggle, 1);
        grid.Children.Add(toggle);

        return (grid, toggle);
    }

    public static (StackPanel Row, TextBox Box) MakeTextRow(
        string title,
        string? hint,
        string? placeholder,
        string? riskHelpText,
        Action<string> onLostFocus,
        bool isWarningRisk = false,
        bool acceptsReturn = false,
        double? maxWidth = null)
    {
        var panel = new StackPanel { Spacing = 4 };
        panel.Children.Add(new TextBlock
        {
            Text = OperatorPromptModel.SanitizeOneLine(title, 140),
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });
        if (!string.IsNullOrWhiteSpace(hint))
        {
            panel.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(hint, 280),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }
        if (!string.IsNullOrWhiteSpace(riskHelpText))
        {
            panel.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(riskHelpText, 280),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush(isWarningRisk ? "BrowxaiStatusWarningBrush" : "TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }

        var box = new TextBox
        {
            MinHeight = 44,
            HorizontalAlignment = maxWidth.HasValue ? HorizontalAlignment.Left : HorizontalAlignment.Stretch,
            PlaceholderText = placeholder ?? string.Empty,
            AcceptsReturn = acceptsReturn,
            TextWrapping = acceptsReturn ? TextWrapping.Wrap : TextWrapping.NoWrap,
        };
        if (maxWidth.HasValue)
        {
            box.Width = maxWidth.Value;
        }
        AutomationProperties.SetName(box, OperatorPromptModel.SanitizeOneLine(title, 140));
        var help = riskHelpText ?? hint;
        if (!string.IsNullOrWhiteSpace(help))
        {
            AutomationProperties.SetHelpText(box, OperatorPromptModel.SanitizeOneLine(help, 280));
        }
        box.LostFocus += (_, _) => onLostFocus(box.Text);
        panel.Children.Add(box);
        return (panel, box);
    }

    public static (StackPanel Row, ComboBox Combo) MakeComboRow(
        string title,
        string? hint,
        string? riskHelpText,
        ComboOption[] options,
        Action<string?> onChanged,
        bool isWarningRisk = false)
    {
        var panel = new StackPanel { Spacing = 4 };
        panel.Children.Add(new TextBlock
        {
            Text = OperatorPromptModel.SanitizeOneLine(title, 140),
            Style = SettingsUiHelpers.ResolveStyle("BodyStrongTextBlockStyle"),
            TextWrapping = TextWrapping.Wrap,
        });
        if (!string.IsNullOrWhiteSpace(hint))
        {
            panel.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(hint, 280),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }
        if (!string.IsNullOrWhiteSpace(riskHelpText))
        {
            panel.Children.Add(new TextBlock
            {
                Text = OperatorPromptModel.SanitizeOneLine(riskHelpText, 280),
                Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                Foreground = SettingsUiHelpers.ResolveBrush(isWarningRisk ? "BrowxaiStatusWarningBrush" : "TextFillColorSecondaryBrush"),
                TextWrapping = TextWrapping.Wrap,
            });
        }

        var combo = new ComboBox
        {
            MinHeight = 44,
            MinWidth = 220,
            HorizontalAlignment = HorizontalAlignment.Left,
            ItemsSource = options,
        };
        AutomationProperties.SetName(combo, OperatorPromptModel.SanitizeOneLine(title, 140));
        var help = riskHelpText ?? hint;
        if (!string.IsNullOrWhiteSpace(help))
        {
            AutomationProperties.SetHelpText(combo, OperatorPromptModel.SanitizeOneLine(help, 280));
        }
        combo.SelectionChanged += (_, _) =>
        {
            if (combo.SelectedItem is ComboOption opt)
            {
                onChanged(opt.Value);
            }
        };
        panel.Children.Add(combo);
        return (panel, combo);
    }

    public static void SelectComboOption(ComboBox combo, string? value)
    {
        if (combo.ItemsSource is not IEnumerable<ComboOption> options) return;
        var list = options.ToList();
        var idx = list.FindIndex(o => string.Equals(o.Value, value, StringComparison.OrdinalIgnoreCase));
        combo.SelectedIndex = idx >= 0 ? idx : 0;
    }

    public static Button MakeButton(string label, Action onClick, bool brand = false, string? helpText = null)
    {
        var safeLabel = OperatorPromptModel.SanitizeOneLine(label, 120);
        var btn = new Button
        {
            Content = safeLabel,
            MinHeight = 44,
        };
        if (brand)
        {
            var style = SettingsUiHelpers.ResolveStyle("BrowxaiBrandButtonStyle");
            if (style is not null) btn.Style = style;
        }
        AutomationProperties.SetName(btn, safeLabel);
        if (!string.IsNullOrWhiteSpace(helpText))
        {
            AutomationProperties.SetHelpText(btn, OperatorPromptModel.SanitizeOneLine(helpText, 280));
        }
        btn.Click += (_, _) => onClick();
        return btn;
    }

    public static bool GetBoolSetting(DaemonSettings proposed, string settingId, bool fallback = false)
    {
        if (proposed.Settings.TryGetValue(settingId, out var val) && val.Kind == SettingValueKind.Bool)
            return val.BoolValue;
        var spec = SettingsRegistry.BySettingId(settingId);
        return spec?.DefaultValue.Kind == SettingDefaultKind.Bool
            ? (spec.DefaultValue.BoolValue ?? fallback)
            : fallback;
    }

    public static string GetIntSettingText(DaemonSettings proposed, string settingId)
    {
        if (proposed.Settings.TryGetValue(settingId, out var val) && val.Kind == SettingValueKind.Int)
            return val.IntValue.ToString(CultureInfo.InvariantCulture);
        return string.Empty;
    }

    public static string GetStringSetting(DaemonSettings proposed, string settingId)
    {
        if (proposed.Settings.TryGetValue(settingId, out var val) && val.Kind == SettingValueKind.String)
            return val.StringValue ?? string.Empty;
        return string.Empty;
    }

    public static IReadOnlyList<string> GetStringListSetting(DaemonSettings proposed, string settingId)
    {
        if (proposed.Settings.TryGetValue(settingId, out var val) && val.StringListValue is not null)
            return val.StringListValue;
        var spec = SettingsRegistry.BySettingId(settingId);
        return spec?.DefaultValue.StringListValue ?? [];
    }

    public static SettingsStageResult StageOptionalInt(SettingsEditSession session, string settingId, string rawText)
    {
        var trimmed = rawText.Trim();
        if (trimmed.Length == 0)
        {
            return session.StageResetSettingToDefault(settingId);
        }
        if (!int.TryParse(trimmed, NumberStyles.None, CultureInfo.InvariantCulture, out var parsed))
        {
            return SettingsStageResult.Fail("invalid-int");
        }
        return session.StageSetting(settingId, SettingValue.FromInt(parsed));
    }

    public static SettingsStageResult StageOptionalString(SettingsEditSession session, string settingId, string rawText)
    {
        var trimmed = rawText.Trim();
        return trimmed.Length == 0
            ? session.StageResetSettingToDefault(settingId)
            : session.StageSetting(settingId, SettingValue.FromString(trimmed));
    }

    public static void ObserveUiTask(Task task) =>
        task.ContinueWith(
            static t => t.Exception?.Handle(static _ => true),
            CancellationToken.None,
            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously,
            TaskScheduler.Default);
}

/// <summary>
/// Reusable accessible string-list editor (add textbox + button + item rows with Remove buttons).
/// Renders inside a <see cref="StackPanel"/> (never a nested <see cref="ListView"/> inside <see cref="ScrollViewer"/>).
/// Supports Escape key to clear the pending input draft and inline error cleanly.
/// </summary>
internal sealed class StringListEditorControl
{
    private readonly AppStrings _strings;
    private readonly string _title;
    private readonly string _emptyText;
    private readonly string _removeLabel;
    private readonly Func<string, IReadOnlyList<string>, (bool Accepted, string? ErrorCode)> _tryAdd;
    private readonly Func<string, IReadOnlyList<string>, (bool Accepted, string? ErrorCode)> _tryRemove;

    private readonly TextBox _inputBox;
    private readonly Button _addButton;
    private readonly TextBlock _emptyLabel;
    private readonly TextBlock _errorLabel;
    private readonly StackPanel _itemsPanel;
    private IReadOnlyList<string> _items = [];
    private bool _canEdit;

    public Border RootCard { get; }

    public StringListEditorControl(
        AppStrings strings,
        string title,
        string description,
        string placeholder,
        string addButtonLabel,
        string emptyText,
        string? riskHelpText,
        Func<string, IReadOnlyList<string>, (bool Accepted, string? ErrorCode)> tryAdd,
        Func<string, IReadOnlyList<string>, (bool Accepted, string? ErrorCode)> tryRemove,
        bool isWarningRisk = false)
    {
        _strings = strings;
        _title = OperatorPromptModel.SanitizeOneLine(title, 140);
        _emptyText = OperatorPromptModel.SanitizeOneLine(emptyText, 240);
        _removeLabel = LocalizedAppStrings.Render(strings, "sites.button.remove");
        _tryAdd = tryAdd;
        _tryRemove = tryRemove;

        var content = new StackPanel { Spacing = 8 };
        if (!string.IsNullOrWhiteSpace(riskHelpText))
        {
            if (isWarningRisk)
            {
                content.Children.Add(SettingsPaneHelpers.MakeWideningInfoBar(riskHelpText));
            }
            else
            {
                content.Children.Add(new TextBlock
                {
                    Text = OperatorPromptModel.SanitizeOneLine(riskHelpText, 280),
                    Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
                    Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
                    TextWrapping = TextWrapping.Wrap,
                });
            }
        }

        var addGrid = new Grid { ColumnSpacing = 8 };
        addGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        addGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        _errorLabel = new TextBlock
        {
            MinHeight = 36,
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("BrowxaiStatusWarningBrush"),
            TextWrapping = TextWrapping.Wrap,
        };

        _inputBox = new TextBox
        {
            MinHeight = 44,
            PlaceholderText = OperatorPromptModel.SanitizeOneLine(placeholder, 120),
        };
        AutomationProperties.SetName(_inputBox, _title);
        if (!string.IsNullOrWhiteSpace(riskHelpText))
        {
            AutomationProperties.SetHelpText(_inputBox, OperatorPromptModel.SanitizeOneLine(riskHelpText, 280));
        }
        _inputBox.KeyDown += (_, args) =>
        {
            if (args.Key == VirtualKey.Escape)
            {
                _inputBox.Text = string.Empty;
                _errorLabel.Text = string.Empty;
                args.Handled = true;
            }
        };
        Grid.SetColumn(_inputBox, 0);
        addGrid.Children.Add(_inputBox);

        _addButton = SettingsPaneHelpers.MakeButton(addButtonLabel, OnAddClicked, helpText: riskHelpText);
        Grid.SetColumn(_addButton, 1);
        addGrid.Children.Add(_addButton);
        content.Children.Add(addGrid);

        content.Children.Add(_errorLabel);

        _emptyLabel = new TextBlock
        {
            Text = _emptyText,
            Style = SettingsUiHelpers.ResolveStyle("CaptionTextBlockStyle"),
            Foreground = SettingsUiHelpers.ResolveBrush("TextFillColorSecondaryBrush"),
            TextWrapping = TextWrapping.Wrap,
        };
        content.Children.Add(_emptyLabel);

        _itemsPanel = new StackPanel { Spacing = 6 };
        content.Children.Add(_itemsPanel);

        RootCard = SettingsPaneHelpers.MakeSectionCard(_title, description, content);
    }

    public void Bind(IReadOnlyList<string> items, bool canEdit)
    {
        _items = items.ToList();
        _canEdit = canEdit;
        _inputBox.IsEnabled = canEdit;
        _addButton.IsEnabled = canEdit;
        RenderItems();
    }

    private void OnAddClicked()
    {
        if (!_canEdit) return;
        var candidate = _inputBox.Text.Trim();
        if (string.IsNullOrEmpty(candidate))
        {
            _errorLabel.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, "empty-string");
            return;
        }
        var (ok, err) = _tryAdd(candidate, _items);
        if (!ok)
        {
            _errorLabel.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, err);
            return;
        }
        _inputBox.Text = string.Empty;
        _errorLabel.Text = string.Empty;
    }

    private void RenderItems()
    {
        _itemsPanel.Children.Clear();
        _emptyLabel.Visibility = _items.Count == 0 ? Visibility.Visible : Visibility.Collapsed;
        foreach (var item in _items)
        {
            var captured = item;
            var safeItem = OperatorPromptModel.SanitizeOneLine(captured, 200);
            var row = new Grid { ColumnSpacing = 8 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

            var text = new TextBlock
            {
                Text = safeItem,
                VerticalAlignment = VerticalAlignment.Center,
                TextWrapping = TextWrapping.Wrap,
                IsTextSelectionEnabled = true,
            };
            Grid.SetColumn(text, 0);
            row.Children.Add(text);

            var removeBtn = SettingsPaneHelpers.MakeButton(
                _removeLabel,
                () =>
                {
                    if (!_canEdit) return;
                    var (ok, err) = _tryRemove(captured, _items);
                    if (!ok)
                    {
                        _errorLabel.Text = SettingsLocalizationModel.FormatUserFacingError(_strings, err);
                    }
                    else
                    {
                        _errorLabel.Text = string.Empty;
                    }
                });
            removeBtn.IsEnabled = _canEdit;
            AutomationProperties.SetName(removeBtn, $"{_removeLabel}: {safeItem}");
            Grid.SetColumn(removeBtn, 1);
            row.Children.Add(removeBtn);

            _itemsPanel.Children.Add(SettingsUiHelpers.MakeFlatCard(row));
        }
    }
}
