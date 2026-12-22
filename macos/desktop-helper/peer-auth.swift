// Peer verification for the macOS desktop helper socket (RFC 0016 D9).
//
// Every connection to the Unix domain socket must come from:
//   1. The same effective UID as the helper process.
//   2. A process whose code signature matches one of Browxai.app's two fixed
//      identifiers ("com.kalebtec.browxai.node" for the bundled Node binary, or
//      "com.kalebtec.browxai" for the menu-bar launcher's status/permission UI)
//      signed by the same Apple Team ID as this helper.
//
// Escape hatch for development and manual verification:
//   BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER=1 in the helper's own environment
//   allows any same-UID peer, and logs every connection admitted under that
//   override to stderr. It works only in a build compiled with
//   `-D BROWXAI_DEV_UNSIGNED_PEER` that also has no Team ID.
//   scripts/macos/build-app.sh never passes that flag.

import Darwin
import Foundation
import Security

let bundledNodeSigningIdentifier = "com.kalebtec.browxai.node"
let appLauncherSigningIdentifier = "com.kalebtec.browxai"
let allowedPeerSigningIdentifiers = [bundledNodeSigningIdentifier, appLauncherSigningIdentifier]
let allowUnsignedPeerEnv = "BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER"

/// Whether this helper honours the unsigned-peer override. Always false in a build
/// without `BROWXAI_DEV_UNSIGNED_PEER`, whatever the environment says.
func unsignedPeerOverride(env: [String: String]) -> Bool {
    guard env[allowUnsignedPeerEnv] == "1" else { return false }
    #if BROWXAI_DEV_UNSIGNED_PEER
    return true
    #else
    helperLog("ignored \(allowUnsignedPeerEnv)=1: this build has no unsigned-peer override")
    return false
    #endif
}

/// Role granted to an authenticated Unix-socket peer.
enum PeerRole: Equatable {
    /// Bundled Node daemon (`com.kalebtec.browxai.node`) or unsigned-dev override: full helper surface.
    case full
    /// Menu-bar launcher (`com.kalebtec.browxai`): status & permission trigger (`hello`, `close`, `requestPermissions`) only.
    case launcherStatus
}

let launcherStatusAllowedMethods: Set<String> = ["hello", "close", "requestPermissions"]

/// Pure per-role method allowlist predicate.
func peerMayCall(role: PeerRole, method: String) -> Bool {
    switch role {
    case .full:
        return true
    case .launcherStatus:
        return launcherStatusAllowedMethods.contains(method)
    }
}

private func helperLog(_ message: String) {
    FileHandle.standardError.write(Data(("browxai-desktop-helper: " + message + "\n").utf8))
}

/// Read the Apple Team ID from this helper's own code signature, or nil if ad-hoc or unsigned.
func ownTeamIdentifier() -> String? {
    var selfCode: SecCode?
    guard SecCodeCopySelf([], &selfCode) == errSecSuccess, let code = selfCode else {
        return nil
    }
    var staticCode: SecStaticCode?
    guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let sCode = staticCode else {
        return nil
    }
    var infoCF: CFDictionary?
    let flags = SecCSFlags(rawValue: kSecCSSigningInformation)
    guard SecCodeCopySigningInformation(sCode, flags, &infoCF) == errSecSuccess,
        let info = infoCF as? [String: Any]
    else {
        return nil
    }
    guard let team = info[kSecCodeInfoTeamIdentifier as String] as? String, !team.isEmpty else {
        return nil
    }
    return team
}

/// Read peer effective UID and PID from an accepted AF_UNIX socket descriptor.
private func peerIdentity(fd: Int32) -> (uid: uid_t, pid: pid_t)? {
    var euid: uid_t = 0
    var egid: gid_t = 0
    guard getpeereid(fd, &euid, &egid) == 0 else {
        return nil
    }
    var peerPid: pid_t = 0
    var pidLen = socklen_t(MemoryLayout<pid_t>.size)
    // SOL_LOCAL (0) + LOCAL_PEERPID (0x002) on macOS.
    guard getsockopt(fd, SOL_LOCAL, LOCAL_PEERPID, &peerPid, &pidLen) == 0, peerPid > 0 else {
        return nil
    }
    return (euid, peerPid)
}

/// Check whether `pid` matches one fixed signing identifier under `team`.
private func peerMatchesSigningIdentifier(pid: pid_t, identifier: String, team: String) -> Bool {
    var peerCode: SecCode?
    let attrs: [String: Any] = [kSecGuestAttributePid as String: NSNumber(value: pid)]
    guard SecCodeCopyGuestWithAttributes(nil, attrs as CFDictionary, [], &peerCode) == errSecSuccess,
        let code = peerCode
    else {
        return false
    }
    let reqString =
        "anchor apple generic and identifier \"\(identifier)\" "
        + "and certificate leaf[subject.OU] = \"\(team)\""
    var requirement: SecRequirement?
    guard SecRequirementCreateWithString(reqString as CFString, [], &requirement) == errSecSuccess,
        let req = requirement
    else {
        return false
    }
    return SecCodeCheckValidity(code, [], req) == errSecSuccess
}

/// Verify an accepted socket peer according to D9. Returns the granted role, or nil if refused.
func authorizePeer(fd: Int32, teamID: String?, allowUnsignedPeer: Bool) -> PeerRole? {
    guard let peer = peerIdentity(fd: fd) else {
        helperLog("rejected peer: unable to read peer uid/pid")
        return nil
    }
    let expectedUid = getuid()
    guard peer.uid == expectedUid else {
        helperLog("rejected peer pid=\(peer.pid): uid \(peer.uid) does not match helper uid \(expectedUid)")
        return nil
    }
    if let team = teamID {
        if peerMatchesSigningIdentifier(pid: peer.pid, identifier: bundledNodeSigningIdentifier, team: team) {
            return .full
        }
        if peerMatchesSigningIdentifier(pid: peer.pid, identifier: appLauncherSigningIdentifier, team: team) {
            return .launcherStatus
        }
    }
    if allowUnsignedPeer && teamID == nil {
        helperLog(
            "warning: accepted same-uid peer pid=\(peer.pid) via \(allowUnsignedPeerEnv)=1 "
                + "(this helper has no Team ID to check a signature against)"
        )
        return .full
    }
    if teamID == nil {
        helperLog(
            "rejected peer pid=\(peer.pid): helper has no Team ID; for unsigned development build it with -D BROWXAI_DEV_UNSIGNED_PEER and set \(allowUnsignedPeerEnv)=1"
        )
    } else {
        helperLog(
            "rejected peer pid=\(peer.pid): code signature did not match \(allowedPeerSigningIdentifiers.joined(separator: " or ")) for team \(teamID!)"
        )
    }
    return nil
}
