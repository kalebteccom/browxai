// The shared setup record (RFC 0024 section 2.4) on the app's side: what only the
// person can say during first-run setup, read and written by Browxai.app and by the
// CLI. Pure: no file access, no AppKit. status-setup-record-io.swift reads and writes
// the file through a seam.
//
// The rules are the CLI's (src/setup/setup-record-schema.ts and
// setup-record-merge.ts) and both sides run the goldens in test/fixtures/setup-record/:
// - the check is strict at every level, so a field outside the schema, a value of the
//   wrong shape, or a string where an id belongs makes the whole record invalid and
//   the app starts from facts only;
// - a version newer than this build is reported as unsupported, never read and never
//   overwritten;
// - for a person-only field the newest `at` wins, a draft never overrides an answer,
//   and each surface touches only its own draft.
//
// The JSON reader below is the subset JSON.parse accepts, kept here so the outcome for
// every input (a byte order mark, a duplicate key, 1.0 as a version) is the CLI's.

import Foundation

let setupRecordFileName = "setup-record.json"
let setupRecordVersion = 1
let setupRecordMaxBytes = 64 * 1024
let setupRecordMaxDraftClients = 16
/// Backups of a replaced record kept beside it.
let setupRecordBackupsKept = 3

/// The wizard steps of RFC 0024 section 2.2, in order.
enum SetupStepID: String, CaseIterable {
    case welcome, device, appOffer = "app-offer", service, command, browser, clients, consent, permissions, check, done
}

/// Who wrote a field. `app-legacy` marks the one-time migration of the old completion flag.
enum SetupWriter: String, CaseIterable {
    case app, cli, appLegacy = "app-legacy"
}

/// A surface that owns a draft.
enum SetupSurface: String, CaseIterable {
    case app, cli
}

enum SetupDeviceKind: String, CaseIterable {
    case personal, server
}

enum SetupLanguage: String, CaseIterable {
    case en, es
}

struct SetupStamp: Equatable {
    let by: SetupWriter
    /// UTC to the second, `2026-12-06T10:02:11Z`. Fixed width, so text order is time order.
    let at: String
}

struct SetupAnswer<Value: Equatable>: Equatable {
    let value: Value
    let stamp: SetupStamp
}

struct SetupConsent: Equatable {
    let defaultsVersion: Int
    let desktopApps: Bool
    let stamp: SetupStamp
}

struct SetupDraft: Equatable {
    var step: SetupStepID
    var selectedClients: [String]? = nil
    var deviceKind: SetupDeviceKind? = nil
    var desktopApps: Bool? = nil
}

struct SetupRecord: Equatable {
    var deviceKind: SetupAnswer<SetupDeviceKind>? = nil
    var language: SetupAnswer<SetupLanguage>? = nil
    var consent: SetupConsent? = nil
    var skipped: [SetupStepID: SetupStamp]? = nil
    var completedOnce: SetupStamp? = nil
    var drafts: [SetupSurface: SetupDraft]? = nil
}

enum SetupRecordCheck: Equatable {
    case ok(SetupRecord)
    case invalid(String)
    case unsupportedVersion(String)
}

// MARK: - JSON, the subset JSON.parse accepts

/// A parsed JSON value. `deep` stands for a value nested deeper than any record field,
/// which the reader skips after checking its syntax, so no input can exhaust the stack.
indirect enum SetupJSON {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([SetupJSON])
    case object([String: SetupJSON])
    case deep
}

private let setupJSONMaxDepth = 16

private struct SetupJSONError: Error {}

private struct SetupJSONParser {
    let bytes: [UInt8]
    var index = 0

    init(_ bytes: [UInt8]) { self.bytes = bytes }

    var atEnd: Bool { index >= bytes.count }

    mutating func skipSpace() {
        while index < bytes.count, [0x20, 0x09, 0x0A, 0x0D].contains(bytes[index]) { index += 1 }
    }

    mutating func expect(_ byte: UInt8) throws {
        guard index < bytes.count, bytes[index] == byte else { throw SetupJSONError() }
        index += 1
    }

    func peek() -> UInt8? { index < bytes.count ? bytes[index] : nil }

    mutating func literal(_ word: String) throws {
        for b in word.utf8 { try expect(b) }
    }

