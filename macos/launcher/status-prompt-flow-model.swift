// The prompt flow: one alert on screen at a time, what waits behind it, async
// background app-facts resolution with bounded timeout, owner authentication
// after an Allow that needs it, write-then-answer sealed persistence when
// "Always allow" is checked (RFC 0025 section 3.6) with cancellation and
// never-silent late-save notices, and what happens when browxai or the app's
// own timer abandons a prompt. Pure; the coordinator
// (status-prompt-coordinator.swift) runs its effects against the presenter,
// the authenticator, the app facts provider, and the sealed settings writer.
//
// Typed input passes through `alertReturned` into one `.answer` effect and is
// not kept: no phase, notice or waiting list holds it.

import Foundation

enum PromptUIEffect: Equatable {
    /// Resolve installed app name and code-signing facts off the main queue.
    case resolveAppFacts(id: String, bundleID: String)
    /// Abandon an in-flight app-facts lookup for `id`.
    case cancelAppFacts(id: String)
    case show(id: String, PromptContent)
    /// Take the alert for `id` down. The presenter still reports its return.
    case abortAlert(id: String)
    case authenticate(id: String, reason: String)
    case cancelAuthentication(id: String)
    /// Persist `bundleID` into sealed `daemon-settings.json` BEFORE answering
    /// the prompt (RFC 0025 section 3.6 step 3).
    case persistAlwaysAllow(id: String, bundleID: String)
    /// Request cancellation of an in-flight sealed settings persist for `id`.
    case cancelPersistence(id: String)
    case answer(id: String, OperatorUIAnswer)
    case notice(String)
}

/// The server sends the next prompt only after the last one is answered or
/// dismissed, so `waiting` only holds a prompt that arrived while an alert was
/// coming down.
struct PromptFlow {
    enum Phase: Equatable {
        case idle
        /// Resolving desktop app name and code-signing facts off the main queue.
        case resolvingFacts(OperatorRequest)
        /// The content is what the person sees, so a press acts on exactly that.
        case alert(OperatorRequest, PromptContent)
        /// The alert was told to come down; its return is still to arrive.
        case closing(id: String)
        /// Owner authentication is running. `rememberAlways` holds the checkbox
        /// state captured at the moment Allow was pressed.
        case authenticating(OperatorRequest, rememberAlways: Bool, appName: String)
        /// Sealed settings write-and-verify is running before answering
        /// `approve` with `remember: "saved" | "failed"` (RFC 0025 section 3.6).
        case persisting(OperatorRequest, appName: String)
    }

    private(set) var phase: Phase = .idle
    private(set) var waiting: [OperatorRequest] = []
    /// Abandoned in-flight persistence operations (`id -> appName`) so a disk
    /// write that already committed before cancellation still posts a visible
    /// saved notice and is never silent. Bounded to 32 entries.
    private var abandonedPersisting: [String: String] = [:]
    private var abandonedPersistingOrder: [String] = []
    private static let abandonedPersistingCap = 32

    let strings: AppStrings
    let alwaysAllowOfferEnabled: Bool
    let highReachAlwaysAllowEnabled: Bool
    private let asyncDesktopFacts: Bool
    private let buildContent: (OperatorRequest, DesktopAppFacts) -> PromptContent

    /// Synchronous-content initializer for pure flow tests that construct
    /// `PromptContent` directly without an async facts lookup phase.
    init(
        strings: AppStrings = .mainBundle,
        alwaysAllowOfferEnabled: Bool = desktopAlwaysAllowOfferEnabled,
        highReachAlwaysAllowEnabled: Bool = desktopHighReachAlwaysAllowEnabled,
        content: @escaping (OperatorRequest) -> PromptContent
    ) {
        self.strings = strings
        self.alwaysAllowOfferEnabled = alwaysAllowOfferEnabled
        self.highReachAlwaysAllowEnabled = highReachAlwaysAllowEnabled
        self.asyncDesktopFacts = false
        self.buildContent = { req, _ in content(req) }
    }

    /// Async-facts initializer used by `PromptCoordinator` and async-facts
    /// tests so desktop app signature inspection runs off the main queue.
    init(
        strings: AppStrings = .mainBundle,
        alwaysAllowOfferEnabled: Bool = desktopAlwaysAllowOfferEnabled,
        highReachAlwaysAllowEnabled: Bool = desktopHighReachAlwaysAllowEnabled,
        asyncContent: @escaping (OperatorRequest, DesktopAppFacts) -> PromptContent
    ) {
        self.strings = strings
        self.alwaysAllowOfferEnabled = alwaysAllowOfferEnabled
        self.highReachAlwaysAllowEnabled = highReachAlwaysAllowEnabled
        self.asyncDesktopFacts = true
        self.buildContent = asyncContent
    }

