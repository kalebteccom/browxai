// The operator channel: a single connection from browxai to a Unix socket the
// host daemon listens on. Every confirm-hook request, permission and
// notification `ask-human` prompt and `await_human` is sent there, and the
// daemon's answer is the only one accepted while the channel is on.
//
// Who can reach what:
//   - The socket path and the token come from the operator's environment, are
//     read once at start and removed from `process.env`. Both live in `#private`
//     fields. No log line, error, or tool result carries either.
//   - The agent (MCP tools) and page scripts have no handle on this object. A
//     tool can reach a request only through `BrowxBridge.awaitSignal`, which
//     asks and waits; nothing here lets a caller answer.
//   - The daemon proves it knows the token (HMAC over two nonces, compared in
//     constant time) before browxai sends a request, and browxai proves the
//     same back. The token never crosses the socket.
//
// With the `live-view` capability on, the same connection also carries the live
// view: the daemon starts and stops a screencast per session (`view.start`,
// `view.stop`) and acks each frame, and the frames go back on this socket and
// nowhere else. The agent has no way to start, stop or read it. See
// `operator-view-hub.ts`.
//
// Failure is closed. A request with no answer is denied at its own timeout,
// whether the daemon is slow, gone, or never connected. Nothing here approves
// on its own, and a dropped connection never falls back to DevTools.

import { randomBytes } from "node:crypto";
import type { Duplex } from "node:stream";
import { log } from "../util/logging.js";
import { PACKAGE_VERSION } from "../util/version.js";
import { bindOperatorStream, openOperatorTransport } from "./operator-dial.js";
import {
  capabilityMissing,
  withStartTimeCapability,
  type CapabilityConfig,
} from "../util/capabilities.js";
import { MAX_UNFLUSHED_BYTES } from "./operator-view.js";
import { ViewHub, type LiveViewRegistry, type ViewSink } from "./operator-view-hub.js";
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
  OPERATOR_PROTOCOL_VERSION,
  checkOperatorSocket,
  handshakeProof,
  proofMatches,
  takeOperatorEnv,
  OPERATOR_CLOSED,
  OPERATOR_FULL,
  operatorTimedOut,
  type AnswerRules,
} from "./operator-protocol.js";
import {
  DESKTOP_PROMPT_V2_FEATURE,
  handleOperatorAnswer,
  hasPendingRoom,
  operatorChannelWanted,
  operatorCombinationWarnings,
  parseReadyFeatures,
  reconcilePendingOnReady,
  type OperatorAnswer,
  type OperatorChannelSources,
  type OperatorOutcome,
  type PendingOperatorRequest,
} from "./operator-channel-remember.js";
import {
  desktopOpenNoticeFrame,
  handleInboundDesktopLists,
  type OperatorDesktopListsHandler,
  type OperatorDesktopOpenNotice,
} from "./operator-desktop-frames.js";

export type {
  OperatorDecision,
  OperatorGrant,
  OperatorRemember,
  HumanKind,
} from "./operator-protocol.js";
export { OPERATOR_DOWNGRADED, operatorAskFailure, operatorTimedOut } from "./operator-protocol.js";
export {
  operatorChannelWanted,
  operatorCombinationWarnings,
  type OperatorAnswer,
  type OperatorChannelSources,
} from "./operator-channel-remember.js";
export type {
  DesktopListsApplyResult,
  DesktopOpenNoticeVia,
  OperatorDesktopListsFrame,
  OperatorDesktopListsHandler,
  OperatorDesktopOpenNotice,
} from "./operator-desktop-frames.js";
export type { OperatorPrompt, OperatorAsk } from "./operator-frames.js";
export type { LiveViewRegistry, ViewSource } from "./operator-view-hub.js";

/** The seam the bridge routes through. `ask` rejects on timeout (message ends
 *  `timed out after <n>ms`), on cancel and when the channel is closed. `detect`
 *  ends the request the same way a cancel does, but the daemon gets `resolved`
 *  with outcome `detected`: sign-in detection ended an acknowledge wait. */
export interface OperatorChannel {
  ask(req: OperatorAsk, signal?: AbortSignal, detect?: AbortSignal): Promise<OperatorAnswer>;
  /** True while the daemon is connected and past the handshake. A caller uses
   *  it only to say why a request ended; it changes no answer. */
  connected?(): boolean;
  /** True only when the connected app channel advertised RFC 0025 P5
   *  owner-authenticated desktop prompts (`desktop-prompt-v2`). Default-prompt
   *  verdicts (R8/R9 without an allowlist entry) stay closed when false. */
  desktopPromptV2?(): boolean;
  /** Subscribe to verified inbound `desktop-lists` frames from the app
   *  (RFC 0025 section 3.5). Replaces any prior handler; returns unsubscribe. */
  onDesktopLists?(handler: OperatorDesktopListsHandler): () => void;
  /** Send a `desktop-open-notice` frame on saved-allow opens (rows R4 and R5,
   *  RFC 0025 section 3.5). Best-effort when connected. */
  sendDesktopOpenNotice?(notice: OperatorDesktopOpenNotice): void;
  /** Where sessions register their frame source. Present only with `live-view`
   *  on. The server's session registry wires it; no tool reaches it. */
  readonly liveView?: LiveViewRegistry;
  close(): void;
}

