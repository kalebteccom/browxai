// Runs the approval flow (status-approval-model.swift) against three seams: the
// alert presenter, the owner authenticator and the installed-app name lookup.
// It is the operator host's prompt sink, so prompts and dismissals arrive here
// one at a time on the owner's queue (the main queue in the app), and answers go
// back to the server, which checks each one before it is sent.
//
// No AppKit here. status-approval-alert.swift holds the NSAlert presenter and
// the LaunchServices name lookup; the self-check uses fakes.

import Foundation

/// Shows the alert. Called on the owner's queue.
protocol ApprovalAlertPresenter: AnyObject {
    /// Put `content` up. `done` runs once, on the owner's queue, with how the
    /// alert came down.
    func show(_ content: ApprovalAlertContent, done: @escaping (ApprovalAlertReturn) -> Void)
    /// Take the alert that is up down. Its `done` then runs with `.abandoned`.
    func abort()
}

/// The name an installed app's bundle gives for a bundle id, or nil.
protocol ApprovalAppNames: AnyObject {
    func installedName(bundleID: String) -> String?
}

final class ApprovalCoordinator: OperatorPromptSink {
    private var flow: ApprovalFlow
    private let presenter: ApprovalAlertPresenter
    private let authenticator: OwnerAuthenticator
    private let answer: (String, OperatorUIAnswer) -> Void
    private let onNotice: (String) -> Void

    init(
        presenter: ApprovalAlertPresenter, authenticator: OwnerAuthenticator, names: ApprovalAppNames,
        answer: @escaping (String, OperatorUIAnswer) -> Void, onNotice: @escaping (String) -> Void
    ) {
        self.presenter = presenter
        self.authenticator = authenticator
        self.answer = answer
        self.onNotice = onNotice
        flow = ApprovalFlow { [weak names] request in
            buildApprovalAlert(request, installedName: names?.installedName(bundleID: request.app))
        }
    }

    var phase: ApprovalFlow.Phase { flow.phase }

    func present(_ request: OperatorRequest) { run(flow.present(request)) }

    func dismiss(id: String, cause: OperatorAbandonCause) { run(flow.dismissed(id: id, cause: cause)) }

    private func run(_ effects: [ApprovalUIEffect]) {
        for effect in effects {
            switch effect {
            case .show(let id, let content):
                presenter.show(content) { [weak self] choice in
                    guard let self = self else { return }
                    self.run(self.flow.alertReturned(id: id, choice))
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
            case .answer(let id, let decision):
                answer(id, OperatorUIAnswer(decision: decision))
            case .notice(let line):
                onNotice(line)
            }
        }
    }
}
