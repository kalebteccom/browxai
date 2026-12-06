// Local self-check for the operator channel handoff in `browxai-launcher run`
// (status-operator-handoff-model.swift, status-operator-handoff-io.swift), part
// of status-model-check.swift. Not compiled into Browxai.app and not run in CI.
// The disk cases use real files and a real socket under the per-user temporary
// directory.

import Darwin
import Foundation

extension StatusModelCheck {
    static func checkOperatorHandoff() {
        checkOperatorHandoffClassify()
        checkOperatorHandoffTable()
        checkOperatorHandoffEnvironment()
        checkOperatorHandoffFromDisk()
    }

    static let handoffTeam = "ABCDE12345"
    static let handoffToken = String(repeating: "a1", count: 16)
    static let handoffPaths = OperatorPaths(directory: "/Users/someone/Library/Application Support/Browxai/operator")

    static func checkOperatorHandoffClassify() {
        let uid: UInt32 = 501
        let file = OperatorFileFacts(type: .regular, uid: uid, mode: 0o600)
        check(classifyOperatorTokenFile(nil, readToken: nil, uid: uid) == .absent, "token file: absent")
        check(classifyOperatorTokenFile(OperatorFileFacts(type: .symlink, uid: uid, mode: 0o777), readToken: nil, uid: uid) == .notRegular, "token file: a link is not a file")
        check(classifyOperatorTokenFile(OperatorFileFacts(type: .directory, uid: uid, mode: 0o700), readToken: nil, uid: uid) == .notRegular, "token file: a directory is not a file")
        check(classifyOperatorTokenFile(OperatorFileFacts(type: .regular, uid: 502, mode: 0o600), readToken: handoffToken, uid: uid) == .otherOwner, "token file: another owner")
        for mode: UInt16 in [0o644, 0o640, 0o400, 0o700, 0o666] {
            check(classifyOperatorTokenFile(OperatorFileFacts(type: .regular, uid: uid, mode: mode), readToken: handoffToken, uid: uid) == .badMode, "token file: mode \(String(mode, radix: 8)) is refused")
        }
        check(classifyOperatorTokenFile(file, readToken: nil, uid: uid) == .malformed, "token file: an unreadable token")
        check(classifyOperatorTokenFile(file, readToken: "short", uid: uid) == .malformed, "token file: a short token")
        check(classifyOperatorTokenFile(file, readToken: String(repeating: "A1", count: 16), uid: uid) == .malformed, "token file: upper case")
        check(classifyOperatorTokenFile(file, readToken: handoffToken, uid: uid) == .valid(token: handoffToken), "token file: valid")

        let dir = OperatorFileFacts(type: .directory, uid: uid, mode: 0o700)
        let sock = OperatorFileFacts(type: .socket, uid: uid, mode: 0o600)
        check(classifyOperatorSocket(directory: nil, socket: nil, uid: uid) == .absent, "socket: no directory is absent")
        check(classifyOperatorSocket(directory: dir, socket: nil, uid: uid) == .absent, "socket: no socket is absent")
        check(classifyOperatorSocket(directory: dir, socket: sock, uid: uid) == .ready, "socket: ready")
        let unsafe: [(OperatorFileFacts, OperatorFileFacts?, String)] = [
            (OperatorFileFacts(type: .symlink, uid: uid, mode: 0o755), sock, "socket-directory-not-directory"),
            (OperatorFileFacts(type: .directory, uid: 0, mode: 0o700), sock, "socket-directory-other-owner"),
            (OperatorFileFacts(type: .directory, uid: uid, mode: 0o755), sock, "socket-directory-mode"),
            (OperatorFileFacts(type: .directory, uid: uid, mode: 0o755), nil, "socket-directory-mode"),
            (dir, OperatorFileFacts(type: .regular, uid: uid, mode: 0o600), "socket-not-socket"),
            (dir, OperatorFileFacts(type: .symlink, uid: uid, mode: 0o777), "socket-not-socket"),
            (dir, OperatorFileFacts(type: .socket, uid: 502, mode: 0o600), "socket-other-owner"),
            (dir, OperatorFileFacts(type: .socket, uid: uid, mode: 0o666), "socket-mode"),
        ]
        for (d, s, code) in unsafe {
            check(classifyOperatorSocket(directory: d, socket: s, uid: uid) == .unsafe(code: code), "socket: \(code)")
        }
    }

