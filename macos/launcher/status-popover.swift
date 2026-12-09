// AppKit view for the Browxai.app status popover (macOS 12 compatible, no SwiftUI).
//
// Renders a PopoverModel: header with the mark, headline and the background service
// switch, one row per component, an optional feedback line, and a footer. The view
// holds no state of its own; every refresh rebuilds the stack from the model.

import AppKit
import Foundation

let statusPopoverWidth: CGFloat = 320

/// Anything a row can hand to its controller when clicked or flipped.
protocol RowActionCarrying: AnyObject {
    var rowAction: MenuRow.Action { get }
}

final class ActionButton: NSButton, RowActionCarrying {
    var rowAction: MenuRow.Action = .none
}

final class ActionSwitch: NSSwitch, RowActionCarrying {
    var rowAction: MenuRow.Action = .none
}

func makeLabel(
    _ text: String, font: NSFont, color: NSColor, lines: Int = 1
) -> NSTextField {
    let field = NSTextField(wrappingLabelWithString: text)
    field.font = font
    field.textColor = color
    field.maximumNumberOfLines = lines
    field.lineBreakMode = lines > 1 ? .byWordWrapping : .byTruncatingTail
    field.isSelectable = false
    field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    return field
}

func popoverStateColor(_ state: PopoverRowState) -> NSColor {
    switch state {
    case .ok: return .systemGreen
    case .warning: return .systemOrange
    case .off: return .systemGray
    case .unknown: return NSColor.systemGray.withAlphaComponent(0.45)
    }
}

func popoverHealthTint(_ health: OverallHealth) -> NSColor {
    switch health {
    case .healthy: return .labelColor
    case .attention: return .systemOrange
    case .stopped: return .secondaryLabelColor
    }
}

func makeComponentRow(_ row: PopoverRow, width: CGFloat, target: AnyObject, action: Selector) -> NSView {
    let dot = NSView()
    dot.wantsLayer = true
    dot.layer?.cornerRadius = 4
    dot.layer?.backgroundColor = popoverStateColor(row.state).cgColor
    dot.translatesAutoresizingMaskIntoConstraints = false
    dot.widthAnchor.constraint(equalToConstant: 8).isActive = true
    dot.heightAnchor.constraint(equalToConstant: 8).isActive = true

    let title = makeLabel(row.title, font: .systemFont(ofSize: 13), color: .labelColor)
    let detail = makeLabel(
        row.detail, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 2)
    let texts = NSStackView(views: [title, detail])
    texts.orientation = .vertical
    texts.alignment = .leading
    texts.spacing = 1

    let spacer = NSView()
    spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    spacer.setContentCompressionResistancePriority(NSLayoutConstraint.Priority(1), for: .horizontal)
    var views: [NSView] = [dot, texts, spacer]
    if case .toggle(let isOn) = row.control {
        let toggle = ActionSwitch()
        toggle.rowAction = row.action
        toggle.state = isOn ? .on : .off
        toggle.isEnabled = row.actionEnabled
        toggle.target = target
        toggle.action = action
        toggle.setContentHuggingPriority(.required, for: .horizontal)
        views.append(toggle)
    } else if let actionTitle = row.actionTitle {
        let button = ActionButton(
            title: actionTitle, target: target, action: action)
        button.rowAction = row.action
        button.bezelStyle = .rounded
        button.controlSize = .small
        button.isEnabled = row.actionEnabled
        button.setContentHuggingPriority(.required, for: .horizontal)
        views.append(button)
    }
    let stack = NSStackView(views: views)
    stack.orientation = .horizontal
    stack.alignment = .centerY
    stack.spacing = 10
    stack.translatesAutoresizingMaskIntoConstraints = false
    stack.widthAnchor.constraint(equalToConstant: width).isActive = true
    return stack
}


final class StatusPopoverViewController: NSViewController {
    var onAction: ((MenuRow.Action) -> Void)?

    private let root = NSStackView()
    private var currentModel: PopoverModel?

    override func loadView() {
        let container = NSView(frame: NSRect(x: 0, y: 0, width: statusPopoverWidth, height: 200))
        root.orientation = .vertical
        root.alignment = .leading
        root.spacing = 10
        root.edgeInsets = NSEdgeInsets(top: 14, left: 16, bottom: 12, right: 16)
        root.translatesAutoresizingMaskIntoConstraints = false
        container.addSubview(root)
        NSLayoutConstraint.activate([
            root.topAnchor.constraint(equalTo: container.topAnchor),
            root.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            root.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            container.widthAnchor.constraint(equalToConstant: statusPopoverWidth),
        ])
        view = container
    }

