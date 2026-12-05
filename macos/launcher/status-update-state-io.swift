// The update state file on disk (RFC 0022 section 4.7): read through the W1 and
// W2 rules of `readCapabilityFile`, written through `replaceSettingsFile` (W1 to
// W8). Blocking: call off the main thread.
//
// The app never writes over a file that reads as invalid or unreadable. Such a
// file may still hold a high-water mark or holds the app cannot read, and the
// person decides what happens to it. A check still runs with the fail-closed
// state of `effectiveUpdateState` and reports the problem; nothing is written.

import Darwin
import Foundation

let updateStateTitle = "The update state file"

/// What is on disk, and the exact bytes, so the writer can require them unchanged (W5).
struct UpdateStateRead: Equatable {
    var file: UpdateStateFile
    var bytes: Data?
}

protocol UpdateStateStore {
    func read() -> UpdateStateRead
    /// Replace the file with `state`, only while it still holds `expected` (nil: no file).
    func write(_ state: UpdateState, expected: Data?) -> SettingsWriteResult
}

/// Why the file is left alone, in the words the status line shows. Nil when the
/// file may be written: it is absent or valid.
func updateStateFileProblem(_ file: UpdateStateFile) -> String? {
    switch file {
    case .absent, .valid: return nil
    case .invalid(let error):
        let field = error.detail.map { " (\($0))" } ?? ""
        return "\(updateStateTitle) could not be used: \(error.code)\(field). It was left alone, and automatic checks are off until it is fixed or removed."
    case .unreadable(let why):
        return "\(updateStateTitle) could not be read. \(why) Automatic checks are off until it is fixed or removed."
    }
}

enum UpdateStateSave: Equatable {
    case saved(SettingsWriteResult)
    /// The file is invalid or unreadable, so nothing was written.
    case leftAlone(problem: String)
}

/// Save `state` over what `read` found, or leave the file alone when the app may
/// not write it.
func saveUpdateState(_ state: UpdateState, over read: UpdateStateRead, store: UpdateStateStore) -> UpdateStateSave {
    if let problem = updateStateFileProblem(read.file) { return .leftAlone(problem: problem) }
    return .saved(store.write(state, expected: read.bytes))
}

/// The file under the person's home directory.
struct FileUpdateStateStore: UpdateStateStore {
    var home: String = NSHomeDirectory()

    var path: String { home + "/" + updateStateRelativePath }

    func read() -> UpdateStateRead {
        let raw = readCapabilityFile(path: path, home: home, maxBytes: maxUpdateStateBytes)
        var bytes: Data? = nil
        if case .bytes(let data) = raw { bytes = data }
        return UpdateStateRead(file: updateStateFile(raw), bytes: bytes)
    }

    func write(_ state: UpdateState, expected: Data?) -> SettingsWriteResult {
        let data = encodeUpdateState(state)
        guard data.count <= maxUpdateStateBytes, case .success = parseUpdateState(data) else {
            return .refused("\(updateStateTitle) could not be encoded. Nothing was changed.")
        }
        let target = SettingsFileTarget(path: path, title: updateStateTitle, mayCreateFile: true, mayCreateDirectory: true)
        return replaceSettingsFile(target, expected: expected, home: home) { current in
            // `expected` already pins the bytes; a file that does not parse is
            // still never replaced, whoever wrote it in between.
            if let current = current, case .failure = parseUpdateState(current) {
                return .failure(SettingsEditRefusal(message: "\(updateStateTitle) could not be used, so it was left alone. Nothing was changed."))
            }
            return .success(data)
        }
    }
}