    mutating func number() throws -> Double {
        let start = index
        if peek() == UInt8(ascii: "-") { index += 1 }
        guard let first = peek(), first >= 0x30, first <= 0x39 else { throw SetupJSONError() }
        index += 1
        if first != 0x30 { digits() }
        if peek() == UInt8(ascii: ".") {
            index += 1
            guard digits() > 0 else { throw SetupJSONError() }
        }
        if peek() == UInt8(ascii: "e") || peek() == UInt8(ascii: "E") {
            index += 1
            if peek() == UInt8(ascii: "+") || peek() == UInt8(ascii: "-") { index += 1 }
            guard digits() > 0 else { throw SetupJSONError() }
        }
        guard let text = String(bytes: bytes[start..<index], encoding: .ascii), let value = Double(text) else {
            throw SetupJSONError()
        }
        return value
    }

    @discardableResult
    mutating func digits() -> Int {
        var n = 0
        while let b = peek(), b >= 0x30, b <= 0x39 {
            index += 1
            n += 1
        }
        return n
    }

    mutating func hex4() throws -> UInt32 {
        var value: UInt32 = 0
        for _ in 0..<4 {
            guard let b = peek() else { throw SetupJSONError() }
            let digit: UInt8
            switch b {
            case 0x30...0x39: digit = b - 0x30
            case 0x41...0x46: digit = b - 0x41 + 10
            case 0x61...0x66: digit = b - 0x61 + 10
            default: throw SetupJSONError()
            }
            value = value * 16 + UInt32(digit)
            index += 1
        }
        return value
    }

    mutating func string() throws -> String {
        try expect(UInt8(ascii: "\""))
        var raw: [UInt8] = []
        var scalars = String.UnicodeScalarView()
        func flush() {
            scalars.append(contentsOf: String(decoding: raw, as: UTF8.self).unicodeScalars)
            raw.removeAll()
        }
        while true {
            guard let b = peek() else { throw SetupJSONError() }
            index += 1
            if b == UInt8(ascii: "\"") { break }
            if b < 0x20 { throw SetupJSONError() }
            guard b == UInt8(ascii: "\\") else {
                raw.append(b)
                continue
            }
            flush()
            guard let e = peek() else { throw SetupJSONError() }
            index += 1
            switch e {
            case UInt8(ascii: "\""): scalars.append("\"")
            case UInt8(ascii: "\\"): scalars.append("\\")
            case UInt8(ascii: "/"): scalars.append("/")
            case UInt8(ascii: "b"): scalars.append("\u{08}")
            case UInt8(ascii: "f"): scalars.append("\u{0C}")
            case UInt8(ascii: "n"): scalars.append("\n")
            case UInt8(ascii: "r"): scalars.append("\r")
            case UInt8(ascii: "t"): scalars.append("\t")
            case UInt8(ascii: "u"):
                var code = try hex4()
                if (0xD800...0xDBFF).contains(code), bytes.count >= index + 6, bytes[index] == UInt8(ascii: "\\"),
                    bytes[index + 1] == UInt8(ascii: "u")
                {
                    let save = index
                    index += 2
                    let low = try hex4()
                    if (0xDC00...0xDFFF).contains(low) {
                        code = 0x10000 + ((code - 0xD800) << 10) + (low - 0xDC00)
                    } else {
                        index = save
                    }
                }
                // A lone surrogate is not a scalar; it can never match a record field anyway.
                scalars.append(Unicode.Scalar(code) ?? "\u{FFFD}")
            default: throw SetupJSONError()
            }
        }
        flush()
        return String(scalars)
    }