type State = "down" | "hello" | "auth" | "ready" | "closed";

const HANDSHAKE_TIMEOUT_MS = 5_000;
const BACKOFF_START_MS = 250;
const BACKOFF_MAX_MS = 5_000;

class OperatorLink implements OperatorChannel {
  readonly #path: string;
  readonly #token: string;
  #state: State = "down";
  #sock: Duplex | null = null;
  #buf = "";
  #helloNonce = "";
  #daemonNonce = "";
  #retry: NodeJS.Timeout | null = null;
  #handshake: NodeJS.Timeout | null = null;
  #backoff = BACKOFF_START_MS;
  #lastUnsafe = "";
  #features = new Set<string>();
  #desktopListsHandler: OperatorDesktopListsHandler | null = null;
  readonly #pending = new Map<string, PendingOperatorRequest>();
  readonly #pageAsks = new Map<string, Promise<OperatorAnswer>>();
  readonly #views: ViewHub | null;
  readonly liveView?: LiveViewRegistry;

  constructor(path: string, token: string, liveView = false) {
    this.#path = path;
    this.#token = token;
    if (liveView) {
      const sink: ViewSink = {
        canWrite: () =>
          this.#state === "ready" &&
          this.#sock !== null &&
          this.#sock.writableLength <= MAX_UNFLUSHED_BYTES,
        send: (frame) => this.#send(frame),
      };
      this.#views = new ViewHub(sink);
      this.liveView = this.#views;
    } else {
      this.#views = null;
    }
  }

  start(): void {
    this.#connect();
  }

  connected(): boolean {
    return this.#state === "ready";
  }

  desktopPromptV2(): boolean {
    return this.#state === "ready" && this.#features.has(DESKTOP_PROMPT_V2_FEATURE);
  }

