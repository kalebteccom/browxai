// The file facts `browxai-launcher run` reads before it decides the operator
// channel handoff (status-operator-handoff-model.swift). lstat only, plus the
// token read the menu-bar app's own reader does (`readOperatorToken`), so a link
// is never followed and no message names the token or a path.

import Darwin
import Foundation

func operatorFileFacts(_ path: String) -> OperatorFileFacts? {
    var st = stat()
    guard lstat(path, &st) == 0 else { return nil }
    let type: OperatorFileType
    switch st.st_mode & S_IFMT {
    case S_IFDIR: type = .directory
    case S_IFREG: type = .regular
    case S_IFSOCK: type = .socket
    case S_IFLNK: type = .symlink
    default: type = .other
    }
    return OperatorFileFacts(type: type, uid: st.st_uid, mode: UInt16(st.st_mode & 0o7777))
}

/// The token file and the socket as they are now, for one `run`.
func readOperatorHandoffFacts(_ paths: OperatorPaths) -> (token: OperatorTokenFile, socket: OperatorSocketState) {
    let uid = getuid()
    var read: String?
    if case .success(let t) = readOperatorToken(paths: paths) { read = t }
    let token = classifyOperatorTokenFile(operatorFileFacts(paths.token), readToken: read, uid: uid)
    let socket = classifyOperatorSocket(
        directory: operatorFileFacts(paths.directory), socket: operatorFileFacts(paths.socket), uid: uid)
    return (token, socket)
}
