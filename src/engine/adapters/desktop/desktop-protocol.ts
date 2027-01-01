// The helper protocol (RFC 0016 section 1.3): newline-delimited JSON-RPC 2.0
// over a local socket or pipe, one method per `DesktopDriver` member plus
// `hello` for the protocol version and the permission state.
//
// The daemon owns policy and the tool surface. The helper owns the OS calls and
// the last-moment checks. This module is the wire between them: the method
// table, the frame shapes and the line framing. It does no I/O.
//
// A refusal from the helper is a JSON-RPC error whose `data.code` is the stable
// refusal code (`desktop-target-not-frontmost`, `macos-app-not-trusted`, ...).
// The client turns it into a `DesktopError` with that code, so a refusal made
// in the helper reads the same as one made in the daemon.

import type { NativePoint } from "../../native-types.js";
import type {
  DesktopApp,
  DesktopAxTreeState,
  DesktopElementAction,
  DesktopElementPath,
  DesktopForeground,
  DesktopHello,
  DesktopHit,
  DesktopInputTarget,
  DesktopKeyChord,
  DesktopMatch,
  DesktopPermissions,
  DesktopPointerEvent,
  DesktopQuery,
  DesktopTree,
  DesktopTreeBudget,
  DesktopWindow,
} from "../../desktop-types.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";

/** Bumped on any change a peer on the old version would misread. */
export const DESKTOP_PROTOCOL_VERSION = 1;

/** Largest frame either side accepts. A window capture is the largest answer:
 *  a 6K window as base64 PNG fits well inside this. */
export const MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** Params and result of every method. `captureWindow` carries base64 PNG on the
 *  wire; the client decodes it. */
export interface DesktopMethods {
  hello: { params: { protocol: number }; result: DesktopHello };
  requestPermissions: { params: Record<string, never>; result: DesktopPermissions };
  apps: { params: Record<string, never>; result: DesktopApp[] };
  launch: { params: { identity: string }; result: DesktopApp };
  quit: { params: { identity: string }; result: null };
  windows: { params: { pid: number }; result: DesktopWindow[] };
  focusWindow: { params: { windowId: string }; result: null };
  tree: {
    params: { pid: number; windowId: string; budget: DesktopTreeBudget };
    result: DesktopTree;
  };
  find: { params: { query: DesktopQuery }; result: DesktopMatch[] };
  act: { params: { path: DesktopElementPath; action: DesktopElementAction }; result: null };
  setValue: { params: { path: DesktopElementPath; text: string }; result: null };
  pointer: { params: { target: DesktopInputTarget; event: DesktopPointerEvent }; result: null };
  keys: { params: { target: DesktopInputTarget; chord: DesktopKeyChord }; result: null };
  text: { params: { target: DesktopInputTarget; text: string }; result: { sent: number } };
  scroll: {
    params: { target: DesktopInputTarget; at: NativePoint; dx: number; dy: number };
    result: null;
  };
  frontmost: { params: Record<string, never>; result: DesktopForeground };
  hitTest: { params: { point: NativePoint }; result: DesktopHit };
  captureWindow: {
    params: { windowId: string };
    result: { pngBase64: string; width: number; height: number };
  };
  humanIdleMs: { params: Record<string, never>; result: { ms: number } };
  axTreeEnable: { params: { pid: number }; result: { state: DesktopAxTreeState } };
  axTreeRestore: { params: { pid: number }; result: null };
  axEnhancedEnable: { params: { pid: number }; result: { state: DesktopAxTreeState } };
  axEnhancedRestore: { params: { pid: number }; result: null };
  close: { params: Record<string, never>; result: null };
}

export type DesktopMethod = keyof DesktopMethods;

/** Every method, in `DesktopDriver` order. */
export const DESKTOP_METHODS: readonly DesktopMethod[] = [
  "hello",
  "requestPermissions",
  "apps",
  "launch",
  "quit",
  "windows",
  "focusWindow",
  "tree",
  "find",
  "act",
  "setValue",
  "pointer",
  "keys",
  "text",
  "scroll",
  "frontmost",
  "hitTest",
  "captureWindow",
  "humanIdleMs",
  "axTreeEnable",
  "axTreeRestore",
  "axEnhancedEnable",
  "axEnhancedRestore",
  "close",
];