  onDesktopLists(handler: OperatorDesktopListsHandler): () => void {
    this.#desktopListsHandler = handler;
    return () => {
      if (this.#desktopListsHandler === handler) this.#desktopListsHandler = null;
    };
  }

  sendDesktopOpenNotice(notice: OperatorDesktopOpenNotice): void {
    if (this.#state !== "ready") return;
    const frame = desktopOpenNoticeFrame(notice);
    if (!frame) return;
    this.#send(frame);
  }

  ask(req: OperatorAsk, signal?: AbortSignal, detect?: AbortSignal): Promise<OperatorAnswer> {
    if (this.#state === "closed") {
      return Promise.reject(new Error(OPERATOR_CLOSED));
    }
    const id = `req_${randomBytes(16).toString("hex")}`;
    const { frame, rules } = requestFrame(id, req, Date.now());
    if (Buffer.byteLength(JSON.stringify(frame)) > MAX_FRAME_BYTES) {
      return Promise.reject(new Error("operator-channel: the request is too large to send"));
    }
    const cls = classOf(req.prompt);
    const key = dedupeKey(cls, frame);
    const same = key === null ? undefined : this.#pageAsks.get(key);
    if (same) return this.#join(same, signal);
    if (!hasPendingRoom(this.#pending, cls, String(frame.session))) {
      return Promise.reject(new Error(OPERATOR_FULL));
    }
    const answer = this.#enqueue(id, cls, frame, rules, req, { signal, detect });
    if (key !== null) {
      this.#pageAsks.set(key, answer);
      const drop = (): void => void this.#pageAsks.delete(key);
      answer.then(drop, drop);
    }
    return answer;
  }

  /** A repeat of a page prompt already out waits on the same answer. */
  #join(first: Promise<OperatorAnswer>, signal?: AbortSignal): Promise<OperatorAnswer> {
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

  #enqueue(
    id: string,
    cls: PromptClass,
    frame: Record<string, unknown>,
    rules: AnswerRules,
    req: OperatorAsk,
    ends: { signal?: AbortSignal | undefined; detect?: AbortSignal | undefined },
  ): Promise<OperatorAnswer> {
    const { signal, detect } = ends;
    return new Promise<OperatorAnswer>((resolve, reject) => {
      let done = false;
      const settle = (r: { answer: OperatorAnswer } | { error: Error }): void => {
        if (done) return;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        detect?.removeEventListener("abort", onDetect);
        clearTimeout(timer);
        this.#pending.delete(id);
        if ("answer" in r) resolve(r.answer);
        else reject(r.error);
      };
      const finish = (outcome: OperatorOutcome, by: string, error: Error): void => {
        this.#send({ type: "resolved", id, outcome, by });
        settle({ error });
      };
      const onAbort = (): void => finish("aborted", "browxai", new Error("bridge detached"));
      const onDetect = (): void =>
        finish("detected", "browxai", new Error("operator-channel: ended as detected"));
      const timer = setTimeout(
        () => finish("timeout", "timeout", new Error(operatorTimedOut(req.timeoutMs))),
        req.timeoutMs,
      );
      const session = String(frame.session);
      this.#pending.set(id, { id, cls, session, frame, rules, timer, settle });
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      detect?.addEventListener("abort", onDetect, { once: true });
      if (this.#state === "ready") this.#send(frame);
    });
  }

  close(): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#features.clear();
    this.#views?.stopAll("channel-closed");
    this.#clearTimers();
    this.#sock?.destroy();
    this.#sock = null;
    for (const p of [...this.#pending.values()]) {
      p.settle({ error: new Error(OPERATOR_CLOSED) });
    }
  }

  // ---------- connection ----------

  #connect(): void {
    if (this.#state === "closed") return;
    const check = checkOperatorSocket(this.#path);
    if (check.state === "unsafe") {
      // The directory or socket is not what the daemon is expected to make. Do
      // not connect to it. Pending requests keep waiting and are denied at their
      // timeouts, and a later retry connects once the daemon has made it right.
      if (this.#lastUnsafe !== check.reason) {
        log.error(`operator channel is not connecting: ${check.reason}`);
        this.#lastUnsafe = check.reason;
      }
      return this.#scheduleRetry();
    }
    this.#lastUnsafe = "";
    if (check.state === "missing") return this.#scheduleRetry();
    openOperatorTransport(this.#path, undefined, {
      isClosed: () => this.#state === "closed",
      onConnected: (stream, alreadyConnected) => this.#attachStream(stream, alreadyConnected),
      onDialFailed: () => {
        log.warn("operator channel Windows pipe verification failed");
        this.#scheduleRetry();
      },
    });
  }

  #attachStream(sock: Duplex, alreadyConnected: boolean): void {
    this.#sock = sock;
    this.#state = "hello";
    this.#buf = "";
    this.#helloNonce = randomBytes(16).toString("hex");
    this.#handshake = setTimeout(() => sock.destroy(), HANDSHAKE_TIMEOUT_MS);
    bindOperatorStream(sock, alreadyConnected, {
      onReadyToHello: () =>
        this.#send({
          type: "hello",
          nonce: this.#helloNonce,
          browxai: PACKAGE_VERSION,
          pid: process.pid,
        }),
      onData: (chunk) => this.#onData(sock, chunk),
      onError: (e) => {
        if (this.#sock === sock) log.warn("operator channel connection error", { code: e.code });
      },
      onClose: () => {
        if (this.#sock !== sock) return;
        this.#sock = null;
        this.#clearHandshake();
        this.#views?.stopAll("channel-down");
        if (this.#state === "closed") return;
        this.#features.clear();
        this.#state = "down";
        this.#scheduleRetry();
      },
    });
  }

  #scheduleRetry(): void {
    if (this.#state === "closed" || this.#retry) return;
    const wait = this.#backoff;
    this.#backoff = Math.min(this.#backoff * 2, BACKOFF_MAX_MS);
    this.#retry = setTimeout(() => {
      this.#retry = null;
      this.#connect();
    }, wait);
    this.#retry.unref();
  }

  #clearHandshake(): void {
    if (this.#handshake) clearTimeout(this.#handshake);
    this.#handshake = null;
  }

  #clearTimers(): void {
    this.#clearHandshake();
    if (this.#retry) clearTimeout(this.#retry);
    this.#retry = null;
  }

  #send(frame: Record<string, unknown>): void {
    const sock = this.#sock;
    if (!sock || sock.destroyed) return;
    const line = JSON.stringify({ v: OPERATOR_PROTOCOL_VERSION, ...frame });
    // The receiver drops a connection on an oversized line, so one that big
    // never goes out: it would loop through redial and resend.
    if (Buffer.byteLength(line) > MAX_FRAME_BYTES) return;
    sock.write(line + "\n");
  }

  // ---------- inbound ----------