    mutating func present(_ request: OperatorRequest) -> [PromptUIEffect] {
        guard promptIsShowable(request) else { return [.answer(id: request.id, OperatorUIAnswer(decision: request.refusal))] }
        guard phase == .idle else {
            waiting.append(request)
            return []
        }
        if asyncDesktopFacts && approvalIsShowable(request) {
            phase = .resolvingFacts(request)
            return [.resolveAppFacts(id: request.id, bundleID: request.app)]
        }
        let shown = buildContent(request, DesktopAppFacts())
        phase = .alert(request, shown)
        return [.show(id: request.id, shown)]
    }

    mutating func factsResolved(id: String, _ facts: DesktopAppFacts) -> [PromptUIEffect] {
        guard case .resolvingFacts(let r) = phase, r.id == id else { return [] }
        let shown = buildContent(r, facts)
        phase = .alert(r, shown)
        return [.show(id: id, shown)]
    }

    mutating func dismissed(id: String, cause: OperatorAbandonCause) -> [PromptUIEffect] {
        func notice(_ kind: OperatorPromptKind) -> [PromptUIEffect] {
            promptAbandonNotice(kind, cause, strings: strings).map { [PromptUIEffect.notice($0)] } ?? []
        }
        switch phase {
        case .resolvingFacts(let r) where r.id == id:
            phase = .idle
            return [.cancelAppFacts(id: id)] + notice(r.kind) + promote()
        case .alert(let r, _) where r.id == id:
            phase = .closing(id: id)
            return [.abortAlert(id: id)] + notice(r.kind)
        case .authenticating(let r, _, _) where r.id == id:
            phase = .idle
            return [.cancelAuthentication(id: id)] + notice(r.kind) + promote()
        case .persisting(let r, let appName) where r.id == id:
            recordAbandonedPersist(id: id, appName: appName)
            phase = .idle
            return [.cancelPersistence(id: id)] + notice(r.kind) + promote()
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
            switch promptOutcome(
                r, shown, ret, strings: strings, alwaysAllowOfferEnabled: alwaysAllowOfferEnabled,
                highReachAlwaysAllowEnabled: highReachAlwaysAllowEnabled)
            {
            case .authenticate(let reason, let rememberAlways):
                let name = shown.appName ?? strings.text("prompt.appNameFallback")
                phase = .authenticating(r, rememberAlways: rememberAlways, appName: name)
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
        guard case .authenticating(let r, let rememberAlways, let appName) = phase, r.id == id else { return [] }
        if result != .authenticated {
            phase = .idle
            let notice = promptAuthenticationNotice(r, result, strings: strings).map { [PromptUIEffect.notice($0)] } ?? []
            return [.answer(id: id, OperatorUIAnswer(decision: .deny))] + notice + promote()
        }
        // RFC 0025 section 3.6: write-then-answer. Only persist when the box
        // was offered and checked AND the request is still eligible.
        let highReachAllowed = highReachAlwaysAllowEnabled
            || (r.category.isEmpty && desktopHighReachCategory(r.app) == nil)
        if alwaysAllowOfferEnabled && rememberAlways && r.rememberable && approvalIsShowable(r)
            && highReachAllowed && !isBuiltInPermabanned(r.app)
        {
            phase = .persisting(r, appName: appName)
            return [.persistAlwaysAllow(id: id, bundleID: r.app)]
        }
        phase = .idle
        return [.answer(id: id, OperatorUIAnswer(decision: .approve))] + promote()
    }

    mutating func persistenceFinished(id: String, _ result: DesktopAlwaysAllowPersistResult) -> [PromptUIEffect] {
        if case .persisting(let r, let appName) = phase, r.id == id {
            phase = .idle
            if result == .cancelled {
                return promote()
            }
            let remember: OperatorRemember = result == .saved ? .saved : .failed
            let notice = result == .saved
                ? desktopPersistSavedNotice(appName: appName, strings: strings)
                : desktopPersistFailedNotice(appName: appName, strings: strings)
            return [.answer(id: id, OperatorUIAnswer(decision: .approve, remember: remember)), .notice(notice)] + promote()
        }
        if let appName = abandonedPersisting.removeValue(forKey: id) {
            abandonedPersistingOrder.removeAll { $0 == id }
            // Never silent: if a disk write had already committed before the
            // prompt was dismissed, still notify the person without sending a
            // duplicate answer.
            if result == .saved {
                return [.notice(desktopPersistSavedNotice(appName: appName, strings: strings))]
            }
        }
        return []
    }

    private mutating func recordAbandonedPersist(id: String, appName: String) {
        abandonedPersisting[id] = appName
        abandonedPersistingOrder.removeAll { $0 == id }
        abandonedPersistingOrder.append(id)
        while abandonedPersistingOrder.count > Self.abandonedPersistingCap {
            let oldest = abandonedPersistingOrder.removeFirst()
            abandonedPersisting.removeValue(forKey: oldest)
        }
    }

    private mutating func promote() -> [PromptUIEffect] {
        guard phase == .idle, !waiting.isEmpty else { return [] }
        return present(waiting.removeFirst())
    }
}
