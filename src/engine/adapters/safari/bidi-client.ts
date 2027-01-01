// SafariBidiClient — the WebDriver-BiDi WebSocket client beneath the
// SafaridriverHybridAdapter. This is the ADDITIVE half of the
// hybrid: live probing found
// Safari 26.5 opens a real BiDi socket ONLY behind the vendor cap
// `safari:experimentalWebSocketUrl:true`, and that socket serves a PARTIAL but
// real surface — `script` (evaluate/callFunction/getRealms/addPreloadScript),
// `browsingContext` navigation/lifecycle/setViewport/create/activate, and the
// events that fired (`browsingContext.navigation*`/`load`, `log.entryAdded`).
// It does NOT serve input/network/emulation/screenshot/locateNodes/storage — the
// adapter routes those through WebDriver Classic (SafariWebDriverClient) or gates
// them. Because the experimental cap can disappear in any Safari point release,
// this client is STRICTLY OPTIONAL: the adapter runs Classic-only when there is
// no ws:// URL, so nothing here is on the critical path.
//
// Node's global `WebSocket` (v22+) is the transport — no `ws` dependency, exactly
// as the probe used. The factory is injected (`WebSocketFactory`) so the
// request/response correlation + event dispatch unit-test without a real socket.

import { log } from "../../../util/logging.js";

/** The minimal WebSocket surface this client uses — satisfied by Node 22's global
 *  `WebSocket` and by the test double. */
