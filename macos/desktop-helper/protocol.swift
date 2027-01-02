// JSON-RPC 2.0 newline-delimited wire protocol for the macOS desktop helper (RFC 0016 section 1.3).
// Matches src/engine/adapters/desktop/desktop-protocol.ts verbatim.

import Foundation

let desktopProtocolVersion = 1
let maxWireLineBytes = 64 * 1024 * 1024

let rpcErrorParse = -32700
let rpcErrorInvalidRequest = -32600
let rpcErrorMethodNotFound = -32601
let rpcErrorInvalidParams = -32602
let rpcErrorRefused = -32000

struct HelperError: Error {
    let code: String
    let message: String
    let rpcCode: Int
    let sent: Int?

    init(code: String, message: String, rpcCode: Int = rpcErrorRefused, sent: Int? = nil) {
        self.code = code
        self.message = message
        self.rpcCode = rpcCode
        self.sent = sent
    }

    /// This refusal with the count of UTF-16 code units typed before it, if any.
    func afterSending(_ count: Int) -> HelperError {
        guard count > 0 else { return self }
        return HelperError(
            code: code, message: "\(message) Stopped after sending \(count) characters.", rpcCode: rpcCode, sent: count)
    }
}

struct WireRect: Encodable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct WirePermissions: Encodable {
    let accessibility: Bool
    let screenRecording: Bool
}

/// Optional permission kind accepted by `requestPermissions` (RFC 0024 section 3).
/// Strictly allowlisted: omitted requests both permissions; `"accessibility"` requests
/// Accessibility only; `"screenRecording"` requests Screen Recording only.
enum DesktopPermissionKind: String, CaseIterable, Equatable {
    case accessibility
    case screenRecording
}

/// Strictly parse the optional `kind` parameter for `requestPermissions`.
/// Returns `nil` only when `"kind"` is absent; rejects any unknown string, `null`, or
/// non-string value fail-closed with JSON-RPC invalid params (-32602).
func parseRequestPermissionsKind(_ params: [String: Any]) throws -> DesktopPermissionKind? {
    guard let raw = params["kind"] else { return nil }
    guard let str = raw as? String, let kind = DesktopPermissionKind(rawValue: str) else {
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "invalid 'kind' parameter; expected 'accessibility' or 'screenRecording'",
            rpcCode: rpcErrorInvalidParams
        )
    }
    return kind
}

struct WireHello: Encodable {
    let `protocol`: Int
    let helperVersion: String
    let platform: String
    let osVersion: String
    let permissions: WirePermissions
    let stopped: Bool
    /// Optional methods this helper serves (RFC 0021 section 3.7).
    let features: [String]
}

/// The `hello.features` entry for `axTreeEnable` and `axTreeRestore`.
let desktopFeatureAxTree = "ax-tree"
/// The `hello.features` entry for `axEnhancedEnable` and `axEnhancedRestore`.
let desktopFeatureAxEnhanced = "ax-enhanced"

struct WireAxTreeEnable: Encodable {
    /// `set`, `already-on`, `unsupported` or `voiceover-skipped`.
    let state: String
}

struct WireApp: Encodable {
    let identity: String
    let pid: Int32
    let name: String
    let frontmost: Bool
    /// On a `launch` result only, left out when nil: whether this call started
    /// the process.
    var started: Bool? = nil
}

struct WireWindow: Encodable {
    let windowId: String
    let pid: Int32
    let title: String
    let frame: WireRect
    let onScreen: Bool
    let focused: Bool
    let minimized: Bool
}

struct WireNode: Encodable {
    let type: String
    let role: String
    let subrole: String?
    let identifier: String?
    let label: String?
    let value: String?
    let placeholder: String?
    let secure: Bool
    let enabled: Bool
    let visible: Bool
    let focused: Bool?
    let selected: Bool?
    /// `true`, `false` or `mixed` for a check box, radio button, switch or
    /// toggle whose value says so (ax-toggle-model.swift); absent otherwise.
    let checked: String?
    let rect: WireRect
    let windowId: String
    let pid: Int32
    let children: [WireNode]
}

struct WireTruncation: Encodable {
    let reason: String
    let nodes: Int
    let ms: Int
}

/// One read the tree walk made for a toggle that gave no checked state: the
/// attribute, the call (`multiple` or `single`), the AXError name and the
/// Core Foundation type of what came back. Never the value.
struct WireToggleRead: Encodable, Equatable {
    let attribute: String
    let call: String
    let error: String
    let valueType: String
}