    func update(_ model: PopoverModel) {
        currentModel = model
        _ = view  // force loadView
        for v in root.arrangedSubviews {
            root.removeArrangedSubview(v)
            v.removeFromSuperview()
        }
        let inner = statusPopoverWidth - 32

        if let finishSetup = model.finishSetupLine, !finishSetup.isEmpty {
            let setupRow = PopoverRow(
                title: finishSetup,
                detail: "Pick up where you left off",
                state: .off,
                actionTitle: "Continue",
                action: .resumeOnboarding,
                actionEnabled: true
            )
            root.addArrangedSubview(makeRow(setupRow, width: inner))
            root.addArrangedSubview(makeSeparator(width: inner))
        }
        root.addArrangedSubview(makeHeader(model, width: inner))
        root.addArrangedSubview(makeSeparator(width: inner))
        for row in model.rows {
            root.addArrangedSubview(makeRow(row, width: inner))
        }
        if let feedback = model.feedback {
            root.addArrangedSubview(makeSeparator(width: inner))
            let label = makeLabel(
                feedback, font: .systemFont(ofSize: 11), color: .secondaryLabelColor, lines: 3)
            label.preferredMaxLayoutWidth = inner
            root.addArrangedSubview(label)
            if let title = model.feedbackActionTitle {
                let button = ActionButton(title: title, target: self, action: #selector(rowButtonClicked(_:)))
                button.rowAction = model.feedbackAction
                button.bezelStyle = .rounded
                button.controlSize = .small
                root.addArrangedSubview(button)
            }
        }
        root.addArrangedSubview(makeSeparator(width: inner))
        if let hint = model.updateHint {
            // A plain link-style line: it opens the Updates section and installs nothing.
            let link = ActionButton(title: hint, target: self, action: #selector(rowButtonClicked(_:)))
            link.rowAction = .showUpdates
            link.isBordered = false
            link.font = .systemFont(ofSize: 11)
            link.contentTintColor = .secondaryLabelColor
            link.setAccessibilityLabel("\(hint). Show the Updates section")
            root.addArrangedSubview(link)
        }
        root.addArrangedSubview(makeFooter(model, width: inner))

        view.layoutSubtreeIfNeeded()
        let height = root.fittingSize.height
        preferredContentSize = NSSize(width: statusPopoverWidth, height: height)
        view.setFrameSize(NSSize(width: statusPopoverWidth, height: height))
    }

    // MARK: - Pieces

    private func makeSeparator(width: CGFloat) -> NSView {
        let box = NSBox()
        box.boxType = .separator
        box.translatesAutoresizingMaskIntoConstraints = false
        box.widthAnchor.constraint(equalToConstant: width).isActive = true
        return box
    }

    private func makeHeader(_ model: PopoverModel, width: CGFloat) -> NSView {
        let mark = NSImageView(image: makeBrowxaiMarkTemplateImage(pointSize: 30))
        mark.contentTintColor = popoverHealthTint(model.health)
        mark.translatesAutoresizingMaskIntoConstraints = false
        mark.widthAnchor.constraint(equalToConstant: 30).isActive = true
        mark.heightAnchor.constraint(equalToConstant: 30).isActive = true

        let headline = makeLabel(
            model.headline, font: .systemFont(ofSize: 14, weight: .semibold), color: .labelColor)
        let subline = makeLabel(
            model.subline, font: .systemFont(ofSize: 12), color: .secondaryLabelColor, lines: 2)
        let texts = NSStackView(views: [headline, subline])
        texts.orientation = .vertical
        texts.alignment = .leading
        texts.spacing = 2

        let toggle = NSSwitch()
        toggle.state = model.serviceOn ? .on : .off
        toggle.isEnabled = model.serviceToggleEnabled
        toggle.target = self
        toggle.action = #selector(serviceSwitchChanged(_:))
        toggle.setContentHuggingPriority(.required, for: .horizontal)

        let row = NSStackView(views: [mark, texts, toggle])
        row.orientation = .horizontal
        row.alignment = .centerY
        row.spacing = 10
        row.translatesAutoresizingMaskIntoConstraints = false
        row.widthAnchor.constraint(equalToConstant: width).isActive = true
        return row
    }

    private func makeRow(_ row: PopoverRow, width: CGFloat) -> NSView {
        makeComponentRow(row, width: width, target: self, action: #selector(rowButtonClicked(_:)))
    }

    private func makeFooter(_ model: PopoverModel, width: CGFloat) -> NSView {
        let version = makeLabel(
            model.footer, font: .systemFont(ofSize: 11), color: .tertiaryLabelColor)
        let quit = ActionButton(
            title: "Quit", target: self, action: #selector(rowButtonClicked(_:)))
        quit.rowAction = .quit
        quit.bezelStyle = .rounded
        quit.controlSize = .small
        quit.setContentHuggingPriority(.required, for: .horizontal)
        let spacer = NSView()
        spacer.setContentHuggingPriority(NSLayoutConstraint.Priority(1), for: .horizontal)
        let open = ActionButton(
            title: "Open Browxai", target: self, action: #selector(rowButtonClicked(_:)))
        open.rowAction = .openCompanion
        open.bezelStyle = .rounded
        open.controlSize = .small
        open.setContentHuggingPriority(.required, for: .horizontal)
        let stack = NSStackView(views: [version, spacer, open, quit])
        stack.orientation = .horizontal
        stack.alignment = .centerY
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.widthAnchor.constraint(equalToConstant: width).isActive = true
        return stack
    }

    // MARK: - Actions

    @objc private func serviceSwitchChanged(_ sender: NSSwitch) {
        guard let model = currentModel else { return }
        onAction?(model.serviceToggleAction)
    }

    @objc private func rowButtonClicked(_ sender: Any) {
        if let carrier = sender as? RowActionCarrying { onAction?(carrier.rowAction) }
    }
}