    mutating func value(depth: Int) throws -> SetupJSON {
        skipSpace()
        guard let b = peek() else { throw SetupJSONError() }
        if depth > setupJSONMaxDepth, b == UInt8(ascii: "[") || b == UInt8(ascii: "{") {
            try skipNested()
            return .deep
        }
        switch b {
        case UInt8(ascii: "{"):
            index += 1
            var out: [String: SetupJSON] = [:]
            skipSpace()
            if peek() == UInt8(ascii: "}") {
                index += 1
                return .object(out)
            }
            while true {
                skipSpace()
                let key = try string()
                skipSpace()
                try expect(UInt8(ascii: ":"))
                out[key] = try value(depth: depth + 1)
                skipSpace()
                if peek() == UInt8(ascii: ",") {
                    index += 1
                    continue
                }
                try expect(UInt8(ascii: "}"))
                return .object(out)
            }
        case UInt8(ascii: "["):
            index += 1
            var out: [SetupJSON] = []
            skipSpace()
            if peek() == UInt8(ascii: "]") {
                index += 1
                return .array(out)
            }
            while true {
                out.append(try value(depth: depth + 1))
                skipSpace()
                if peek() == UInt8(ascii: ",") {
                    index += 1
                    continue
                }
                try expect(UInt8(ascii: "]"))
                return .array(out)
            }
        case UInt8(ascii: "\""): return .string(try string())
        case UInt8(ascii: "t"):
            try literal("true")
            return .bool(true)
        case UInt8(ascii: "f"):
            try literal("false")
            return .bool(false)
        case UInt8(ascii: "n"):
            try literal("null")
            return .null
        default: return .number(try number())
        }
    }

    /// Check the syntax of one array or object without recursion and without keeping it.
    mutating func skipNested() throws {
        var stack: [UInt8] = []
        var wantValue = true
        while true {
            skipSpace()
            if wantValue {
                guard let b = peek() else { throw SetupJSONError() }
                if b == UInt8(ascii: "[") || b == UInt8(ascii: "{") {
                    index += 1
                    stack.append(b)
                    skipSpace()
                    let close = b == UInt8(ascii: "[") ? UInt8(ascii: "]") : UInt8(ascii: "}")
                    if peek() == close {
                        index += 1
                        stack.removeLast()
                        wantValue = false
                    } else if b == UInt8(ascii: "{") {
                        _ = try string()
                        skipSpace()
                        try expect(UInt8(ascii: ":"))
                    }
                    if stack.isEmpty { return }
                    continue
                }
                _ = try value(depth: 0)
                wantValue = false
                continue
            }
            guard let top = stack.last else { return }
            guard let b = peek() else { throw SetupJSONError() }
            index += 1
            if b == UInt8(ascii: ",") {
                if top == UInt8(ascii: "{") {
                    skipSpace()
                    _ = try string()
                    skipSpace()
                    try expect(UInt8(ascii: ":"))
                }
                wantValue = true
            } else if (b == UInt8(ascii: "]") && top == UInt8(ascii: "[")) || (b == UInt8(ascii: "}") && top == UInt8(ascii: "{")) {
                stack.removeLast()
                if stack.isEmpty { return }
            } else {
                throw SetupJSONError()
            }
        }
    }
}

/// Parse `data` as JSON.parse would parse its UTF-8 text. Nil for anything it refuses.
func parseSetupJSON(_ data: Data) -> SetupJSON? {
    let text = String(decoding: data, as: UTF8.self)
    var parser = SetupJSONParser(Array(text.utf8))
    guard let value = try? parser.value(depth: 0) else { return nil }
    parser.skipSpace()
    return parser.atEnd ? value : nil
}

// MARK: - The check

private struct SetupInvalid: Error {
    let detail: String
}

private func fail(_ place: String, _ why: String) -> SetupInvalid { SetupInvalid(detail: "\(place): \(why)") }

private let maxSafeInteger = 9_007_199_254_740_991.0

private func safeInteger(_ v: SetupJSON) -> Int? {
    guard case .number(let d) = v, d.isFinite, d == d.rounded(), abs(d) <= maxSafeInteger else { return nil }
    return Int(d)
}

private func objectAt(_ v: SetupJSON?, _ place: String, _ keys: [String]) throws -> [String: SetupJSON] {
    guard case .object(let o)? = v else { throw fail(place, "is not an object") }
    for k in o.keys where !keys.contains(k) { throw fail(place, "has an unknown field \"\(k)\"") }
    return o
}

private func oneOf<T: RawRepresentable & CaseIterable>(_ v: SetupJSON?, _ place: String) throws -> T where T.RawValue == String {
    guard case .string(let s)? = v, let value = T(rawValue: s) else {
        throw fail(place, "is not one of " + T.allCases.map(\.rawValue).joined(separator: ", "))
    }
    return value
}

