// Runs the prompt flow (status-prompt-flow-model.swift) against three seams: the
// alert presenter, the owner authenticator and the installed-app name lookup.
// It is the operator host's prompt sink, so prompts and dismissals arrive here
// one at a time on the owner's queue (the main queue in the app), and answers go
// back to the server, which checks each one before it is sent.
//
// No AppKit here. status-prompt-alert.swift holds the NSAlert presenter and the
// LaunchServices name lookup; the self-check uses fakes.

import Foundation

/// Shows the alert. Called on the owner's queue.
protocol PromptPresenter: AnyObject {
    /// Put `content` up. `done` runs once, on the owner's queue, with how the
    /// alert came down. For an input, `text` holds what was typed, and the
    /// field is empty again by the time `done` runs.
    func show(_ content: PromptContent, done: @escaping (PromptReturn) -> Void)
    /// Take the alert that is up down. Its `done` then runs with `.abandoned`.
    func abort()
}

/// The name an installed app's bundle gives for a bundle id, or nil.
protocol ApprovalAppNames: AnyObject {
    func installedName(bundleID: String) -> String?
}

final class PromptCoordinator: OperatorPromptSink {
    private var flow: PromptFlow
    private let presenter: PromptPresenter
    private let authenticator: OwnerAuthenticator
    private let answer: (String, OperatorUIAnswer) -> Void
    private let onNotice: (String) -> Void

    init(
        presenter: PromptPresenter, authenticator: OwnerAuthenticator, names: ApprovalAppNames,
        answer: @escaping (String, OperatorUIAnswer) -> Void, onNotice: @escaping (String) -> Void
    ) {
        self.presenter = presenter
        self.authenticator = authenticator
        self.answer = answer
        self.onNotice = onNotice
        flow = PromptFlow { [weak names] request in
            // Only a well-formed bundle id is looked up.
            let installed = approvalIsShowable(request) ? names?.installedName(bundleID: request.app) : nil
            return buildPromptContent(request, installedName: installed)
        }
    }

    var phase: PromptFlow.Phase { flow.phase }

    func present(_ request: OperatorRequest) { run(flow.present(request)) }

    func dismiss(id: String, cause: OperatorAbandonCause) { run(flow.dismissed(id: id, cause: cause)) }

    private func run(_ effects: [PromptUIEffect]) {
        for effect in effects {
            switch effect {
            case .show(let id, let content):
                presenter.show(content) { [weak self] ret in
                    guard let self = self else { return }
                    self.run(self.flow.alertReturned(id: id, ret))
                }
            case .abortAlert:
                presenter.abort()
            case .authenticate(let id, let reason):
                authenticator.authenticate(reason: reason) { [weak self] result in
                    guard let self = self else { return }
                    self.run(self.flow.authenticationFinished(id: id, result))
                }
            case .cancelAuthentication:
                authenticator.cancel()
            case .answer(let id, let ui):
                // The app never sends a grant: an Allow covers one request.
                answer(id, OperatorUIAnswer(decision: ui.decision, value: ui.value))
            case .notice(let line):
                onNotice(line)
            }
        }
    }
}
