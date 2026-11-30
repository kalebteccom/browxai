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

/// Methods that mutate apps, focus, or send input. This read-only build refuses
/// every one of them with `desktop-input-not-built`.
let inputAndLifecycleMethods: Set<String> = [
    "act",
    "setValue",
    "pointer",
    "keys",
    "text",
    "scroll",
    "launch",
    "quit",
    "focusWindow",
]

struct HelperError: Error {
    let code: String
    let message: String
    let rpcCode: Int

    init(code: String, message: String, rpcCode: Int = rpcErrorRefused) {
        self.code = code
        self.message = message
        self.rpcCode = rpcCode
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

struct WireHello: Encodable {
    let `protocol`: Int
    let helperVersion: String
    let platform: String
    let osVersion: String
    let permissions: WirePermissions
    let stopped: Bool
}

struct WireApp: Encodable {
    let identity: String
    let pid: Int32
    let name: String
    let frontmost: Bool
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

struct WireTree: Encodable {
    let root: WireNode
    let nodes: Int
    let ms: Int
    let truncated: WireTruncation?
}

struct WireElementPath: Encodable {
    let pid: Int32
    let windowId: String
    let indexPath: [Int]
    let identifier: String?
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

func encodeErr(id: Int, code: String, message: String, rpcCode: Int = rpcErrorRefused) -> Data {
    return encodeLine(
        WireErrorEnvelope(
            id: id,
            error: WireErrorObject(code: rpcCode, message: message, data: WireErrorData(code: code))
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
