// Pure model for where the app's update stands (RFC 0022 sections 4.4, 4.5 and
// 4.8): one phase at a time and a fixed table of the moves between phases. The
// check (S2) moves between idle, checking, available and failed; the download,
// verification and install slices move through the rest of the table. A move the
// table does not list is refused and leaves the phase as it was.

import Foundation

enum UpdatePhaseKind: String, CaseIterable, Equatable {
    case idle
    case checking
    case available
    case downloading
    case verifying
    case ready
    case installing
    case failed
}

/// The phase with the version it is about. `failed` carries a stable code that
/// names the step that refused, never a value from a server answer.
enum UpdatePhase: Equatable {
    case idle
    case checking
    case available(version: String)
    case downloading(version: String)
    case verifying(version: String)
    case ready(version: String)
    case installing(version: String)
    case failed(code: String)

    var kind: UpdatePhaseKind {
        switch self {
        case .idle: return .idle
        case .checking: return .checking
        case .available: return .available
        case .downloading: return .downloading
        case .verifying: return .verifying
        case .ready: return .ready
        case .installing: return .installing
        case .failed: return .failed
        }
    }

    /// The version a phase from `available` to `installing` is about.
    var version: String? {
        switch self {
        case .available(let v), .downloading(let v), .verifying(let v), .ready(let v), .installing(let v): return v
        case .idle, .checking, .failed: return nil
        }
    }
}

/// Every allowed move. Read as: from the key, to any phase in the set.
///
/// - A check starts from any phase where nothing runs: idle, available, ready and
///   failed, so "Check for Updates..." works in each (section 4.8).
/// - A check ends idle (no update), available (an offer), ready (an offer for the
///   version already verified in staging) or failed.
/// - A download starts only from available, verification only after the
///   download, and ready only after verification.
/// - An install starts only from ready. Stopped before the swap, it goes back to
///   ready with the verified bundle still in staging; anything later that fails
///   is failed. A finished install ends this process, so no move leaves
///   installing for idle.
let updatePhaseMoves: [UpdatePhaseKind: Set<UpdatePhaseKind>] = [
    .idle: [.checking],
    .checking: [.idle, .available, .ready, .failed],
    .available: [.checking, .downloading],
    .downloading: [.verifying, .failed],
    .verifying: [.ready, .failed],
    .ready: [.checking, .installing],
    .installing: [.ready, .failed],
    .failed: [.checking],
]

/// True while a check, a download, a verification or an install runs. The
/// command and the button are disabled then (`updateCommandEnabled` in S3).
func updatePhaseIsBusy(_ phase: UpdatePhase) -> Bool {
    switch phase.kind {
    case .checking, .downloading, .verifying, .installing: return true
    case .idle, .available, .ready, .failed: return false
    }
}

struct IllegalUpdateMove: Error, Equatable {
    let from: UpdatePhaseKind
    let to: UpdatePhaseKind
}

/// Move from `phase` to `next`, or refuse. Besides the table, the chain from
/// available to installing keeps one version: a download, a verification, a
/// ready bundle and an install are all about the version that was offered.
func moveUpdatePhase(_ phase: UpdatePhase, to next: UpdatePhase) -> Result<UpdatePhase, IllegalUpdateMove> {
    let refused = IllegalUpdateMove(from: phase.kind, to: next.kind)
    guard updatePhaseMoves[phase.kind]?.contains(next.kind) == true else { return .failure(refused) }
    switch (phase.kind, next.kind) {
    case (.available, .downloading), (.downloading, .verifying), (.verifying, .ready),
        (.ready, .installing), (.installing, .ready):
        guard phase.version == next.version else { return .failure(refused) }
    default:
        break
    }
    if let v = next.version, v.isEmpty { return .failure(refused) }
    if case .failed(let code) = next, code.isEmpty { return .failure(refused) }
    return .success(next)
}
