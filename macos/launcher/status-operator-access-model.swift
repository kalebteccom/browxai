// Who may use the operator channel's socket, and where its files live. Pure:
// status-operator-io.swift reads the facts from the kernel and the code
// signature and calls in here.
//
// The token's HMAC proof is the primary check. The peer checks below run
// first, on every accepted connection, as defense in depth:
//
//   P1  the peer's user id (getpeereid) is the app's user.
//   P2  the kernel gave the peer's audit token (LOCAL_PEERTOKEN) and its pid.
//       Only a macOS that does not know that option falls back to
//       LOCAL_PEERPID (`operatorPeerLookup`).
//   P3  that process's executable (proc_pidpath_audittoken, or proc_pidpath on
//       the fallback), resolved, is the running app's own
//       `Contents/Resources/node/bin/node`, resolved.
//   P4  the running app is signed with a team id. An ad hoc or unsigned app has
//       no team to hold the peer to, so it refuses every peer.
//   P5  the process named by that audit token (or pid) satisfies the
//       Developer ID requirement for
//       `com.kalebtec.browxai.node` with the running app's team.
//
// Token and socket rules:
//
//   T1  a fresh 128-bit token, as 32 lower-case hex digits, per start of the
//       menu-bar app; never a command line argument, an environment variable set
//       with launchctl, a log line or an error message.
//   T2  the token file and the socket sit in one private directory: a real
//       directory, owned by the user, mode 0700, below a trusted chain.
//   T3  the token file is the user's own regular file at mode 0600.
//   T4  at start the socket path is replaced: a stale entry is unlinked only when
//       it is a socket the user owns. Anything else there refuses the start.
//   T5  a node process holding an older token fails the handshake (browxai
//       closes the channel for good when the app's proof does not match), so
//       the launcher restarts it to pick up the new token.

import Foundation

/// The code signing identifier of the bundled node binary.
let operatorDaemonSigningIdentifier = "com.kalebtec.browxai.node"
/// Relative to the home directory, under the launcher's application support folder.
let operatorDirectoryRelativePath = "Library/Application Support/Browxai/operator"
let operatorSocketFileName = "operator.sock"
let operatorTokenFileName = "operator.token"
/// `sockaddr_un.sun_path` holds 104 bytes on macOS, the last one for the NUL.
let operatorMaxSocketPathBytes = 103
/// 128 bits.
let operatorTokenBytes = 16

/// The environment variables browxai reads the channel from. The launcher `run`
/// command sets them on the node process it execs, and nowhere else.
let operatorSocketEnvKey = "BROWX_OPERATOR_SOCKET"
let operatorTokenEnvKey = "BROWX_OPERATOR_TOKEN"

struct OperatorPaths: Equatable {
    let directory: String

    var socket: String { directory + "/" + operatorSocketFileName }
    var token: String { directory + "/" + operatorTokenFileName }

    static func forHome(_ home: String) -> OperatorPaths {
        OperatorPaths(directory: home + "/" + operatorDirectoryRelativePath)
    }

    /// The socket path fits `sun_path` and is absolute.
    var socketPathFits: Bool {
        socket.hasPrefix("/") && socket.utf8.count <= operatorMaxSocketPathBytes
    }
}

/// T1: 32 lower-case hex digits.
func operatorTokenIsWellFormed(_ token: String) -> Bool {
    token.utf8.count == operatorTokenBytes * 2 && operatorHexBytes(token) != nil
}

// MARK: - Rotation (T5)

/// What the menu-bar app does with the channel when it starts.
enum OperatorStartStep: Equatable {
    case writeFreshToken
    case replaceSocket
    /// A node process started before this app has an older token (or none).
    case restartDaemon
}

/// T5: every start writes a new token and a new socket. A running daemon was
/// handed the previous token by the launcher, so it is restarted, after both
/// exist, to read the new one.
func operatorStartPlan(daemonRunning: Bool) -> [OperatorStartStep] {
    daemonRunning ? [.writeFreshToken, .replaceSocket, .restartDaemon] : [.writeFreshToken, .replaceSocket]
}