  #onData(sock: Duplex, chunk: string): void {
    if (this.#sock !== sock) return;
    this.#buf += chunk;
    let nl = this.#buf.indexOf("\n");
    while (nl >= 0 && this.#sock === sock) {
      const line = this.#buf.slice(0, nl);
      this.#buf = this.#buf.slice(nl + 1);
      if (line.length > MAX_FRAME_BYTES) return void sock.destroy();
      this.#onLine(sock, line);
      nl = this.#buf.indexOf("\n");
    }
    if (this.#buf.length > MAX_FRAME_BYTES) sock.destroy();
  }

  #onLine(sock: Duplex, line: string): void {
    let frame: unknown;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof frame !== "object" || frame === null || Array.isArray(frame)) return;
    const f = frame as Record<string, unknown>;
    if (f.v !== OPERATOR_PROTOCOL_VERSION) return;
    if (this.#state === "hello") return this.#onWelcome(sock, f);
    if (this.#state === "auth") return this.#onReady(sock, f);
    if (this.#state !== "ready") return;
    if (f.type === "answer") return this.#onAnswer(f);
    if (f.type === "desktop-lists") return this.#onDesktopLists(f);
    if (f.type === "view.start" || f.type === "view.stop" || f.type === "frame.ack") {
      this.#onView(f);
    }
  }

  #onView(f: Record<string, unknown>): void {
    if (this.#views) return this.#views.handle(f);
    // Capability off: say so, so the daemon is not left waiting. Nothing starts.
    if (f.type === "view.start") {
      const session = typeof f.session === "string" ? { session: f.session.slice(0, 128) } : {};
      this.#send({ type: "error", code: "view-disabled", ...session });
    }
  }

  #onWelcome(sock: Duplex, f: Record<string, unknown>): void {
    if (f.type !== "welcome" || typeof f.nonce !== "string" || f.nonce.length > 128) {
      return void sock.destroy();
    }
    const expected = handshakeProof(this.#token, "daemon", this.#helloNonce, f.nonce);
    if (!proofMatches(expected, f.proof)) {
      // A listener that does not know the token holds the socket. Do not retry:
      // pending requests are denied now.
      log.error("operator channel closed: the daemon failed authentication");
      return this.close();
    }
    this.#daemonNonce = f.nonce;
    this.#state = "auth";
    this.#send({
      type: "auth",
      proof: handshakeProof(this.#token, "browxai", this.#helloNonce, this.#daemonNonce),
    });
  }

  #onReady(sock: Duplex, f: Record<string, unknown>): void {
    if (f.type !== "ready") return void sock.destroy();
    this.#clearHandshake();
    this.#features = parseReadyFeatures(f);
    this.#state = "ready";
    this.#backoff = BACKOFF_START_MS;
    log.info("operator channel connected");
    reconcilePendingOnReady(this.#pending, this.#features, (frame) => this.#send(frame));
  }

  #onAnswer(f: Record<string, unknown>): void {
    handleOperatorAnswer(f, this.#pending, (frame) => this.#send(frame));
  }

  #onDesktopLists(f: Record<string, unknown>): void {
    handleInboundDesktopLists(
      f,
      this.#desktopListsHandler,
      (frame) => this.#send(frame),
      (msg, meta) => log.warn(msg, meta),
    );
  }
}

/** Open the channel for this server, or return null when it is not wanted
 *  (`operatorChannelWanted` decides, from the start-time ceiling in `sources`).
 *
 *  Reads and removes `BROWX_OPERATOR_SOCKET` and `BROWX_OPERATOR_TOKEN` from
 *  `env` in every case. With the capability off nothing is opened and DevTools
 *  stays the answer path; the variables being set anyway is logged by name,
 *  never by value. With the capability on, a missing variable, a token that is
 *  too short, or a socket directory or file with wrong ownership or mode throws:
 *  the operator asked for the channel and gets a failed start instead of a
 *  channel that is not what they think it is. */
export function openOperatorChannel(
  caps: CapabilityConfig,
  env: NodeJS.ProcessEnv = process.env,
  sources?: OperatorChannelSources,
): OperatorChannel | null {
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
  const link = new OperatorLink(socketPath, token, liveView);
  link.start();
  return link;
}

/** The server's channel and its live capability set. `savedCaps` is the set a
 *  saved list narrowed, `ceiling` the start-time list. When the channel opens,
 *  the live set names `operator-channel` even if the saved list left it out. */
export function openServerOperatorChannel(
  savedCaps: CapabilityConfig,
  ceiling: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): { operator: OperatorChannel | null; caps: CapabilityConfig } {
  const operator = openOperatorChannel(savedCaps, env, { ceiling });
  const caps = operator ? withStartTimeCapability(savedCaps, "operator-channel") : savedCaps;
  return { operator, caps };
}
