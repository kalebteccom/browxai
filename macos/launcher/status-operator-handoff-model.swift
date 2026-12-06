// Pure model for the operator channel's handoff in `browxai-launcher run`: the
// launcher reads the token file and looks at the socket the menu-bar app
// listens on, and decides whether the node process it execs gets the channel.
// No file access; status-operator-handoff-io.swift reads the facts.
//
// Rules this file encodes:
// - The channel is added only when all three hold: the running app is signed
//   with a team (an ad hoc or unsigned app refuses every peer, so a channel
//   would never connect), the token file is the user's own 0600 regular file
//   holding a well-formed token, and the socket is the user's own 0600 socket in
//   the user's own 0700 directory, the same checks browxai runs before it dials
//   (`checkOperatorSocket` in src/helper/operator-protocol.ts). browxai refuses
//   to start when BROWX_CAPABILITIES names the channel and the socket is unsafe
//   or the token short, so `run` never names it without both.
// - Anything else starts the daemon without the channel, which fails closed: a
//   high-reach app open is refused with desktop-app-needs-person.
// - `run` owns the channel's settings. BROWX_OPERATOR_SOCKET and
//   BROWX_OPERATOR_TOKEN are set only on the exec'd node's environment, and an
//   inherited value of either is dropped. `operator-channel` in an inherited
//   BROWX_CAPABILITIES is dropped and added back only by this decision, and
//   `live-view` goes with it when there is no channel, since browxai refuses to
//   start with live-view and no channel. The settings file cannot name either
//   (status-daemon-env-model.swift).
// - Reason codes are stable and name no value: never the token, never a path.

import Foundation

let operatorChannelCapability = "operator-channel"
let liveViewCapability = "live-view"

/// What lstat said about one path.
enum OperatorFileType: Equatable {
    case directory, regular, socket, symlink, other
}

struct OperatorFileFacts: Equatable {
    let type: OperatorFileType
    let uid: UInt32
    /// Permission bits only (`st_mode & 0o7777`).
    let mode: UInt16
}

/// The token file, as `run` finds it.
enum OperatorTokenFile: Equatable {
    case absent
    /// A link, a directory or anything else that is not a plain file.
    case notRegular
    case otherOwner
    case badMode
    /// The wrong size or not 32 lower-case hex digits.
    case malformed
    case valid(token: String)
}

/// `readToken` is what `readOperatorToken` returned (nil on any refusal). The
/// facts decide the reason; the read decides validity, so a file that changes
/// between the two is never trusted on the lstat alone.
func classifyOperatorTokenFile(_ facts: OperatorFileFacts?, readToken: String?, uid: UInt32) -> OperatorTokenFile {
    guard let facts = facts else { return .absent }
    guard facts.type == .regular else { return .notRegular }
    guard facts.uid == uid else { return .otherOwner }
    guard facts.mode == 0o600 else { return .badMode }
    guard let token = readToken, operatorTokenIsWellFormed(token) else { return .malformed }
    return .valid(token: token)
}

/// The socket, as `run` finds it.
enum OperatorSocketState: Equatable {
    case absent
    case unsafe(code: String)
    case ready
}

/// The checks browxai runs on the socket before it dials, in the same order.
func classifyOperatorSocket(directory: OperatorFileFacts?, socket: OperatorFileFacts?, uid: UInt32) -> OperatorSocketState {
    guard let dir = directory else { return .absent }
    guard dir.type == .directory else { return .unsafe(code: "socket-directory-not-directory") }
    guard dir.uid == uid else { return .unsafe(code: "socket-directory-other-owner") }
    guard dir.mode == 0o700 else { return .unsafe(code: "socket-directory-mode") }
    guard let sock = socket else { return .absent }
    guard sock.type == .socket else { return .unsafe(code: "socket-not-socket") }
    guard sock.uid == uid else { return .unsafe(code: "socket-other-owner") }
    guard sock.mode == 0o600 else { return .unsafe(code: "socket-mode") }
    return .ready
}

enum OperatorHandoffDecision: Equatable {
    case addChannel(socket: String, token: String)
    /// `reason` is a stable code for the log.
    case withoutChannel(reason: String)
}

/// Whether the daemon `run` is about to exec gets the operator channel.
func operatorHandoffDecision(
    token: OperatorTokenFile, socket: OperatorSocketState, appTeam: String?, paths: OperatorPaths
) -> OperatorHandoffDecision {
    guard let team = appTeam, isAppleTeamID(team) else { return .withoutChannel(reason: "app-unsigned") }
    guard paths.socketPathFits else { return .withoutChannel(reason: "socket-path-too-long") }
    let secret: String
    switch token {
    case .absent: return .withoutChannel(reason: "no-token")
    case .notRegular: return .withoutChannel(reason: "token-not-regular-file")
    case .otherOwner: return .withoutChannel(reason: "token-other-owner")
    case .badMode: return .withoutChannel(reason: "token-mode")
    case .malformed: return .withoutChannel(reason: "token-malformed")
    case .valid(let t): secret = t
    }
    switch socket {
    case .absent: return .withoutChannel(reason: "no-socket")
    case .unsafe(let code): return .withoutChannel(reason: code)
    case .ready: return .addChannel(socket: paths.socket, token: secret)
    }
}

private func capabilityList(_ raw: String?) -> [String]? {
    guard let raw = raw?.trimmingCharacters(in: .whitespaces), !raw.isEmpty else { return nil }
    return raw.split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) }.filter { !$0.isEmpty }
}

/// The daemon's environment after the decision. `environment` is the one the
/// settings handoff produced.
func applyOperatorHandoff(_ decision: OperatorHandoffDecision, to environment: [String: String]) -> [String: String] {
    var out = environment
    out.removeValue(forKey: operatorSocketEnvKey)
    out.removeValue(forKey: operatorTokenEnvKey)
    let inherited = capabilityList(out[capabilitiesEnvKey])
    var caps = inherited ?? defaultCapabilityNames
    caps.removeAll { $0 == operatorChannelCapability }
    switch decision {
    case .addChannel(let socket, let token):
        caps.append(operatorChannelCapability)
        out[operatorSocketEnvKey] = socket
        out[operatorTokenEnvKey] = token
    case .withoutChannel:
        caps.removeAll { $0 == liveViewCapability }
    }
    // Leave an unset variable unset when nothing changed, so the daemon keeps
    // reading its default set.
    if inherited != nil || caps != defaultCapabilityNames {
        out[capabilitiesEnvKey] = caps.joined(separator: ",")
    }
    return out
}

/// The line `run` writes to the daemon's log. Names the reason code, never the
/// token and never a path.
func operatorHandoffLogLine(_ decision: OperatorHandoffDecision) -> String {
    switch decision {
    case .addChannel:
        return "the operator channel is on: the daemon asks the Browxai app before a high-reach app opens."
    case .withoutChannel(let reason):
        return "the daemon starts without the operator channel (\(reason)), so a high-reach app open is refused. "
            + "The Browxai app restarts the daemon with the channel when it is running and signed."
    }
}
