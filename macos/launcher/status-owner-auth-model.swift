// Pure model for the owner authentication the Capabilities pane asks for before
// it turns on a capability that removes a check that asks the person
// (`self-approval`, `human-gate-override`). No AppKit and no LocalAuthentication:
// the authenticator is injected, so status-model-check.swift drives the whole
// flow with a fake. status-owner-auth.swift holds the thin LAContext adapter.
//
// Order for one change: the confirmation sheet, then authentication when the
// write turns a human-gate capability on, then the write. Turning one off, and
// every other change, skips authentication. A cancelled, failed or unavailable
// authentication writes nothing.
//
// What this protects: the click in the companion window. A same-user process
// that writes daemon-settings.json directly is outside it, as the threat model
// says for every file the launcher reads.

import Foundation

/// What the system authentication sheet returned.
enum OwnerAuthenticationResult: Equatable {
    case authenticated
    /// The person cancelled the sheet, or the system or app cancelled it.
    case cancelled
    /// The sheet ran and the person did not authenticate.
    case failed
    /// The Mac could not ask: no login password set, or the policy cannot run.
    case unavailable
}

/// Non-forgeable, single-use, change-bound proof token minted ONLY when
/// `OwnerAuthenticator.authenticate` returns `.authenticated`.
///
/// SECURITY:
/// - `init` is `fileprivate` to this file, so no caller can synthesize a proof.
/// - Bound to `changeDigest` (canonical SHA-256 fingerprint of the prepared
///   operation, sorted target bundle IDs, and expected signer team IDs).
/// - `final class` with an `NSLock`-guarded `consumed` flag: calling `consume`
///   succeeds AT MOST ONCE and only when `expectedDigest == changeDigest`,
///   blocking replay and cross-change reuse.
final class OwnerAuthProof: Equatable {
    let reason: String
    let changeDigest: String
    private let lock = NSLock()
    private var consumed = false

    fileprivate init(reason: String, changeDigest: String) {
        self.reason = reason
        self.changeDigest = changeDigest
    }

    /// Atomically verify `expectedDigest` and consume this proof token.
    /// Returns true on the first matching call only; every subsequent call or
    /// mismatched digest returns false.
    func consume(expectedDigest: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !consumed, !changeDigest.isEmpty, changeDigest == expectedDigest else {
            return false
        }
        consumed = true
        return true
    }

    var isConsumed: Bool {
        lock.lock()
        defer { lock.unlock() }
        return consumed
    }

    static func == (lhs: OwnerAuthProof, rhs: OwnerAuthProof) -> Bool {
        lhs === rhs
    }
}

/// Result of authenticating the Mac owner for a widening write that requires a
/// non-forgeable, single-use `OwnerAuthProof`.
enum OwnerAuthProofResult: Equatable {
    case authenticated(OwnerAuthProof)
    case cancelled
    case failed
    case unavailable
}

/// Run `authenticator.authenticate(reason:)` and mint a non-forgeable,
/// single-use `OwnerAuthProof` bound to `changeDigest` ONLY when the system
/// sheet reports `.authenticated`.
func authenticateForOwnerProof(
    authenticator: OwnerAuthenticator,
    reason: String,
    changeDigest: String,
    completion: @escaping (OwnerAuthProofResult) -> Void
) {
    var answered = false
    authenticator.authenticate(reason: reason) { result in
        guard !answered else { return }
        answered = true
        switch result {
        case .authenticated:
            completion(.authenticated(OwnerAuthProof(reason: reason, changeDigest: changeDigest)))
        case .cancelled:
            completion(.cancelled)
        case .failed:
            completion(.failed)
        case .unavailable:
            completion(.unavailable)
        }
    }
}

/// Asks the person at the Mac to authenticate as its owner (Touch ID, a paired
/// Apple Watch or the login password). `completion` runs once, on the main thread.
protocol OwnerAuthenticator {
    func authenticate(reason: String, completion: @escaping (OwnerAuthenticationResult) -> Void)
    /// Take down a sheet that is up. Its completion may still run, with
    /// `.cancelled`; a caller that cancelled ignores it.
    func cancel()
}

/// Alias used by the desktop prompt flow (RFC 0025 Slice P5).
typealias DesktopOwnerAuthenticator = OwnerAuthenticator

extension OwnerAuthenticator {
    func cancel() {}
}

/// The reason the system sheet shows. macOS prints it as
/// "Browxai is trying to <reason>.", so it is a lowercase verb phrase with no
/// closing full stop. It names the capability and the file, and nothing else.
func ownerAuthenticationReason(_ names: [String]) -> String {
    "turn on \(spokenList(names)) in its settings file"
}

