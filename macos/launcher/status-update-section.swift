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

private let releaseNotesViewHeight: CGFloat = 180

/// The window re-renders its pane every few seconds while it is open. The notes
/// view is kept while its blocks and width are the same, so its scroll position
/// and selection survive a render.
private var releaseNotesViewCache: (blocks: [ReleaseNotesBlock], width: CGFloat, view: NSScrollView)?

private func notesFont(size: CGFloat, bold: Bool, italic: Bool, code: Bool) -> NSFont {
    if code { return .monospacedSystemFont(ofSize: size - 0.5, weight: bold ? .semibold : .regular) }
    var font = NSFont.systemFont(ofSize: size, weight: bold ? .semibold : .regular)
    if italic { font = NSFontManager.shared.convert(font, toHaveTrait: .italicFontMask) }
    return font
}

/// The blocks as styled text. Only fonts, colors, indents and spacing are set:
/// no link, no attachment and no data detection ever enters the string.
func releaseNotesAttributedString(_ blocks: [ReleaseNotesBlock]) -> NSAttributedString {
    let out = NSMutableAttributedString()
    let baseSize: CGFloat = 12

    func paragraphStyle(
        before: CGFloat = 0, after: CGFloat = 4, indent: CGFloat = 0, hanging: CGFloat = 0
    ) -> NSParagraphStyle {
        let p = NSMutableParagraphStyle()
        p.baseWritingDirection = .leftToRight
        p.alignment = .left
        p.paragraphSpacingBefore = before
        p.paragraphSpacing = after
        p.firstLineHeadIndent = indent
        p.headIndent = indent + hanging
        if hanging > 0 { p.tabStops = [NSTextTab(textAlignment: .left, location: indent + hanging, options: [:])] }
        return p
    }

    func runs(
        _ list: [ReleaseNotesRun], size: CGFloat, bold: Bool = false, color: NSColor = .labelColor,
        style: NSParagraphStyle
    ) -> NSAttributedString {
        let text = NSMutableAttributedString()
        for run in list {
            var attrs: [NSAttributedString.Key: Any] = [
                .font: notesFont(size: size, bold: bold || run.bold, italic: run.italic, code: run.code),
                .foregroundColor: color,
                .paragraphStyle: style,
            ]
            if run.code { attrs[.backgroundColor] = NSColor.quaternaryLabelColor.withAlphaComponent(0.15) }
            text.append(NSAttributedString(string: run.text, attributes: attrs))
        }
        return text
    }

    func line(_ prefix: String, _ list: [ReleaseNotesRun], size: CGFloat = baseSize, bold: Bool = false,
        color: NSColor = .labelColor, style: NSParagraphStyle) {
        if !prefix.isEmpty {
            out.append(NSAttributedString(
                string: prefix,
                attributes: [.font: notesFont(size: size, bold: false, italic: false, code: false), .foregroundColor: color, .paragraphStyle: style]))
        }
        out.append(runs(list, size: size, bold: bold, color: color, style: style))
        out.append(NSAttributedString(string: "\n", attributes: [.paragraphStyle: style, .font: notesFont(size: size, bold: false, italic: false, code: false)]))
    }

    for (index, block) in blocks.enumerated() {
        let first = index == 0
        switch block {
        case .heading(let level, let list):
            let size: CGFloat = level == 1 ? 15 : (level == 2 ? 13.5 : 12.5)
            line("", list, size: size, bold: true, style: paragraphStyle(before: first ? 0 : 8, after: 3))
        case .paragraph(let list):
            line("", list, style: paragraphStyle())
        case .bullet(let depth, let list):
            line("\u{2022}\t", list, style: paragraphStyle(after: 2, indent: CGFloat(depth) * 14 + 4, hanging: 14))
        case .numbered(let number, let depth, let list):
            line("\(number).\t", list, style: paragraphStyle(after: 2, indent: CGFloat(depth) * 14 + 4, hanging: 20))
        case .quote(let list):
            line("", list, color: .secondaryLabelColor, style: paragraphStyle(indent: 12))
        case .code(let lines):
            let style = paragraphStyle(after: 0, indent: 8)
            for text in lines {
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: notesFont(size: baseSize, bold: false, italic: false, code: true),
                    .foregroundColor: NSColor.secondaryLabelColor,
                    .backgroundColor: NSColor.quaternaryLabelColor.withAlphaComponent(0.15),
                    .paragraphStyle: style,
                ]
                out.append(NSAttributedString(string: text + "\n", attributes: attrs))
            }
        case .rule:
            line("", [ReleaseNotesRun(text: String(repeating: "\u{2500}", count: 24))], color: .tertiaryLabelColor, style: paragraphStyle())
        }
    }
    // Belt and braces: whatever the blocks held, nothing here is a link or an attachment.
    let all = NSRange(location: 0, length: out.length)
    out.removeAttribute(.link, range: all)
    out.removeAttribute(.attachment, range: all)
    return out
}