export interface WebSocketLike {
  send(data: string): void;
  close(): void;
  addEventListener(
    type: "open" | "message" | "error" | "close",
    listener: (ev: { data?: string }) => void,
  ): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

/** A BiDi event payload (`{type:"event", method, params}`) dispatched to `on()`
 *  handlers — e.g. `log.entryAdded`, `browsingContext.load`. */
export type BidiEventHandler = (params: Record<string, unknown>) => void;

/** A BiDi command error (`{type:"error", error, message}`) surfaced as a
 *  structured throw — never a silent failure. */
export class BidiError extends Error {
  readonly bidiError: string;
  constructor(bidiError: string, message: string) {
    super(`safari-bidi: ${bidiError}: ${message}`);
    this.name = "BidiError";
    this.bidiError = bidiError;
  }
}

interface BidiMessage {
  type?: "success" | "error" | "event";
  id?: number;
  method?: string;
  result?: unknown;
  error?: string;
  message?: string;
  params?: Record<string, unknown>;
}

export class SafariBidiClient {
  private readonly url: string;
  private readonly wsFactory: WebSocketFactory;
  private readonly commandTimeoutMs: number;
  private ws: WebSocketLike | undefined;
  private connecting = false;
  private abortConnect: ((err: Error) => void) | undefined;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    {
      resolve: (v: unknown) => void;
      reject: (e: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly handlers = new Map<string, Set<BidiEventHandler>>();

  constructor(opts: { url: string; wsFactory?: WebSocketFactory; commandTimeoutMs?: number }) {
    this.url = opts.url;
    // Node 22's global WebSocket is structurally a WebSocketLike.
    this.wsFactory = opts.wsFactory ?? ((u) => new WebSocket(u));
    this.commandTimeoutMs = opts.commandTimeoutMs ?? 10_000;
  }

  /** Open the socket. Resolves on `open`, rejects on a connect-time `error`,
   *  pre-open `close`, timeout, or duplicate/concurrent `connect()`. */
  connect(): Promise<void> {
    if (this.connecting) {
      return Promise.reject(new Error("safari-bidi: connect already in progress"));
    }
    if (this.ws) {
      return Promise.reject(new Error("safari-bidi: already connected"));
    }
    this.connecting = true;
    return new Promise((resolve, reject) => {
      let opened = false;
      let settled = false;
      let ws: WebSocketLike | undefined;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;

      const clearConnectState = (): void => {
        if (connectTimer !== undefined) {
          clearTimeout(connectTimer);
          connectTimer = undefined;
        }
        this.connecting = false;
        if (this.abortConnect === onAbort) this.abortConnect = undefined;
      };

      const failConnect = (err: Error, closeSocket: boolean): void => {
        if (settled) return;
        settled = true;
        clearConnectState();
        if (ws && this.ws === ws) this.ws = undefined;
        if (closeSocket) safeCloseSocket(ws);
        reject(err);
      };

      const onAbort = (err: Error): void => {
        // close() already captured and closes the socket itself.
        failConnect(err, false);
      };
      this.abortConnect = onAbort;

      connectTimer = setTimeout(() => {
        failConnect(
          new Error(`safari-bidi: connect timed out after ${this.commandTimeoutMs}ms`),
          true,
        );
      }, this.commandTimeoutMs);

      try {
        ws = this.wsFactory(this.url);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        failConnect(new Error(`safari-bidi: socket create failed: ${detail}`), false);
        return;
      }
      this.ws = ws;
      const socket = ws;

      socket.addEventListener("open", () => {
        if (settled) {
          safeCloseSocket(socket);
          return;
        }
        settled = true;
        opened = true;
        clearConnectState();
        // Register the post-open close handler so unexpected disconnects clear
        // state and fail all in-flight commands immediately.
        socket.addEventListener("close", () => {
          if (this.ws !== socket) return;
          this.ws = undefined;
          this.rejectAllPending(new Error("safari-bidi: socket closed"));
        });
        resolve();
      });
      socket.addEventListener("error", (ev) => {
        if (!opened) {
          failConnect(new Error(`safari-bidi: socket error: ${describe(ev)}`), true);
        }
      });
      socket.addEventListener("close", () => {
        if (!opened) {
          failConnect(new Error("safari-bidi: socket closed before opening"), false);
        }
      });
      socket.addEventListener("message", (ev) => {
        if (this.ws !== socket) return;
        this.onMessage(ev.data);
      });
    });
  }

  /** Send a BiDi command and await its correlated reply. Rejects with a
   *  `BidiError` on an error reply (e.g. `unknown command` for a module Safari
   *  does not implement) and on timeout. */
  send(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const ws = this.ws;
    if (!ws || this.connecting) return Promise.reject(new Error("safari-bidi: not connected"));
    const id = this.nextId++;
    let payload: string;
    try {
      payload = JSON.stringify({ id, method, params });
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(`safari-bidi: command timed out after ${this.commandTimeoutMs}ms: ${method}`),
        );
      }, this.commandTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Subscribe to BiDi events (`session.subscribe`). The corresponding `on()`
   *  handlers then fire as events arrive. */
  async subscribe(events: string[]): Promise<void> {
    await this.send("session.subscribe", { events });
  }

  /** Register a handler for a BiDi event method (e.g. `log.entryAdded`). */
  on(method: string, handler: BidiEventHandler): void {
    let set = this.handlers.get(method);
    if (!set) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
  }

  /** Remove a previously registered BiDi event handler. Safe to call repeatedly. */
  off(method: string, handler: BidiEventHandler): void {
    const set = this.handlers.get(method);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this.handlers.delete(method);
  }

  close(): void {
    this.handlers.clear();
    const ws = this.ws;
    this.ws = undefined;
    if (this.abortConnect) {
      const abort = this.abortConnect;
      this.abortConnect = undefined;
      abort(new Error("safari-bidi: client closed"));
    }
    this.rejectAllPending(new Error("safari-bidi: client closed"));
    safeCloseSocket(ws);
  }

  private rejectAllPending(err: Error): void {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const { reject, timer } of entries) {
      clearTimeout(timer);
      reject(err);
    }
  }

  private onMessage(data: string | undefined): void {
    if (data === undefined) return;
    let msg: BidiMessage;
    try {
      msg = JSON.parse(data) as BidiMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "event" && msg.method) {
      const set = this.handlers.get(msg.method);
      if (set) {
        const params = msg.params ?? {};
        for (const h of [...set]) {
          try {
            h(params);
          } catch (err) {
            log.warn("safari-bidi: event handler threw", {
              method: msg.method,
              reason: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
      return;
    }
    if (typeof msg.id === "number") {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      clearTimeout(entry.timer);
      if (msg.type === "error") {
        entry.reject(new BidiError(msg.error ?? "unknown error", msg.message ?? ""));
      } else {
        entry.resolve(msg.result);
      }
    }
  }
}

function safeCloseSocket(ws: WebSocketLike | undefined): void {
  try {
    ws?.close();
  } catch {
    /* best-effort close */
  }
}

/** Best-effort description of a socket error event for the connect rejection. */
function describe(ev: unknown): string {
  if (ev && typeof ev === "object") {
    if ("message" in ev && typeof ev.message === "string" && ev.message.length > 0) {
      return ev.message;
    }
    if ("error" in ev) {
      const err = ev.error;
      if (err instanceof Error && err.message.length > 0) return err.message;
      if (typeof err === "string" && err.length > 0) return err;
      if (typeof err === "number" || typeof err === "boolean") return String(err);
    }
  }
  return "unknown socket error";
}