/// Human-gate capabilities the settings file write turns on: in the new list and
/// not in the list the pane read. An `expected` file that does not parse counts
/// as no list, so every human-gate name in the new list needs authentication.
func humanGateCapabilitiesTurnedOn(_ settings: DaemonSettings, expected: Data?) -> [String] {
    var before: [String] = []
    if let data = expected, case .success(let old) = parseDaemonSettings(data) { before = old.capabilities ?? [] }
    return (settings.capabilities ?? []).filter {
        capabilityTier($0)?.turningOnNeedsOwnerAuthentication == true && !before.contains($0)
    }
}

/// Human-gate capabilities a saved list removal lets through: the ceiling holds
/// them and `user.capabilities` leaves them out. A project list wins over the
/// user list, so with one set the removal turns nothing on.
func humanGateCapabilitiesReleased(ceiling: [String], saved: Data) -> [String] {
    guard case .success(let lists) = parseSavedConfig(saved), lists.project == nil, let user = lists.user else { return [] }
    return ceiling.filter { capabilityTier($0)?.turningOnNeedsOwnerAuthentication == true && !user.contains($0) }
}

/// The human-gate capabilities a write turns on. Empty when it needs no
/// authentication. Derived from the write itself, so a prepared change cannot
/// skip the check by leaving a flag out.
func capabilityWriteTurnsOnHumanGate(_ write: CapabilityPaneWrite) -> [String] {
    switch write {
    case .settingsFile(let settings, let expected):
        return humanGateCapabilitiesTurnedOn(settings, expected: expected)
    case .removeSavedList(_, let ceiling, _, let expected):
        return humanGateCapabilitiesReleased(ceiling: ceiling, saved: expected)
    case .turnOn(let name, let savedList, let settings, let expected):
        // Either step can turn a human-gate capability on: the settings file
        // adds it to the ceiling, the saved list stops leaving it out.
        var names = settings.map { humanGateCapabilitiesTurnedOn($0, expected: expected) } ?? []
        if savedList.writes, capabilityTier(name)?.turningOnNeedsOwnerAuthentication == true, !names.contains(name) {
            names.append(name)
        }
        return names
    }
}

/// The paragraph the confirmation sheet adds when the write needs authentication.
func ownerAuthenticationSheetParagraph(_ names: [String]) -> String {
    "After you confirm, macOS asks for Touch ID, your Apple Watch or your login password. Browxai saves nothing unless that succeeds."
        + (names.count == 1 ? "" : " It covers \(spokenList(names)).")
}

/// The line the pane shows when authentication did not succeed. Nil for success.
func ownerAuthenticationRefusal(_ result: OwnerAuthenticationResult, names: [String]) -> String? {
    let what = spokenList(names)
    let stays = names.count == 1 ? "stays" : "stay"
    switch result {
    case .authenticated:
        return nil
    case .cancelled:
        return "Authentication was cancelled, so \(what) \(stays) off. Nothing was changed."
    case .failed:
        return "Authentication did not succeed, so \(what) \(stays) off. Nothing was changed."
    case .unavailable:
        return "This Mac could not ask for Touch ID or your login password, so \(what) \(stays) off. Nothing was changed."
    }
}

/// How one confirmed change ended before the write.
enum CapabilityChangeGateOutcome: Equatable {
    /// The person cancelled the confirmation sheet. Nothing was written.
    case cancelled
    /// Authentication did not succeed. Nothing was written; the line says why.
    case refused(String)
    /// Write now. `authenticated` is true when the owner authenticated for it.
    case proceed(authenticated: Bool)
}

/// Drive one prepared change through the confirmation sheet and, when the write
/// turns a human-gate capability on, owner authentication. `completion` runs
/// once. The caller writes only on `.proceed`. `authenticating` runs just before
/// the system sheet opens, so the pane can show it is waiting.
func runCapabilityChangeGate(
    _ prepared: PreparedCapabilityChange,
    confirm: (PreparedCapabilityChange) -> Bool,
    authenticator: OwnerAuthenticator,
    authenticating: () -> Void = {},
    completion: @escaping (CapabilityChangeGateOutcome) -> Void
) {
    guard confirm(prepared) else {
        completion(.cancelled)
        return
    }
    let names = capabilityWriteTurnsOnHumanGate(prepared.write)
    guard !names.isEmpty else {
        completion(.proceed(authenticated: false))
        return
    }
    authenticating()
    var answered = false
    authenticator.authenticate(reason: ownerAuthenticationReason(names)) { result in
        guard !answered else { return }
        answered = true
        if let refusal = ownerAuthenticationRefusal(result, names: names) {
            completion(.refused(refusal))
        } else {
            completion(.proceed(authenticated: true))
        }
    }
}
