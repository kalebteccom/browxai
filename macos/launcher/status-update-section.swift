// AppKit rows for the Settings pane's Updates section (RFC 0022 section 4.8).
// Renders an `UpdateSection` from status-update-section-model.swift and reports
// presses as MenuRow.Action through the selectors it is handed. Every text,
// enabled state and visibility decision is made in the model.

import AppKit
import Foundation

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
    scroll.borderType = .noBorder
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

/// The section's rows, top to bottom: the status line with what to do about it and
/// "Check for Updates...", the state file problem when there is one, the offered
/// version with its date, where to download it and its notes when there is one,
/// then the two toggles.
func makeUpdateSectionRows(
    _ section: UpdateSection, width: CGFloat, target: AnyObject, selector: Selector
) -> [NSView] {
    func button(_ model: CompanionButton) -> NSView {
        makeActionButton(model.title, action: model.action, enabled: model.enabled, target: target, selector: selector)
    }
    func toggleRow(_ toggle: UpdateToggle) -> NSView {
        let control = makeActionSwitch(
            toggle.title, isOn: toggle.isOn, action: toggle.action, enabled: toggle.enabled,
            target: target, selector: selector)
        return makeDetailRow(title: toggle.title, detail: toggle.detail, controls: [control], width: width)
    }

    var rows: [NSView] = [
        makeDetailRow(
            title: section.statusLine, titleLines: 3, detail: section.statusDetail ?? "",
            attention: section.statusState == .warning,
            controls: [makeControlColumn([section.checkButton, section.statusPageButton].compactMap { $0 }.map(button))],
            width: width)
    ]
    if let problem = section.problem { rows.append(makeNoticeRow(problem, width: width)) }

    if let version = section.availableVersion {
        rows.append(makeDetailRow(
            title: "Browxai \(version)",
            detail: [section.availableReleased, section.availableDetail].compactMap { $0 }.joined(separator: " "),
            controls: [makeControlColumn(
                [section.releaseNotes?.viewOnGitHub, section.installAction].compactMap { $0 }.map(button))],
            width: width))
        if let notes = section.releaseNotes {
            if !notes.blocks.isEmpty {
                rows.append(releaseNotesTextView(notes.blocks, accessibilityLabel: notes.accessibilityLabel, width: width))
            }
            if let note = notes.note { rows.append(makeWrappedLabel(note, size: 11, width: width)) }
        }
    }
    return rows + [toggleRow(section.autoCheck), toggleRow(section.autoInstall)]
}
