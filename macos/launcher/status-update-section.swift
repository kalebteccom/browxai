// AppKit rows for the Settings pane's Updates section (RFC 0022 section 4.8).
// Renders an `UpdateSection` from status-update-section-model.swift and reports
// presses as MenuRow.Action through the selectors it is handed. Every text,
// enabled state and visibility decision is made in the model.

import AppKit
import Foundation

private func updateStateDot(_ state: PopoverRowState) -> NSView {
    let dot = NSView()
    dot.wantsLayer = true
    dot.layer?.cornerRadius = 4
    dot.layer?.backgroundColor = popoverStateColor(state).cgColor
    dot.translatesAutoresizingMaskIntoConstraints = false
    dot.widthAnchor.constraint(equalToConstant: 8).isActive = true
    dot.heightAnchor.constraint(equalToConstant: 8).isActive = true
    return dot
}

private func updateFixedWidth(_ view: NSView, _ width: CGFloat) -> NSView {
    view.translatesAutoresizingMaskIntoConstraints = false
    view.widthAnchor.constraint(equalToConstant: width).isActive = true
    return view
}

private func updateSpacer() -> NSView {
    let spacer = NSView()
    spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    return spacer
}

private func updateButton(_ model: CompanionButton, target: AnyObject, action: Selector, small: Bool) -> ActionButton {
    let b = ActionButton(title: model.title, target: target, action: action)
    b.rowAction = model.action
    b.bezelStyle = .rounded
    if small { b.controlSize = .small }
    b.isEnabled = model.enabled
    b.setContentHuggingPriority(.required, for: .horizontal)
    return b
}

private func updateWrapped(_ text: String, size: CGFloat, weight: NSFont.Weight = .regular, color: NSColor, width: CGFloat) -> NSTextField {
    let label = makeLabel(text, font: .systemFont(ofSize: size, weight: weight), color: color, lines: 4)
    label.preferredMaxLayoutWidth = width
    return label
}

private func updateRow(_ views: [NSView], width: CGFloat, alignment: NSLayoutConstraint.Attribute = .centerY) -> NSView {
    let row = NSStackView(views: views)
    row.orientation = .horizontal
    row.alignment = alignment
    row.spacing = 10
    return updateFixedWidth(row, width)
}

private func updateToggleRow(
    _ toggle: UpdateToggle, width: CGFloat, target: AnyObject, switchAction: Selector
) -> NSView {
    let textWidth = max(160, width - 70)
    let title = makeLabel(toggle.title, font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
    let detail = updateWrapped(toggle.detail, size: 11, color: .secondaryLabelColor, width: textWidth)
    let texts = NSStackView(views: [title, detail])
    texts.orientation = .vertical
    texts.alignment = .leading
    texts.spacing = 1
    let control = ActionSwitch()
    control.state = toggle.isOn ? .on : .off
    control.isEnabled = toggle.enabled
    control.rowAction = toggle.action
    control.target = target
    control.action = switchAction
    control.setAccessibilityLabel(toggle.title)
    return updateRow([texts, updateSpacer(), control], width: width)
}

/// The section's rows, top to bottom: the status line with "Check for
/// Updates...", the state file problem when there is one, the offered version
/// with "Release notes" when there is one, then the two toggles.
func makeUpdateSectionRows(
    _ section: UpdateSection, width: CGFloat, target: AnyObject, buttonAction: Selector, switchAction: Selector
) -> [NSView] {
    var rows: [NSView] = []
    let check = updateButton(section.checkButton, target: target, action: buttonAction, small: false)
    let line = updateWrapped(section.statusLine, size: 13, color: .labelColor, width: max(160, width - 190))
    rows.append(updateRow([updateStateDot(section.statusState), line, updateSpacer(), check], width: width))

    if let problem = section.problem {
        rows.append(updateRow(
            [updateStateDot(.warning), updateWrapped(problem, size: 12, color: .labelColor, width: width - 20)],
            width: width))
    }

    if let version = section.availableVersion {
        let title = makeLabel("Browxai \(version)", font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
        var texts: [NSView] = [title]
        if let detail = section.availableDetail {
            texts.append(updateWrapped(detail, size: 11, color: .secondaryLabelColor, width: max(160, width - 150)))
        }
        let stack = NSStackView(views: texts)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 1
        var views: [NSView] = [stack, updateSpacer()]
        if let notes = section.releaseNotes {
            views.append(updateButton(notes, target: target, action: buttonAction, small: true))
        }
        if let install = section.installAction {
            views.append(updateButton(install, target: target, action: buttonAction, small: true))
        }
        rows.append(updateRow(views, width: width))
    }

    rows.append(updateToggleRow(section.autoCheck, width: width, target: target, switchAction: switchAction))
    rows.append(updateToggleRow(section.autoInstall, width: width, target: target, switchAction: switchAction))
    return rows
}