/// After the app is up: an event that means the connected node holds another
/// token, and must be restarted to get this one.
func operatorEventCallsForRestart(_ event: OperatorServerEvent) -> Bool {
    switch event {
    case .peerLeftAfterWelcome, .closed(.authFailed): return true
    default: return false
    }
}

// MARK: - Peer facts (P1 to P5)

/// Where P2, P3 and P5 read the peer from.
enum OperatorPeerLookup: Equatable {
    /// LOCAL_PEERTOKEN: the pid, the executable path and the code signature all
    /// come from the peer's audit token, which names one process for its whole
    /// life, so a pid reused between the checks fails them.
    case auditToken
    /// This macOS does not know LOCAL_PEERTOKEN: LOCAL_PEERPID, which a pid
    /// reused between the checks can race.
    case pidFallback
    /// The call failed for another reason. The peer is refused.
    case unavailable
}

/// The lookup for one peer, from the errno of getsockopt(LOCAL_PEERTOKEN), nil
/// when it succeeded. Only "unknown option" falls back to the pid.
func operatorPeerLookup(peerTokenErrno: Int32?) -> OperatorPeerLookup {
    guard let e = peerTokenErrno else { return .auditToken }
    return e == ENOPROTOOPT || e == EOPNOTSUPP ? .pidFallback : .unavailable
}

enum OperatorPeerSignature: Equatable {
    case satisfied
    case notSatisfied
    /// Not checked: no team to check against, or the path check already failed.
    case unchecked
}

/// What the kernel and the code signature say about one connected peer. Nil
/// means the call failed.
struct OperatorPeerFacts: Equatable {
    let uid: UInt32?
    let pid: Int32?
    /// Resolved with realpath.
    let executablePath: String?
    let signature: OperatorPeerSignature
    /// How the pid, path and signature were read. The verdict does not depend
    /// on it; the log and the self-check do.
    var lookup: OperatorPeerLookup = .auditToken
}

/// What the peer must be.
struct OperatorPeerExpectation: Equatable {
    let uid: UInt32
    /// The running app's `Contents/Resources/node/bin/node`, resolved.
    let nodePath: String
    /// The running app's team id. Nil for an ad hoc or unsigned app.
    let appTeam: String?
}

enum OperatorPeerRefusal: String, Equatable {
    case uidUnreadable = "peer-uid-unreadable"
    case otherUser = "peer-other-user"
    case pidUnreadable = "peer-pid-unreadable"
    case pathUnreadable = "peer-path-unreadable"
    case notBundledNode = "peer-not-bundled-node"
    case appUnsigned = "app-unsigned"
    case signatureMismatch = "peer-signature-mismatch"
}

enum OperatorPeerVerdict: Equatable {
    case accept(pid: Int32)
    case refuse(OperatorPeerRefusal)
}

func operatorPeerVerdict(_ facts: OperatorPeerFacts, expected: OperatorPeerExpectation) -> OperatorPeerVerdict {
    guard let uid = facts.uid else { return .refuse(.uidUnreadable) }
    guard uid == expected.uid else { return .refuse(.otherUser) }
    guard let pid = facts.pid, pid > 0 else { return .refuse(.pidUnreadable) }
    guard let path = facts.executablePath, path.hasPrefix("/") else { return .refuse(.pathUnreadable) }
    guard path == expected.nodePath else { return .refuse(.notBundledNode) }
    guard let team = expected.appTeam, isAppleTeamID(team) else { return .refuse(.appUnsigned) }
    guard facts.signature == .satisfied else { return .refuse(.signatureMismatch) }
    return .accept(pid: pid)
}

/// P5: the requirement text the node process must satisfy, the Developer ID
/// designated requirement form the update check already pins.
func operatorDaemonRequirement(team: String) -> String {
    pinnedDesignatedRequirement(identifier: operatorDaemonSigningIdentifier, team: team)
}