/// One attribute a sampled toggle was read for: the name, the Core Foundation
/// type of what came back and, only for a boolean or a finite number, the
/// value. A string, an array, an element or a URL never has a value here.
struct WireToggleScalar: Encodable, Equatable {
    let attribute: String
    let type: String
    let value: AxToggleScalarValue?

    private enum CodingKeys: String, CodingKey { case attribute, type, value }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(attribute, forKey: .attribute)
        try container.encode(type, forKey: .type)
        switch value {
        case .bool(let flag)?: try container.encode(flag, forKey: .value)
        case .number(let number)?: try container.encode(number, forKey: .value)
        case nil: break
        }
    }
}

/// A toggle without a state, by role, with the reads it got. No title, no value.
/// For a sampled toggle the walk adds whether it has a role description (never
/// the text), its sorted attribute names and its number or boolean attributes.
struct WireToggleGap: Encodable {
    let role: String
    let subrole: String?
    let reads: [WireToggleRead]
    var hasRoleDescription: Bool? = nil
    var attributes: [String]? = nil
    var scalars: [WireToggleScalar]? = nil
}

/// How many toggles gave no checked state in one walk, and the reads of the
/// first `axToggleGapSampleLimit` of them (ax-toggle-model.swift).
struct WireToggleGaps: Encodable {
    let count: Int
    let samples: [WireToggleGap]
}

struct WireTree: Encodable {
    let root: WireNode
    let nodes: Int
    let ms: Int
    let truncated: WireTruncation?
    /// Absent when every toggle gave a state.
    let toggleGaps: WireToggleGaps?
}

struct WireElementPath: Encodable {
    let pid: Int32
    let windowId: String
    let indexPath: [Int]
    let identifier: String?
    /// The raw role and the label the snapshot saw at the end of the path. With
    /// a role, the resolver checks the node at the index against them, and finds
    /// the one matching child of the same parent when the index moved
    /// (ax-path-model.swift).
    let role: String?
    let label: String?
}

struct WireMatch: Encodable {
    let path: WireElementPath
    let node: WireNode
}

struct WireForeground: Encodable {
    let pid: Int32
    let identity: String?
    let focusedWindowId: String?
}

struct WireCapture: Encodable {
    let pngBase64: String
    let width: Int
    let height: Int
}

struct WireHit: Encodable {
    let pid: Int32
    let windowId: String?
    let role: String?
}

struct WireIdle: Encodable {
    let ms: Int
}

struct WireTextSent: Encodable {
    let sent: Int
}

struct WireInputTarget {
    let pid: Int32
    let windowId: String
}

struct WirePointerEvent {
    let kind: String
    let x: Double
    let y: Double
    let button: String
}

struct WireKeyChord {
    let key: String
    let modifiers: [String]
}

struct WireNullResultEnvelope: Encodable {
    let jsonrpc: String = "2.0"
    let id: Int

    enum CodingKeys: String, CodingKey {
        case jsonrpc, id, result
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(jsonrpc, forKey: .jsonrpc)
        try container.encode(id, forKey: .id)
        try container.encodeNil(forKey: .result)
    }
}

struct WireErrorData: Encodable {
    let code: String
    let sent: Int?
}

struct WireErrorObject: Encodable {
    let code: Int
    let message: String
    let data: WireErrorData
}

struct WireResultEnvelope<T: Encodable>: Encodable {
    let jsonrpc: String = "2.0"
    let id: Int
    let result: T
}

struct WireErrorEnvelope: Encodable {
    let jsonrpc: String = "2.0"
    let id: Int
    let error: WireErrorObject
}

struct TreeBudget {
    let maxNodes: Int
    let maxDepth: Int
    let maxMs: Int
    let includeHidden: Bool
    let scope: String
}

struct TreeQuery {
    let pid: Int32
    let windowId: String?
    let identifier: String?
    let role: String?
    let label: String?
}

func encodeLine<T: Encodable>(_ value: T) -> Data {
    let encoder = JSONEncoder()
    guard var data = try? encoder.encode(value) else {
        let fallback = "{\"jsonrpc\":\"2.0\",\"id\":0,\"error\":{\"code\":-32603,\"message\":\"failed to encode response\",\"data\":{\"code\":\"desktop-helper-protocol-error\"}}}\n"
        return Data(fallback.utf8)
    }
    data.append(0x0a)
    return data
}

func encodeOk<T: Encodable>(id: Int, result: T) -> Data {
    return encodeLine(WireResultEnvelope(id: id, result: result))
}

func encodeOkNull(id: Int) -> Data {
    return encodeLine(WireNullResultEnvelope(id: id))
}