/// A scrolling, selectable, non-editable view of the notes. The text is set as
/// attributes of fonts and indents only: no link, no attachment, no link or data
/// detection, and a left-to-right paragraph direction, so nothing in the notes
/// becomes a link, an image or reordered text.
private func releaseNotesTextView(_ blocks: [ReleaseNotesBlock], accessibilityLabel: String, width: CGFloat) -> NSScrollView {
    if let cached = releaseNotesViewCache, cached.blocks == blocks, cached.width == width {
        cached.view.removeFromSuperview()
        cached.view.setAccessibilityLabel(accessibilityLabel)
        return cached.view
    }
    let scroll = NSTextView.scrollableTextView()
    scroll.hasVerticalScroller = true
    scroll.hasHorizontalScroller = false
    scroll.autohidesScrollers = true
    scroll.borderType = .bezelBorder
    scroll.drawsBackground = false
    if let view = scroll.documentView as? NSTextView {
        view.isEditable = false
        view.isSelectable = true
        view.isRichText = true
        view.importsGraphics = false
        view.allowsImageEditing = false
        view.isAutomaticLinkDetectionEnabled = false
        view.isAutomaticDataDetectionEnabled = false
        view.displaysLinkToolTips = false
        view.linkTextAttributes = [:]
        view.usesFontPanel = false
        view.usesRuler = false
        view.allowsUndo = false
        view.drawsBackground = false
        view.textContainerInset = NSSize(width: 4, height: 6)
        view.textStorage?.setAttributedString(releaseNotesAttributedString(blocks))
        view.setAccessibilityLabel(accessibilityLabel)
    }
    scroll.setAccessibilityLabel(accessibilityLabel)
    scroll.translatesAutoresizingMaskIntoConstraints = false
    scroll.widthAnchor.constraint(equalToConstant: width).isActive = true
    scroll.heightAnchor.constraint(equalToConstant: releaseNotesViewHeight).isActive = true
    releaseNotesViewCache = (blocks, width, scroll)
    return scroll
}

/// The section's rows, top to bottom: the status line with "Check for
/// Updates...", what to do about it and the release page button when the status
/// sends the person there, the state file problem when there is one, the offered
/// version with its date, where to download it and its notes when there is one,
/// then the two toggles.
func makeUpdateSectionRows(
    _ section: UpdateSection, width: CGFloat, target: AnyObject, buttonAction: Selector, switchAction: Selector
) -> [NSView] {
    var rows: [NSView] = []
    let check = updateButton(section.checkButton, target: target, action: buttonAction, small: false)
    let line = updateWrapped(section.statusLine, size: 13, color: .labelColor, width: max(160, width - 190))
    rows.append(updateRow([updateStateDot(section.statusState), line, updateSpacer(), check], width: width))

    if section.statusDetail != nil || section.statusPageButton != nil {
        var views: [NSView] = []
        if let detail = section.statusDetail {
            views.append(updateWrapped(detail, size: 11, color: .secondaryLabelColor, width: max(160, width - 150)))
        }
        views.append(updateSpacer())
        if let page = section.statusPageButton {
            views.append(updateButton(page, target: target, action: buttonAction, small: true))
        }
        rows.append(updateRow(views, width: width))
    }

    if let problem = section.problem {
        rows.append(updateRow(
            [updateStateDot(.warning), updateWrapped(problem, size: 12, color: .labelColor, width: width - 20)],
            width: width))
    }

    if let version = section.availableVersion {
        let title = makeLabel("Browxai \(version)", font: .systemFont(ofSize: 13, weight: .medium), color: .labelColor)
        var texts: [NSView] = [title]
        let textWidth = max(160, width - 150)
        if let released = section.availableReleased {
            texts.append(updateWrapped(released, size: 11, color: .secondaryLabelColor, width: textWidth))
        }
        if let detail = section.availableDetail {
            texts.append(updateWrapped(detail, size: 11, color: .secondaryLabelColor, width: textWidth))
        }
        let stack = NSStackView(views: texts)
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 1
        var views: [NSView] = [stack, updateSpacer()]
        if let github = section.releaseNotes?.viewOnGitHub {
            views.append(updateButton(github, target: target, action: buttonAction, small: true))
        }
        if let install = section.installAction {
            views.append(updateButton(install, target: target, action: buttonAction, small: true))
        }
        rows.append(updateRow(views, width: width))

        if let notes = section.releaseNotes {
            if !notes.blocks.isEmpty {
                rows.append(releaseNotesTextView(notes.blocks, accessibilityLabel: notes.accessibilityLabel, width: width))
            }
            if let note = notes.note {
                rows.append(updateFixedWidth(updateWrapped(note, size: 11, color: .secondaryLabelColor, width: width), width))
            }
        }
    }

    rows.append(updateToggleRow(section.autoCheck, width: width, target: target, switchAction: switchAction))
    rows.append(updateToggleRow(section.autoInstall, width: width, target: target, switchAction: switchAction))
    return rows
}
