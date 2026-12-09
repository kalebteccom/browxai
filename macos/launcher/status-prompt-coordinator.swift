// Runs the prompt flow (status-prompt-flow-model.swift) against four seams:
// the alert presenter, the owner authenticator, the installed-app facts lookup
// (name + code-signing verification off the main queue), and the sealed
// Always-Allow writer (with cancellation support). It is the operator host's
// prompt sink, so prompts and dismissals arrive here one at a time on the
// owner's queue (the main queue in the app), and answers go back to the server,
// which checks each one before it is sent.
//
// No AppKit here. status-prompt-alert.swift holds the NSAlert presenter and
// status-desktop-app-facts-io.swift holds LaunchServices + Security.framework
// + sealed settings persistence; the self-check uses fakes.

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

/// No-op fail-closed Always-Allow writer used only when a caller does not wire
/// a real persistence store. Always reports `.failed` (or `.cancelled`).
final class UnavailableDesktopAlwaysAllowWriter: DesktopAlwaysAllowWriter {
    func persistAlwaysAllow(
        bundleID: String,
        cancel: PersistCancellationToken,
        completion: @escaping (DesktopAlwaysAllowPersistResult) -> Void
    ) {
        completion(cancel.isCancelled ? .cancelled : .failed)
    }
}

final class PromptCoordinator: OperatorPromptSink {
    private var flow: PromptFlow
    private let presenter: PromptPresenter
    private let authenticator: DesktopOwnerAuthenticator
    private let facts: DesktopAppFactsProvider
    private let factsTimeout: TimeInterval
    private let persister: DesktopAlwaysAllowWriter
    private let answer: (String, OperatorUIAnswer) -> Void
    private let onNotice: (String) -> Void
    private var persistTokens: [String: PersistCancellationToken] = [:]
    private var cancelledFactsIds: Set<String> = []

    init(
        presenter: PromptPresenter,
        authenticator: DesktopOwnerAuthenticator,
        facts: DesktopAppFactsProvider,
        factsTimeout: TimeInterval = desktopAppFactsTimeoutSeconds,
        persister: DesktopAlwaysAllowWriter = UnavailableDesktopAlwaysAllowWriter(),
        strings: AppStrings = .mainBundle,
        alwaysAllowOfferEnabled: Bool = desktopAlwaysAllowOfferEnabled,
        highReachAlwaysAllowEnabled: Bool = desktopHighReachAlwaysAllowEnabled,
        answer: @escaping (String, OperatorUIAnswer) -> Void,
        onNotice: @escaping (String) -> Void
    ) {
        self.presenter = presenter
        self.authenticator = authenticator
        self.facts = facts
        self.factsTimeout = factsTimeout
        self.persister = persister
        self.answer = answer
        self.onNotice = onNotice
        flow = PromptFlow(
            strings: strings,
            alwaysAllowOfferEnabled: alwaysAllowOfferEnabled,
            highReachAlwaysAllowEnabled: highReachAlwaysAllowEnabled,
            asyncContent: { request, appFacts in
                buildPromptContent(
                    request, facts: appFacts, strings: strings,
                    alwaysAllowOfferEnabled: alwaysAllowOfferEnabled,
                    highReachAlwaysAllowEnabled: highReachAlwaysAllowEnabled)
            })
    }

    var phase: PromptFlow.Phase { flow.phase }

    func present(_ request: OperatorRequest) { run(flow.present(request)) }

    func dismiss(id: String, cause: OperatorAbandonCause) { run(flow.dismissed(id: id, cause: cause)) }

    private func run(_ effects: [PromptUIEffect]) {
        for effect in effects {
            switch effect {
            case .resolveAppFacts(let id, let bundleID):
                cancelledFactsIds.remove(id)
                facts.resolveAppFacts(bundleID: bundleID, timeout: factsTimeout) { [weak self] appFacts in
                    guard let self = self else { return }
                    if self.cancelledFactsIds.remove(id) != nil { return }
                    self.run(self.flow.factsResolved(id: id, appFacts))
                }
            case .cancelAppFacts(let id):
                cancelledFactsIds.insert(id)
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
            case .persistAlwaysAllow(let id, let bundleID):
                let token = PersistCancellationToken()
                persistTokens[id] = token
                persister.persistAlwaysAllow(bundleID: bundleID, cancel: token) { [weak self] result in
                    guard let self = self else { return }
                    self.persistTokens.removeValue(forKey: id)
                    self.run(self.flow.persistenceFinished(id: id, result))
                }
            case .cancelPersistence(let id):
                persistTokens[id]?.cancel()
            case .answer(let id, let ui):
                // The app never sends a grant: an Allow covers one request
                // (plus an optional `remember` result after sealed persistence).
                answer(id, OperatorUIAnswer(decision: ui.decision, value: ui.value, remember: ui.remember))
            case .notice(let line):
                onNotice(line)
            }
        }
    }
}
