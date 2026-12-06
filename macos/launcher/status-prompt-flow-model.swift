// The prompt flow: one alert on screen at a time, what waits behind it, owner
// authentication after an Allow that needs it, and what happens when browxai
// or the app's own timer abandons a prompt. Pure; the coordinator
// (status-prompt-coordinator.swift) runs its effects against the presenter
// and the authenticator.
//
// Typed input passes through `alertReturned` into one `.answer` effect and is
// not kept: no phase, notice or waiting list holds it.

import Foundation

enum PromptUIEffect: Equatable {
    case show(id: String, PromptContent)
    /// Take the alert for `id` down. The presenter still reports its return.
    case abortAlert(id: String)
    case authenticate(id: String, reason: String)
    case cancelAuthentication(id: String)
    case answer(id: String, OperatorUIAnswer)
    case notice(String)
}

/// The server sends the next prompt only after the last one is answered or
/// dismissed, so `waiting` only holds a prompt that arrived while an alert was
/// coming down.
struct PromptFlow {
    enum Phase: Equatable {
        case idle
        /// The content is what the person sees, so a press acts on exactly that.
        case alert(OperatorRequest, PromptContent)
        /// The alert was told to come down; its return is still to arrive.
        case closing(id: String)
        case authenticating(OperatorRequest)
    }

    private(set) var phase: Phase = .idle
    private(set) var waiting: [OperatorRequest] = []
    let content: (OperatorRequest) -> PromptContent

    init(content: @escaping (OperatorRequest) -> PromptContent) {
        self.content = content
    }

    mutating func present(_ request: OperatorRequest) -> [PromptUIEffect] {
        guard promptIsShowable(request) else { return [.answer(id: request.id, OperatorUIAnswer(decision: request.refusal))] }
        guard phase == .idle else {
            waiting.append(request)
            return []
        }
        let shown = content(request)
        phase = .alert(request, shown)
        return [.show(id: request.id, shown)]
    }

    mutating func dismissed(id: String, cause: OperatorAbandonCause) -> [PromptUIEffect] {
        func notice(_ kind: OperatorPromptKind) -> [PromptUIEffect] {
            promptAbandonNotice(kind, cause).map { [PromptUIEffect.notice($0)] } ?? []
        }
        switch phase {
        case .alert(let r, _) where r.id == id:
            phase = .closing(id: id)
            return [.abortAlert(id: id)] + notice(r.kind)
        case .authenticating(let r) where r.id == id:
            phase = .idle
            return [.cancelAuthentication(id: id)] + notice(r.kind) + promote()
        default:
            guard let r = waiting.first(where: { $0.id == id }) else { return [] }
            waiting.removeAll { $0.id == id }
            return notice(r.kind)
        }
    }

    mutating func alertReturned(id: String, _ ret: PromptReturn) -> [PromptUIEffect] {
        switch phase {
        case .closing(let closing) where closing == id:
            phase = .idle
            return promote()
        case .alert(let r, let shown) where r.id == id:
            switch promptOutcome(r, shown, ret) {
            case .authenticate(let reason):
                phase = .authenticating(r)
                return [.authenticate(id: id, reason: reason)]
            case .answer(let answer, let notice):
                phase = .idle
                return [.answer(id: id, answer)] + (notice.map { [PromptUIEffect.notice($0)] } ?? []) + promote()
            }
        default:
            return []
        }
    }

    mutating func authenticationFinished(id: String, _ result: OwnerAuthenticationResult) -> [PromptUIEffect] {
        guard case .authenticating(let r) = phase, r.id == id else { return [] }
        phase = .idle
        if result == .authenticated { return [.answer(id: id, OperatorUIAnswer(decision: .approve))] + promote() }
        let notice = promptAuthenticationNotice(r, result).map { [PromptUIEffect.notice($0)] } ?? []
        return [.answer(id: id, OperatorUIAnswer(decision: .deny))] + notice + promote()
    }

    private mutating func promote() -> [PromptUIEffect] {
        guard phase == .idle, !waiting.isEmpty else { return [] }
        return present(waiting.removeFirst())
    }
}