    /// The decision table the brief names: no token, bad token mode, socket
    /// missing, socket unsafe, both good, plus the team and path rows.
    static func checkOperatorHandoffTable() {
        let good = OperatorTokenFile.valid(token: handoffToken)
        let rows: [(String, OperatorTokenFile, OperatorSocketState, String?, OperatorPaths, OperatorHandoffDecision)] = [
            ("both good", good, .ready, handoffTeam, handoffPaths, .addChannel(socket: handoffPaths.socket, token: handoffToken)),
            ("no token", .absent, .ready, handoffTeam, handoffPaths, .withoutChannel(reason: "no-token")),
            ("bad token mode", .badMode, .ready, handoffTeam, handoffPaths, .withoutChannel(reason: "token-mode")),
            ("token is a link", .notRegular, .ready, handoffTeam, handoffPaths, .withoutChannel(reason: "token-not-regular-file")),
            ("token of another user", .otherOwner, .ready, handoffTeam, handoffPaths, .withoutChannel(reason: "token-other-owner")),
            ("token malformed", .malformed, .ready, handoffTeam, handoffPaths, .withoutChannel(reason: "token-malformed")),
            ("socket missing", good, .absent, handoffTeam, handoffPaths, .withoutChannel(reason: "no-socket")),
            ("socket unsafe", good, .unsafe(code: "socket-mode"), handoffTeam, handoffPaths, .withoutChannel(reason: "socket-mode")),
            ("socket directory unsafe", good, .unsafe(code: "socket-directory-mode"), handoffTeam, handoffPaths, .withoutChannel(reason: "socket-directory-mode")),
            ("neither", .absent, .absent, handoffTeam, handoffPaths, .withoutChannel(reason: "no-token")),
            ("unsigned app", good, .ready, nil, handoffPaths, .withoutChannel(reason: "app-unsigned")),
            ("malformed team", good, .ready, "adhoc", handoffPaths, .withoutChannel(reason: "app-unsigned")),
            ("path too long", good, .ready, handoffTeam, OperatorPaths(directory: "/" + String(repeating: "p", count: 120)), .withoutChannel(reason: "socket-path-too-long")),
        ]
        for (name, token, socket, team, paths, want) in rows {
            check(operatorHandoffDecision(token: token, socket: socket, appTeam: team, paths: paths) == want, "handoff table: \(name)")
        }
        for (_, token, socket, team, paths, _) in rows {
            let line = operatorHandoffLogLine(operatorHandoffDecision(token: token, socket: socket, appTeam: team, paths: paths))
            check(!line.contains(handoffToken) && !line.contains("/Users/") && !line.contains("operator.sock"), "handoff log: names no token and no path")
        }
    }