private func daysIn(month: Int, year: Int) -> Int {
    switch month {
    case 2: return (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 ? 29 : 28
    case 4, 6, 9, 11: return 30
    default: return 31
    }
}

/// True for a UTC second stamp that names a real instant (no 30 February, no hour 24).
func isSetupStamp(_ text: String) -> Bool {
    let b = Array(text.utf8)
    guard b.count == 20, b[4] == 0x2D, b[7] == 0x2D, b[10] == 0x54, b[13] == 0x3A, b[16] == 0x3A, b[19] == 0x5A else {
        return false
    }
    func num(_ range: Range<Int>) -> Int? {
        var n = 0
        for i in range {
            guard b[i] >= 0x30, b[i] <= 0x39 else { return nil }
            n = n * 10 + Int(b[i] - 0x30)
        }
        return n
    }
    guard let year = num(0..<4), let month = num(5..<7), let day = num(8..<10), let hour = num(11..<13),
        let minute = num(14..<16), let second = num(17..<19)
    else { return false }
    return (1...12).contains(month) && day >= 1 && day <= daysIn(month: month, year: year) && hour < 24
        && minute < 60 && second < 60
}

/// `date` as a record stamp: UTC, whole seconds.
func setupStamp(_ date: Date) -> String {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone(identifier: "UTC") ?? .current
    let c = calendar.dateComponents([.year, .month, .day, .hour, .minute, .second], from: date)
    return String(
        format: "%04d-%02d-%02dT%02d:%02d:%02dZ", c.year ?? 0, c.month ?? 0, c.day ?? 0, c.hour ?? 0, c.minute ?? 0,
        c.second ?? 0)
}

private func stampAt(_ v: SetupJSON?, _ place: String, extra: [String] = []) throws -> SetupStamp {
    let o = try objectAt(v, place, ["by", "at"] + extra)
    let by: SetupWriter = try oneOf(o["by"], place + ".by")
    guard case .string(let at)? = o["at"], isSetupStamp(at) else {
        throw fail(place + ".at", "is not a UTC time like 2026-12-06T10:02:11Z")
    }
    return SetupStamp(by: by, at: at)
}

private func isClientID(_ s: String) -> Bool {
    let b = Array(s.utf8)
    guard (1...40).contains(b.count), (0x61...0x7A).contains(b[0]) else { return false }
    return b.dropFirst().allSatisfy { (0x61...0x7A).contains($0) || (0x30...0x39).contains($0) || $0 == 0x2D }
}

private func draftAt(_ v: SetupJSON?, _ place: String) throws -> SetupDraft {
    let o = try objectAt(v, place, ["step", "selectedClients", "deviceKind", "desktopApps"])
    var draft = SetupDraft(step: try oneOf(o["step"], place + ".step"))
    if let list = o["selectedClients"] {
        guard case .array(let items) = list, items.count <= setupRecordMaxDraftClients else {
            throw fail(place + ".selectedClients", "is not a list of at most \(setupRecordMaxDraftClients) client ids")
        }
        var ids: [String] = []
        for item in items {
            guard case .string(let id) = item, isClientID(id) else {
                throw fail(place + ".selectedClients", "holds something that is not a client id")
            }
            ids.append(id)
        }
        if Set(ids).count != ids.count { throw fail(place + ".selectedClients", "repeats an id") }
        draft.selectedClients = ids
    }
    if let kind = o["deviceKind"] { draft.deviceKind = try oneOf(kind, place + ".deviceKind") }
    if let apps = o["desktopApps"] {
        guard case .bool(let on) = apps else { throw fail(place + ".desktopApps", "is not true or false") }
        draft.desktopApps = on
    }
    return draft
}

private func consentAt(_ v: SetupJSON?) throws -> SetupConsent {
    let stamp = try stampAt(v, "consent", extra: ["defaultsVersion", "desktopApps"])
    guard case .object(let o)? = v else { throw fail("consent", "is not an object") }
    guard let dv = o["defaultsVersion"].flatMap(safeInteger), dv >= 1 else {
        throw fail("consent.defaultsVersion", "is not a whole number of 1 or more")
    }
    guard case .bool(let apps)? = o["desktopApps"] else { throw fail("consent.desktopApps", "is not true or false") }
    return SetupConsent(defaultsVersion: dv, desktopApps: apps, stamp: stamp)
}

private func keyedAt<K: RawRepresentable & CaseIterable & Hashable, V>(
    _ v: SetupJSON?, _ place: String, _ each: (SetupJSON, String) throws -> V
) throws -> [K: V] where K.RawValue == String {
    let o = try objectAt(v, place, K.allCases.map(\.rawValue))
    var out: [K: V] = [:]
    for k in K.allCases {
        if let item = o[k.rawValue] { out[k] = try each(item, place + "." + k.rawValue) }
    }
    return out
}

private let setupRecordTopKeys = ["version", "deviceKind", "language", "consent", "skipped", "completedOnce", "drafts"]

/// Check a parsed record. `unsupportedVersion` is a whole-number version above this
/// build's; every other problem, a missing or malformed version included, is `invalid`.
func checkSetupRecord(_ raw: SetupJSON) -> SetupRecordCheck {
    do {
        guard case .object(let top) = raw else { throw fail("record", "is not an object") }
        if let version = top["version"].flatMap(safeInteger), version > setupRecordVersion {
            return .unsupportedVersion("version \(version) is newer than this build reads (\(setupRecordVersion))")
        }
        guard top["version"].flatMap(safeInteger) == setupRecordVersion else {
            throw fail("version", "is not \(setupRecordVersion)")
        }
        let o = try objectAt(raw, "record", setupRecordTopKeys)
        var r = SetupRecord()
        if let v = o["deviceKind"] {
            let s = try stampAt(v, "deviceKind", extra: ["value"])
            guard case .object(let f) = v else { throw fail("deviceKind", "is not an object") }
            r.deviceKind = SetupAnswer(value: try oneOf(f["value"], "deviceKind.value"), stamp: s)
        }
        if let v = o["language"] {
            let s = try stampAt(v, "language", extra: ["value"])
            guard case .object(let f) = v else { throw fail("language", "is not an object") }
            r.language = SetupAnswer(value: try oneOf(f["value"], "language.value"), stamp: s)
        }
        if let v = o["consent"] { r.consent = try consentAt(v) }
        if let v = o["skipped"] { r.skipped = try keyedAt(v, "skipped") { try stampAt($0, $1) } }
        if let v = o["completedOnce"] { r.completedOnce = try stampAt(v, "completedOnce") }
        if let v = o["drafts"] { r.drafts = try keyedAt(v, "drafts") { try draftAt($0, $1) } }
        return .ok(r)
    } catch let e as SetupInvalid {
        return .invalid(e.detail)
    } catch {
        return .invalid("record: \(error)")
    }
}

// MARK: - The bytes a writer produces

/// An ordered JSON value for the encoder: object keys keep the schema order.
private indirect enum OrderedJSON {
    case int(Int)
    case bool(Bool)
    case string(String)
    case array([OrderedJSON])
    case object([(String, OrderedJSON)])
}

private func quoted(_ s: String) -> String {
    var out = "\""
    for scalar in s.unicodeScalars {
        switch scalar {
        case "\"": out += "\\\""
        case "\\": out += "\\\\"
        case "\n": out += "\\n"
        case "\r": out += "\\r"
        case "\t": out += "\\t"
        case "\u{08}": out += "\\b"
        case "\u{0C}": out += "\\f"
        default:
            if scalar.value < 0x20 {
                out += String(format: "\\u%04x", scalar.value)
            } else {
                out.unicodeScalars.append(scalar)
            }
        }
    }
    return out + "\""
}

private func render(_ v: OrderedJSON, indent: String) -> String {
    let inner = indent + "  "
    switch v {
    case .int(let n): return String(n)
    case .bool(let b): return b ? "true" : "false"
    case .string(let s): return quoted(s)
    case .array(let items):
        if items.isEmpty { return "[]" }
        return "[\n" + items.map { inner + render($0, indent: inner) }.joined(separator: ",\n") + "\n" + indent + "]"
    case .object(let fields):
        if fields.isEmpty { return "{}" }
        return "{\n" + fields.map { inner + quoted($0.0) + ": " + render($0.1, indent: inner) }.joined(separator: ",\n")
            + "\n" + indent + "}"
    }
}

private func stampFields(_ s: SetupStamp) -> [(String, OrderedJSON)] {
    [("by", .string(s.by.rawValue)), ("at", .string(s.at))]
}

private func ordered(_ r: SetupRecord) -> OrderedJSON {
    var top: [(String, OrderedJSON)] = [("version", .int(setupRecordVersion))]
    if let d = r.deviceKind { top.append(("deviceKind", .object([("value", .string(d.value.rawValue))] + stampFields(d.stamp)))) }
    if let l = r.language { top.append(("language", .object([("value", .string(l.value.rawValue))] + stampFields(l.stamp)))) }
    if let c = r.consent {
        top.append((
            "consent",
            .object([("defaultsVersion", .int(c.defaultsVersion)), ("desktopApps", .bool(c.desktopApps))] + stampFields(c.stamp))
        ))
    }
    if let s = r.skipped {
        let fields = SetupStepID.allCases.compactMap { step in s[step].map { (step.rawValue, OrderedJSON.object(stampFields($0))) } }
        top.append(("skipped", .object(fields)))
    }
    if let c = r.completedOnce { top.append(("completedOnce", .object(stampFields(c)))) }
    if let drafts = r.drafts {
        let fields = SetupSurface.allCases.compactMap { surface -> (String, OrderedJSON)? in
            guard let d = drafts[surface] else { return nil }
            var f: [(String, OrderedJSON)] = [("step", .string(d.step.rawValue))]
            if let c = d.selectedClients { f.append(("selectedClients", .array(c.map { .string($0) }))) }
            if let k = d.deviceKind { f.append(("deviceKind", .string(k.rawValue))) }
            if let a = d.desktopApps { f.append(("desktopApps", .bool(a))) }
            return (surface.rawValue, .object(f))
        }
        top.append(("drafts", .object(fields)))
    }
    return .object(top)
}

/// The record as the CLI writes it: `JSON.stringify(record, null, 2)` in schema order,
/// then a newline. The same answers give the same bytes on both surfaces.
func encodeSetupRecord(_ r: SetupRecord) -> Data {
    Data((render(ordered(r), indent: "") + "\n").utf8)
}

// MARK: - Merge and conflict rules

/// One write's changes. Every field it sets is stamped with its `by` and `at`.
struct SetupRecordUpdate: Equatable {
    enum LanguageChange: Equatable {
        case set(SetupLanguage)
        /// Clear the answer, so the surfaces follow the system language.
        case clear
    }
    enum DraftChange: Equatable {
        case set(SetupDraft)
        case remove
    }

    let by: SetupWriter
    let at: String
    var deviceKind: SetupDeviceKind? = nil
    var language: LanguageChange? = nil
    var consent: (defaultsVersion: Int, desktopApps: Bool)? = nil
    var skip: [SetupStepID] = []
    var completedOnce = false
    /// The writer's own draft.
    var draft: DraftChange? = nil

    static func == (a: SetupRecordUpdate, b: SetupRecordUpdate) -> Bool {
        a.by == b.by && a.at == b.at && a.deviceKind == b.deviceKind && a.language == b.language
            && a.consent?.defaultsVersion == b.consent?.defaultsVersion && a.consent?.desktopApps == b.consent?.desktopApps
            && a.skip == b.skip && a.completedOnce == b.completedOnce && a.draft == b.draft
    }
}

/// The surface whose draft a writer owns. The legacy migration is the app's.
func setupDraftSurface(of writer: SetupWriter) -> SetupSurface {
    writer == .cli ? .cli : .app
}

/// Apply `update` to the record read just before the write (nil when there was none,
/// or it was ignored). A stamped field the update sets is replaced only when the
/// stored one is not newer; on an equal `at` the write being made wins.
/// `completedOnce` is history, so the first one stays.
func mergeSetupRecord(_ current: SetupRecord?, _ update: SetupRecordUpdate) -> SetupRecord {
    let base = current ?? SetupRecord()
    let stamp = SetupStamp(by: update.by, at: update.at)
    func wins(_ stored: SetupStamp?) -> Bool { stored.map { $0.at <= update.at } ?? true }
    var out = SetupRecord()

    if let kind = update.deviceKind, wins(base.deviceKind?.stamp) {
        out.deviceKind = SetupAnswer(value: kind, stamp: stamp)
    } else {
        out.deviceKind = base.deviceKind
    }

    switch update.language {
    case .some(let change) where wins(base.language?.stamp):
        if case .set(let language) = change { out.language = SetupAnswer(value: language, stamp: stamp) }
    default:
        out.language = base.language
    }

    if let consent = update.consent, wins(base.consent?.stamp) {
        out.consent = SetupConsent(defaultsVersion: consent.defaultsVersion, desktopApps: consent.desktopApps, stamp: stamp)
    } else {
        out.consent = base.consent
    }

    var skipped = base.skipped ?? [:]
    for step in update.skip where wins(skipped[step]) { skipped[step] = stamp }
    out.skipped = skipped.isEmpty ? nil : skipped

    out.completedOnce = base.completedOnce ?? (update.completedOnce ? stamp : nil)

    var drafts = base.drafts ?? [:]
    let own = setupDraftSurface(of: update.by)
    switch update.draft {
    case .remove?: drafts[own] = nil
    case .set(let draft)?: drafts[own] = draft
    case nil: break
    }
    out.drafts = drafts.isEmpty ? nil : drafts
    return out
}

/// The recorded consent when it covers the running build's default set, else nil.
func effectiveSetupConsent(_ record: SetupRecord?, defaultsVersion: Int) -> SetupConsent? {
    guard let c = record?.consent, c.defaultsVersion >= defaultsVersion else { return nil }
    return c
}

struct SetupStepState: Equatable {
    let done: Bool
    /// The person skipped the step and it is not done, so a wizard does not ask again.
    let skipped: Bool
    /// For a person-only step that is done: who recorded the answer, and when.
    var doneBy: SetupStamp? = nil
}

/// Whether `step` is done, by reality for a fact-backed step (`factsDone`) and by the
/// record for a person-only one (`device`, `consent`). Drafts and `completedOnce`
/// never decide it.
func setupStepState(_ step: SetupStepID, record: SetupRecord?, defaultsVersion: Int, factsDone: Bool?) -> SetupStepState {
    let skippedMark = record?.skipped?[step] != nil
    switch step {
    case .welcome:
        return SetupStepState(done: true, skipped: false)
    case .device, .consent:
        let answer = step == .device
            ? record?.deviceKind?.stamp : effectiveSetupConsent(record, defaultsVersion: defaultsVersion)?.stamp
        if let answer = answer { return SetupStepState(done: true, skipped: false, doneBy: answer) }
        return SetupStepState(done: false, skipped: skippedMark)
    default:
        let done = factsDone == true
        return SetupStepState(done: done, skipped: skippedMark && !done)
    }
}

/// The surface's draft with every choice a recorded answer already settled removed.
func setupDraftChoices(_ record: SetupRecord?, surface: SetupSurface, defaultsVersion: Int) -> SetupDraft? {
    guard var draft = record?.drafts?[surface] else { return nil }
    if record?.deviceKind != nil { draft.deviceKind = nil }
    if effectiveSetupConsent(record, defaultsVersion: defaultsVersion) != nil { draft.desktopApps = nil }
    return draft
}

/// What the app does with its old completion flag on the first launch of a build that
/// has the record: `writeCompleted` stores `completedOnce` by `app-legacy`,
/// `finishRow` writes nothing and shows the "Finish setup" row, `none` leaves all as is.
enum SetupLegacyFlagOutcome: String {
    case none
    case writeCompleted = "write-completed"
    case finishRow = "finish-row"
}

func setupLegacyFlagOutcome(flagSet: Bool, requiredStepsDone: Bool, record: SetupRecord?) -> SetupLegacyFlagOutcome {
    if !flagSet || record?.completedOnce != nil { return .none }
    return requiredStepsDone ? .writeCompleted : .finishRow
}

/// The update `writeCompleted` makes.
func setupLegacyCompletionUpdate(at: String) -> SetupRecordUpdate {
    SetupRecordUpdate(by: .appLegacy, at: at, completedOnce: true)
}

/// The record's directory on macOS: beside the app's other files, whether or not the
/// CLI wrote it first.
func setupRecordDirectory(home: String) -> String {
    (home as NSString).appendingPathComponent("Library/Application Support/Browxai")
}

func setupRecordPath(home: String) -> String {
    (setupRecordDirectory(home: home) as NSString).appendingPathComponent(setupRecordFileName)
}