func encodeErr(
    id: Int,
    code: String,
    message: String,
    rpcCode: Int = rpcErrorRefused,
    sent: Int? = nil
) -> Data {
    return encodeLine(
        WireErrorEnvelope(
            id: id,
            error: WireErrorObject(
                code: rpcCode,
                message: message,
                data: WireErrorData(code: code, sent: sent)
            )
        )
    )
}

func requireInt(_ dict: [String: Any], _ key: String) throws -> Int {
    guard let num = dict[key] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "missing or invalid integer parameter '\(key)'",
            rpcCode: rpcErrorInvalidParams
        )
    }
    return num.intValue
}

func requireDouble(_ dict: [String: Any], _ key: String) throws -> Double {
    guard let num = dict[key] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "missing or invalid numeric parameter '\(key)'",
            rpcCode: rpcErrorInvalidParams
        )
    }
    return num.doubleValue
}

func requireString(_ dict: [String: Any], _ key: String) throws -> String {
    guard let str = dict[key] as? String else {
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "missing or invalid string parameter '\(key)'",
            rpcCode: rpcErrorInvalidParams
        )
    }
    return str
}

func optionalString(_ dict: [String: Any], _ key: String) -> String? {
    guard let str = dict[key] as? String, !str.isEmpty else { return nil }
    return str
}

func parseBudget(_ dict: [String: Any]) throws -> TreeBudget {
    guard let raw = dict["budget"] as? [String: Any] else {
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "missing 'budget' parameter",
            rpcCode: rpcErrorInvalidParams
        )
    }
    let maxNodes = max(1, try requireInt(raw, "maxNodes"))
    let maxDepth = max(1, try requireInt(raw, "maxDepth"))
    let maxMs = max(50, try requireInt(raw, "maxMs"))
    let includeHidden = (raw["includeHidden"] as? Bool) ?? false
    let scope = (raw["scope"] as? String) ?? "window"
    return TreeBudget(
        maxNodes: maxNodes,
        maxDepth: maxDepth,
        maxMs: maxMs,
        includeHidden: includeHidden,
        scope: scope
    )
}

func parseElementPath(_ dict: [String: Any]) throws -> WireElementPath {
    guard let raw = dict["path"] as? [String: Any] else {
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "missing 'path' parameter",
            rpcCode: rpcErrorInvalidParams
        )
    }
    let pid = Int32(try requireInt(raw, "pid"))
    let windowId = try requireString(raw, "windowId")
    var indexPath: [Int] = []
    if let rawIndices = raw["indexPath"] as? [Any] {
        for item in rawIndices {
            guard let num = item as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() else {
                throw HelperError(
                    code: "desktop-helper-protocol-error",
                    message: "invalid index in 'path.indexPath'",
                    rpcCode: rpcErrorInvalidParams
                )
            }
            indexPath.append(num.intValue)
        }
    }
    return WireElementPath(
        pid: pid,
        windowId: windowId,
        indexPath: indexPath,
        identifier: optionalString(raw, "identifier"),
        role: optionalString(raw, "role"),
        label: optionalString(raw, "label")
    )
}

func parseInputTarget(_ dict: [String: Any]) throws -> WireInputTarget {
    guard let raw = dict["target"] as? [String: Any] else {
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "missing 'target' parameter",
            rpcCode: rpcErrorInvalidParams
        )
    }
    let pid = Int32(try requireInt(raw, "pid"))
    let windowId = try requireString(raw, "windowId")
    return WireInputTarget(pid: pid, windowId: windowId)
}

func parsePointerEvent(_ dict: [String: Any]) throws -> WirePointerEvent {
    guard let raw = dict["event"] as? [String: Any],
        let at = raw["at"] as? [String: Any]
    else {
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "missing 'event' or 'event.at' parameter",
            rpcCode: rpcErrorInvalidParams
        )
    }
    let kind = try requireString(raw, "kind")
    let button = (raw["button"] as? String) ?? "left"
    let x = try requireDouble(at, "x")
    let y = try requireDouble(at, "y")
    return WirePointerEvent(kind: kind, x: x, y: y, button: button)
}

func parseKeyChord(_ dict: [String: Any]) throws -> WireKeyChord {
    guard let raw = dict["chord"] as? [String: Any] else {
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "missing 'chord' parameter",
            rpcCode: rpcErrorInvalidParams
        )
    }
    let key = try requireString(raw, "key")
    let modifiers = (raw["modifiers"] as? [String]) ?? []
    return WireKeyChord(key: key, modifiers: modifiers)
}