/** The `hello.features` entry of a helper that serves `axTreeEnable` and
 *  `axTreeRestore` (RFC 0021 section 3.7). Without it neither is called, so an
 *  older helper never sees a method it does not know. */
export const DESKTOP_FEATURE_AX_TREE = "ax-tree";

/** The `hello.features` entry of a helper that serves `axEnhancedEnable` and
 *  `axEnhancedRestore` (RFC 0021 Q5). Without it neither is called, so an older
 *  helper never sees a method it does not know. */
export const DESKTOP_FEATURE_AX_ENHANCED = "ax-enhanced";

export interface RpcRequest<M extends DesktopMethod = DesktopMethod> {
  jsonrpc: "2.0";
  id: number;
  method: M;
  params: DesktopMethods[M]["params"];
}

/** `data.code` carries the refusal code; `data` may carry more fields, such as
 *  `sent` on a refusal part way through typing. */
export interface RpcErrorObject {
  code: number;
  message: string;
  data?: { code?: string } & Record<string, unknown>;
}

export type RpcResponse =
  | { jsonrpc: "2.0"; id: number; result: unknown }
  | { jsonrpc: "2.0"; id: number; error: RpcErrorObject };

/** JSON-RPC 2.0's own error codes, plus one for a refusal. */
export const RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** A guard rail refused the call. `data.code` names it. */
  refused: -32000,
} as const;

/** One frame on the wire. */
export function encodeFrame(message: RpcRequest | RpcResponse): string {
  return `${JSON.stringify(message)}\n`;
}

function protocolError(detail: string): DesktopError {
  return new DesktopError(DESKTOP_EXTRA_CODES.helperProtocol, detail);
}

/** Read a response frame, or throw `desktop-helper-protocol-error`. */
export function decodeResponse(line: string): RpcResponse {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw protocolError("the helper sent a frame that is not JSON");
  }
  const v = value as Partial<{ jsonrpc: unknown; id: unknown; result: unknown; error: unknown }>;
  if (typeof value !== "object" || value === null || v.jsonrpc !== "2.0") {
    throw protocolError("the helper sent a frame that is not JSON-RPC 2.0");
  }
  if (typeof v.id !== "number") throw protocolError("the helper sent a response with no id");
  if ("error" in v) {
    const e = v.error as Partial<RpcErrorObject> | null;
    if (!e || typeof e.code !== "number" || typeof e.message !== "string") {
      throw protocolError("the helper sent a malformed error object");
    }
    return { jsonrpc: "2.0", id: v.id, error: e as RpcErrorObject };
  }
  if (!("result" in v)) throw protocolError("the helper sent a response with no result");
  return { jsonrpc: "2.0", id: v.id, result: v.result };
}

/** Splits a byte stream into lines. Feed it chunks; it returns the complete
 *  lines and keeps the remainder. A line past `MAX_FRAME_BYTES` throws, so a
 *  peer that never sends a newline cannot grow the buffer without bound. */
export class LineDecoder {
  private pending = "";

  constructor(private readonly maxBytes: number = MAX_FRAME_BYTES) {}

  push(chunk: string): string[] {
    this.pending += chunk;
    const lines = this.pending.split("\n");
    this.pending = lines.pop() ?? "";
    if (this.pending.length > this.maxBytes) {
      this.pending = "";
      throw protocolError(`a frame from the helper is over ${this.maxBytes} bytes`);
    }
    return lines.filter((l) => l.trim() !== "");
  }
}

/** The byte pipe to one helper: a socket on macOS and Linux, a named pipe on
 *  Windows, an in-memory pair in tests. */
export interface DesktopTransport {
  send(line: string): void;
  onData(listener: (chunk: string) => void): void;
  onClose(listener: (reason?: Error) => void): void;
  close(): void;
}
