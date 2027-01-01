// Startup validation, framing, handshake verification, and request-building
// helpers for OperatorLink. Kept in a sibling module so operator-channel.ts
// stays focused on connection lifecycle and pending-request orchestration.

import { randomBytes } from "node:crypto";
import { log } from "../util/logging.js";
import { PACKAGE_VERSION } from "../util/version.js";
import { capabilityMissing, type CapabilityConfig } from "../util/capabilities.js";
import {
  classOf,
  dedupeKey,
  requestFrame,
  type OperatorAsk,
  type PromptClass,
} from "./operator-frames.js";
import {
  MAX_FRAME_BYTES,
  MIN_TOKEN_LENGTH,
  OPERATOR_CLOSED,
  OPERATOR_PROTOCOL_VERSION,
  checkOperatorSocket,
  handshakeProof,
  proofMatches,
  takeOperatorEnv,
  type AnswerRules,
} from "./operator-protocol.js";
import {
  operatorChannelWanted,
  operatorCombinationWarnings,
  type OperatorAnswer,
  type OperatorChannelSources,
  type PendingOperatorRequest,
} from "./operator-channel-remember.js";

export const HANDSHAKE_TIMEOUT_MS = 5_000;
export const BACKOFF_START_MS = 250;
export const BACKOFF_MAX_MS = 5_000;

/** Validated startup inputs required to dial the operator daemon. */
export interface OperatorStartupConfig {
  socketPath: string;
  token: string;
  liveView: boolean;
}

/** Validated outbound ask ready for admission checks and queueing. */
export type BuiltOperatorRequest =
  | {
      ok: true;
      id: string;
      cls: PromptClass;
      key: string | null;
      frame: Record<string, unknown>;
      rules: AnswerRules;
    }
  | { ok: false; error: Error };

/** Result of validating the daemon's `welcome` frame and HMAC proof. */
export type WelcomeCheckResult =
  | { kind: "malformed" }
  | { kind: "auth-failed" }
  | { kind: "ok"; authFrame: Record<string, unknown> };

/** Build the wire `hello` frame sent as soon as the transport connects. */
export function buildHelloFrame(nonce: string): Record<string, unknown> {
  return {
    type: "hello",
    nonce,
    browxai: PACKAGE_VERSION,
    pid: process.pid,
  };
}

/** Build and size-check an outbound request frame before admission checks. */
export function buildOperatorRequest(req: OperatorAsk, now: number): BuiltOperatorRequest {
  const id = `req_${randomBytes(16).toString("hex")}`;
  const { frame, rules } = requestFrame(id, req, now);
  if (
    Buffer.byteLength(JSON.stringify({ ...frame, v: OPERATOR_PROTOCOL_VERSION }), "utf8") + 1 >
    MAX_FRAME_BYTES
  ) {
    return { ok: false, error: new Error("operator-channel: the request is too large to send") };
  }
  const cls = classOf(req.prompt);
  const key = dedupeKey(cls, frame, req);
  return { ok: true, id, cls, key, frame, rules };
}

