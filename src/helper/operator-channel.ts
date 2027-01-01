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
import { bindOperatorStream, openOperatorTransport } from "./operator-dial.js";
import { withStartTimeCapability, type CapabilityConfig } from "../util/capabilities.js";
import { MAX_UNFLUSHED_BYTES } from "./operator-view.js";
import { ViewHub, type LiveViewRegistry, type ViewSink } from "./operator-view-hub.js";
import type { OperatorAsk, PromptClass } from "./operator-frames.js";
import {
  OPERATOR_CLOSED,
  OPERATOR_FULL,
  operatorTimedOut,
  type AnswerRules,
} from "./operator-protocol.js";
import {
  DESKTOP_PROMPT_V2_FEATURE,
  handleOperatorAnswer,
  hasPendingRoom,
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
import {
  BACKOFF_MAX_MS,
  BACKOFF_START_MS,
  HANDSHAKE_TIMEOUT_MS,
  buildHelloFrame,
  buildOperatorRequest,
  consumeOperatorChunk,
  encodeOperatorFrame,
  failPendingClosed,
  isViewControlType,
  joinOperatorAsk,
  parseOperatorFrameLine,
  probeSocketForDial,
  validateOperatorChannelStartup,
  verifyWelcomeAndBuildAuth,
  viewDisabledReply,
} from "./operator-channel-helpers.js";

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

const MAX_TIMEOUT_MS = 2_147_483_647;

type State = "down" | "hello" | "auth" | "ready" | "closed";

class OperatorLink implements OperatorChannel {
  readonly #path: string;
  readonly #token: string;
  #state: State = "down";
  #sock: Duplex | null = null;
  #rx = { buf: "" };
  #helloNonce = "";
  #retry: NodeJS.Timeout | null = null;
  #handshake: NodeJS.Timeout | null = null;
  #backoff = BACKOFF_START_MS;
  #lastUnsafe = "";
  #features = new Set<string>();
  #desktopListsHandler: OperatorDesktopListsHandler | null = null;
  readonly #pending = new Map<string, PendingOperatorRequest>();
  readonly #sentIds = new Set<string>();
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
        send: (frame) => {
          if (this.#state === "ready") this.#send(frame);
        },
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
    if (signal?.aborted) {
      return Promise.reject(new Error("bridge detached"));
    }
    if (detect?.aborted) {
      return Promise.reject(new Error("operator-channel: ended as detected"));
    }
    const built = buildOperatorRequest(req, Date.now());
    if (!built.ok) return Promise.reject(built.error);
    const { id, cls, key, frame, rules } = built;
    const same = key === null ? undefined : this.#pageAsks.get(key);
    if (same) return joinOperatorAsk(same, signal);
    if (!hasPendingRoom(this.#pending, cls, String(frame.session))) {
      return Promise.reject(new Error(OPERATOR_FULL));
    }
    let settled = false;
    const ref: { answer?: Promise<OperatorAnswer> } = {};
    const onSettle =
      key === null
        ? undefined
        : (): void => {
            settled = true;
            if (ref.answer && this.#pageAsks.get(key) === ref.answer) this.#pageAsks.delete(key);
          };
    const answer = this.#enqueue(id, cls, frame, rules, req, { signal, detect }, onSettle);
    ref.answer = answer;
    if (key !== null && !settled) {
      this.#pageAsks.set(key, answer);
    }
    return answer;
  }

  #enqueue(
    id: string,
    cls: PromptClass,
    frame: Record<string, unknown>,
    rules: AnswerRules,
    req: OperatorAsk,
    ends: { signal?: AbortSignal | undefined; detect?: AbortSignal | undefined },
    onSettle?: () => void,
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
        this.#sentIds.delete(id);
        onSettle?.();
        if ("answer" in r) resolve(r.answer);
        else reject(r.error);
      };
      const finish = (outcome: OperatorOutcome, by: string, error: Error): void => {
        if (this.#state === "ready" && this.#sentIds.has(id)) {
          this.#send({ type: "resolved", id, outcome, by });
        }
        settle({ error });
      };
      const onAbort = (): void => finish("aborted", "browxai", new Error("bridge detached"));
      const onDetect = (): void =>
        finish("detected", "browxai", new Error("operator-channel: ended as detected"));
      const timeoutMs =
        Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
          ? Math.min(Math.max(1, Math.trunc(req.timeoutMs)), MAX_TIMEOUT_MS)
          : 1;
      const timer = setTimeout(
        () => finish("timeout", "timeout", new Error(operatorTimedOut(timeoutMs))),
        timeoutMs,
      );
      const session = String(frame.session);
      this.#pending.set(id, { id, cls, session, frame, rules, timer, settle });
      if (signal?.aborted) return settle({ error: new Error("bridge detached") });
      if (detect?.aborted) {
        return settle({ error: new Error("operator-channel: ended as detected") });
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      detect?.addEventListener("abort", onDetect, { once: true });
      if (this.#state === "ready") {
        this.#sentIds.add(id);
        this.#send(frame);
      }
    });
  }

  close(): void {
    if (this.#state === "closed") return;
    this.#state = "closed";
    this.#features.clear();
    this.#sentIds.clear();
    this.#pageAsks.clear();
    this.#views?.stopAll("channel-closed");
    this.#clearTimers();
    this.#sock?.destroy();
    this.#sock = null;
    failPendingClosed(this.#pending);
  }

  // ---------- connection ----------

  #connect(): void {
    if (this.#state === "closed") return;
    const probe = probeSocketForDial(this.#path, this.#lastUnsafe);
    this.#lastUnsafe = probe.lastUnsafe;
    if (!probe.ready) return this.#scheduleRetry();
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
    this.#rx = { buf: "" };
    this.#helloNonce = randomBytes(16).toString("hex");
    this.#handshake = setTimeout(() => sock.destroy(), HANDSHAKE_TIMEOUT_MS);
    this.#handshake.unref();
    bindOperatorStream(sock, alreadyConnected, {
      onReadyToHello: () => this.#send(buildHelloFrame(this.#helloNonce)),
      onData: (chunk) => this.#onData(sock, chunk),
      onError: (e) => {
        if (this.#sock === sock) log.warn("operator channel connection error", { code: e.code });
      },
      onClose: () => {
        if (this.#sock !== sock) return;
        this.#sock = null;
        this.#clearHandshake();
        this.#views?.stopAll("channel-down");
        this.#sentIds.clear();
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
    const wire = encodeOperatorFrame(frame);
    if (wire !== null) sock.write(wire);
  }

  // ---------- inbound ----------

  #onData(sock: Duplex, chunk: string): void {
    if (this.#sock !== sock) return;
    const status = consumeOperatorChunk(this.#rx, chunk, (line) => {
      this.#onLine(sock, line);
      return this.#sock === sock;
    });
    if (status === "overflow") sock.destroy();
  }

  #onLine(sock: Duplex, line: string): void {
    const f = parseOperatorFrameLine(line);
    if (!f) return;
    if (this.#state === "hello") return this.#onWelcome(sock, f);
    if (this.#state === "auth") return this.#onReady(sock, f);
    if (this.#state !== "ready") return;
    if (f.type === "answer") return this.#onAnswer(f);
    if (f.type === "desktop-lists") return this.#onDesktopLists(f);
    if (isViewControlType(f.type)) this.#onView(f);
  }

  #onView(f: Record<string, unknown>): void {
    if (this.#views) return this.#views.handle(f);
    // Capability off: say so, so the daemon is not left waiting. Nothing starts.
    const reply = viewDisabledReply(f);
    if (reply) this.#send(reply);
  }

  #onWelcome(sock: Duplex, f: Record<string, unknown>): void {
    const checked = verifyWelcomeAndBuildAuth(this.#token, this.#helloNonce, f);
    if (checked.kind === "malformed") return void sock.destroy();
    if (checked.kind === "auth-failed") {
      // A listener that does not know the token holds the socket. Do not retry:
      // pending requests are denied now.
      log.error("operator channel closed: the daemon failed authentication");
      return this.close();
    }
    this.#state = "auth";
    this.#send(checked.authFrame);
  }

  #onReady(sock: Duplex, f: Record<string, unknown>): void {
    if (f.type !== "ready") return void sock.destroy();
    this.#clearHandshake();
    this.#features = parseReadyFeatures(f);
    this.#state = "ready";
    this.#backoff = BACKOFF_START_MS;
    log.info("operator channel connected");
    reconcilePendingOnReady(this.#pending, this.#features, (frame) => {
      if (frame.type === "request" && typeof frame.id === "string") this.#sentIds.add(frame.id);
      this.#send(frame);
    });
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
  const startup = validateOperatorChannelStartup(caps, env, sources);
  if (!startup) return null;
  const link = new OperatorLink(startup.socketPath, startup.token, startup.liveView);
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