    static func checkOperatorHandoffEnvironment() {
        let add = OperatorHandoffDecision.addChannel(socket: handoffPaths.socket, token: handoffToken)
        let without = OperatorHandoffDecision.withoutChannel(reason: "no-token")
        let base = ["PATH": "/usr/bin:/bin", "HOME": "/Users/someone"]

        let a = applyOperatorHandoff(add, to: base)
        check(a["BROWX_CAPABILITIES"] == "read,navigation,action,human,operator-channel", "handoff env: the default set gains the channel")
        check(a["BROWX_OPERATOR_SOCKET"] == handoffPaths.socket && a["BROWX_OPERATOR_TOKEN"] == handoffToken, "handoff env: socket and token are set")
        check(a["PATH"] == "/usr/bin:/bin" && a["HOME"] == "/Users/someone", "handoff env: the rest passes")

        let w = applyOperatorHandoff(without, to: base)
        check(w == base, "handoff env: without the channel an unset list stays unset")

        let settingsSet = base.merging(["BROWX_CAPABILITIES": "read,navigation,native-desktop"]) { $1 }
        check(applyOperatorHandoff(add, to: settingsSet)["BROWX_CAPABILITIES"] == "read,navigation,native-desktop,operator-channel", "handoff env: a settings list gains the channel")
        check(applyOperatorHandoff(without, to: settingsSet)["BROWX_CAPABILITIES"] == "read,navigation,native-desktop", "handoff env: a settings list stays as it was")

        // Inherited channel settings never pass: the decision alone sets them.
        let inherited = base.merging([
            "BROWX_CAPABILITIES": " read , operator-channel,live-view,human ",
            "BROWX_OPERATOR_SOCKET": "/tmp/elsewhere.sock",
            "BROWX_OPERATOR_TOKEN": "an-inherited-token-value",
        ]) { $1 }
        let wi = applyOperatorHandoff(without, to: inherited)
        check(wi["BROWX_OPERATOR_SOCKET"] == nil && wi["BROWX_OPERATOR_TOKEN"] == nil, "handoff env: inherited socket and token are dropped")
        check(wi["BROWX_CAPABILITIES"] == "read,human", "handoff env: inherited operator-channel and live-view are dropped without the channel")
        let ai = applyOperatorHandoff(add, to: inherited)
        check(ai["BROWX_OPERATOR_SOCKET"] == handoffPaths.socket && ai["BROWX_OPERATOR_TOKEN"] == handoffToken, "handoff env: the app's socket and token replace inherited ones")
        check(ai["BROWX_CAPABILITIES"] == "read,live-view,human,operator-channel", "handoff env: the channel is named once")
        check(applyOperatorHandoff(add, to: ai) == ai, "handoff env: applying twice changes nothing")

        // The settings file still cannot name the channel, so only `run` adds it.
        let fromFile = DaemonSettings(capabilities: ["read", operatorChannelCapability], desktopApps: nil, desktopApp: nil)
        check(daemonSettingsHandoff(.valid(fromFile)) == .failClosed(code: "capability-not-offered"), "handoff env: the settings file cannot turn the channel on")
        let closed = applyOperatorHandoff(without, to: applyDaemonSettingsHandoff(.failClosed(code: "x"), to: inherited))
        check(closed["BROWX_CAPABILITIES"] == "read,navigation,action,human", "handoff env: a failed settings file and no channel is the default set")
    }

    /// Real files: the token the app writes and the socket it opens.
    static func checkOperatorHandoffFromDisk() {
        guard let root = operatorTempRoot() else {
            check(false, "handoff disk: no per-user temp directory")
            return
        }
        defer { try? FileManager.default.removeItem(atPath: root) }
        let paths = OperatorPaths(directory: root + "/h/operator")
        var facts = readOperatorHandoffFacts(paths)
        check(facts.token == .absent && facts.socket == .absent, "handoff disk: nothing yet")
        guard case .success = prepareOperatorDirectory(paths) else {
            check(false, "handoff disk: directory")
            return
        }
        let token = generateOperatorToken() ?? ""
        _ = writeOperatorToken(token, paths: paths)
        facts = readOperatorHandoffFacts(paths)
        check(facts.token == .valid(token: token) && facts.socket == .absent, "handoff disk: a token and no socket")
        check(operatorHandoffDecision(token: facts.token, socket: facts.socket, appTeam: handoffTeam, paths: paths) == .withoutChannel(reason: "no-socket"), "handoff disk: no socket, no channel")
        guard case .success(let fd) = openOperatorListener(paths) else {
            check(false, "handoff disk: socket")
            return
        }
        defer { close(fd) }
        facts = readOperatorHandoffFacts(paths)
        check(facts.socket == .ready, "handoff disk: the app's socket is ready")
        check(operatorHandoffDecision(token: facts.token, socket: facts.socket, appTeam: handoffTeam, paths: paths) == .addChannel(socket: paths.socket, token: token), "handoff disk: both good adds the channel")
        chmod(paths.token, 0o644)
        check(readOperatorHandoffFacts(paths).token == .badMode, "handoff disk: a 0644 token file")
        chmod(paths.token, 0o600)
        chmod(paths.socket, 0o666)
        check(readOperatorHandoffFacts(paths).socket == .unsafe(code: "socket-mode"), "handoff disk: a 0666 socket")
        chmod(paths.socket, 0o600)
        chmod(paths.directory, 0o755)
        check(readOperatorHandoffFacts(paths).socket == .unsafe(code: "socket-directory-mode"), "handoff disk: a 0755 directory")
        chmod(paths.directory, 0o700)
        unlink(paths.token)
        symlink(root + "/elsewhere", paths.token)
        check(readOperatorHandoffFacts(paths).token == .notRegular, "handoff disk: a linked token file")
        unlink(paths.token)
        check(readOperatorHandoffFacts(paths).token == .absent, "handoff disk: the token file removed")
    }
}