/** A repeat of a page prompt already out waits on the same answer. */
export function joinOperatorAsk(
  first: Promise<OperatorAnswer>,
  signal?: AbortSignal,
): Promise<OperatorAnswer> {
  return new Promise<OperatorAnswer>((resolve, reject) => {
    const onAbort = (): void => reject(new Error("bridge detached"));
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    first.then(
      (a) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(a);
      },
      (e: Error) => {
        signal?.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Serialize one outbound wire frame with protocol version, returning null if
 *  the encoded line exceeds `MAX_FRAME_BYTES`. */
export function encodeOperatorFrame(frame: Record<string, unknown>): string | null {
  const line = JSON.stringify({ ...frame, v: OPERATOR_PROTOCOL_VERSION });
  // The receiver drops a connection on an oversized line, so one that big
  // never goes out: it would loop through redial and resend.
  if (Buffer.byteLength(line, "utf8") + 1 > MAX_FRAME_BYTES) return null;
  return line + "\n";
}

/** Append an incoming chunk to `state.buf` and deliver complete lines while
 *  `onLine` returns true. Returns `"overflow"` when any line or remainder
 *  exceeds `MAX_FRAME_BYTES` in UTF-8 bytes. */
export function consumeOperatorChunk(
  state: { buf: string },
  chunk: string,
  onLine: (line: string) => boolean,
): "ok" | "overflow" {
  let nl = chunk.indexOf("\n");
  if (nl < 0) {
    if (Buffer.byteLength(state.buf, "utf8") + Buffer.byteLength(chunk, "utf8") > MAX_FRAME_BYTES) {
      state.buf = "";
      return "overflow";
    }
    state.buf += chunk;
    return "ok";
  }

  const head = chunk.slice(0, nl);
  if (Buffer.byteLength(state.buf, "utf8") + Buffer.byteLength(head, "utf8") > MAX_FRAME_BYTES) {
    state.buf = "";
    return "overflow";
  }
  const firstLine = state.buf + head;
  state.buf = "";
  let cursor = nl + 1;
  if (!onLine(firstLine)) {
    state.buf = "";
    return "ok";
  }

  while ((nl = chunk.indexOf("\n", cursor)) >= 0) {
    const line = chunk.slice(cursor, nl);
    cursor = nl + 1;
    if (Buffer.byteLength(line, "utf8") > MAX_FRAME_BYTES) return "overflow";
    if (!onLine(line)) {
      state.buf = "";
      return "ok";
    }
  }

  const remainder = chunk.slice(cursor);
  if (Buffer.byteLength(remainder, "utf8") > MAX_FRAME_BYTES) return "overflow";
  state.buf = remainder;
  return "ok";
}

/** Parse one wire line as a version-matched JSON object frame, or null. */
export function parseOperatorFrameLine(line: string): Record<string, unknown> | null {
  let frame: unknown;
  try {
    frame = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return null;
  const f = frame as Record<string, unknown>;
  if (f.v !== OPERATOR_PROTOCOL_VERSION) return null;
  return f;
}

function hasAsciiControl(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Verify the daemon's `welcome` frame and HMAC proof, producing the client
 *  `auth` frame on success. */
export function verifyWelcomeAndBuildAuth(
  token: string,
  helloNonce: string,
  f: Record<string, unknown>,
): WelcomeCheckResult {
  if (
    f.type !== "welcome" ||
    typeof f.nonce !== "string" ||
    f.nonce.length === 0 ||
    f.nonce.length > 128 ||
    hasAsciiControl(f.nonce)
  ) {
    return { kind: "malformed" };
  }
  const expected = handshakeProof(token, "daemon", helloNonce, f.nonce);
  if (!proofMatches(expected, f.proof)) {
    return { kind: "auth-failed" };
  }
  return {
    kind: "ok",
    authFrame: {
      type: "auth",
      proof: handshakeProof(token, "browxai", helloNonce, f.nonce),
    },
  };
}

/** Error reply sent when a daemon sends `view.start` while live-view is off. */
export function viewDisabledReply(f: Record<string, unknown>): Record<string, unknown> | null {
  if (f.type !== "view.start") return null;
  const session = typeof f.session === "string" ? { session: f.session.slice(0, 128) } : {};
  return { type: "error", code: "view-disabled", ...session };
}

/** True for inbound live-view control frame types routed to the hub. */
export function isViewControlType(type: unknown): boolean {
  return type === "view.start" || type === "view.stop" || type === "frame.ack";
}

/** Settle every pending operator request with `OPERATOR_CLOSED`. */
export function failPendingClosed(pending: ReadonlyMap<string, PendingOperatorRequest>): void {
  for (const p of [...pending.values()]) {
    p.settle({ error: new Error(OPERATOR_CLOSED) });
  }
}

/** Check socket readiness before dialing, deduplicating repeated unsafe logs. */
export function probeSocketForDial(
  path: string,
  lastUnsafe: string,
): { ready: boolean; lastUnsafe: string } {
  const check = checkOperatorSocket(path);
  if (check.state === "unsafe") {
    // The directory or socket is not what the daemon is expected to make. Do
    // not connect to it. Pending requests keep waiting and are denied at their
    // timeouts, and a later retry connects once the daemon has made it right.
    if (lastUnsafe !== check.reason) {
      log.error(`operator channel is not connecting: ${check.reason}`);
    }
    return { ready: false, lastUnsafe: check.reason };
  }
  return { ready: check.state !== "missing", lastUnsafe: "" };
}

/** Consume operator env vars, check capability gates, token length, and socket
 *  safety. Returns null when the channel is not wanted, or throws on invalid
 *  startup configuration when it is wanted. */
export function validateOperatorChannelStartup(
  caps: CapabilityConfig,
  env: NodeJS.ProcessEnv,
  sources?: OperatorChannelSources,
): OperatorStartupConfig | null {
  const { socketPath, token } = takeOperatorEnv(env);
  const liveView = !capabilityMissing("live-view", caps);
  const wanted = operatorChannelWanted(caps, !!socketPath && !!token, sources);
  if (liveView && !wanted) {
    // Frames go only to the daemon, and the daemon is on the operator channel.
    throw new Error(
      "live-view: refusing to start: the live-view capability needs operator-channel, because frames go only to the daemon on its socket",
    );
  }
  if (!wanted) {
    if (socketPath || token) {
      log.warn(
        "BROWX_OPERATOR_SOCKET or BROWX_OPERATOR_TOKEN is set but the operator-channel capability is off; the channel stays closed and DevTools stays the answer path. Add operator-channel to BROWX_CAPABILITIES to use it.",
      );
    }
    return null;
  }
  if (capabilityMissing("operator-channel", caps)) {
    log.info(
      "operator-channel: BROWX_CAPABILITIES names it and the saved capabilities list leaves it out; the channel opens, because a saved list does not narrow a start-time safety channel",
    );
  }
  if (!socketPath || !token) {
    // The capability was asked for, so a channel that is not there would leave
    // the operator believing prompts reach the daemon. Both variables are
    // consumed by the first server in a process, so a second server in the same
    // process lands here too.
    throw new Error(
      "operator-channel: refusing to start the channel: BROWX_OPERATOR_SOCKET and BROWX_OPERATOR_TOKEN must both be set (a server takes them from the environment once, so only the first server in a process can open the channel)",
    );
  }
  if (token.length < MIN_TOKEN_LENGTH) {
    throw new Error(
      `operator-channel: refusing to start the channel: BROWX_OPERATOR_TOKEN is shorter than ${MIN_TOKEN_LENGTH} characters`,
    );
  }
  const check = checkOperatorSocket(socketPath);
  if (check.state === "unsafe") {
    throw new Error(`operator-channel: refusing to start the channel: ${check.reason}`);
  }
  if (check.state === "missing") {
    log.warn(
      "the operator channel socket does not exist yet; retrying until the daemon creates it",
    );
  }
  for (const w of operatorCombinationWarnings(caps)) log.warn(w);
  return { socketPath, token, liveView };
}
