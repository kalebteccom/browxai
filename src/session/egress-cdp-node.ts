// A tree of CDP sessions for the egress guard, in the non-flat mode: a child
// target's commands go through its parent's `Target.sendMessageToTarget` and
// its events come back as `Target.receivedMessageFromTarget`. Playwright's
// `CDPSession` sends only on its own session and drops messages addressed to a
// flattened child it did not create, and Chromium refuses non-flat
// auto-attach at the browser level, so the guard attaches from the browser
// session target by target and auto-attaches below each page in this mode.
//
// Chromium marks `Target.sendMessageToTarget` and the non-flat mode as
// deprecated. If a future Chromium removes them, every command on a child
// node fails: the guard then cannot arm the session's first page and the
// session refuses to open (see `installEgressGuard`).

import type { CDPSession } from "playwright-core";

export type CdpListener = (method: string, params: Record<string, unknown>) => void;

export interface CdpNode {
  /** Send a command; rejects with the protocol error message. */
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /** Listen to the node's events; returns the unsubscribe. */
  on(listener: CdpListener): () => void;
}

/** The events a root session forwards. */
const ROOT_EVENTS = [
  "Target.attachedToTarget",
  "Target.detachedFromTarget",
  "Target.receivedMessageFromTarget",
  "Target.targetCreated",
  "Target.targetDestroyed",
  "Fetch.requestPaused",
  "Network.responseReceived",
  "Network.webSocketCreated",
] as const;

interface LooseSession {
  send(method: string, params?: unknown): Promise<unknown>;
  on(event: string, fn: (params: unknown) => void): void;
}

function listenerSet(): { add(l: CdpListener): () => void; emit: CdpListener; clear(): void } {
  const listeners = new Set<CdpListener>();
  return {
    add: (l) => {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    emit: (m, p) => {
      for (const l of [...listeners]) l(m, p);
    },
    clear: () => listeners.clear(),
  };
}

/** A node on a Playwright CDP session (a page's or the browser's). Its
 *  listeners go when the session is detached. */
export function rootNode(session: CDPSession): CdpNode {
  const s = session as unknown as LooseSession;
  const listeners = listenerSet();
  for (const event of ROOT_EVENTS) {
    s.on(event, (p) => listeners.emit(event, (p ?? {}) as Record<string, unknown>));
  }
  session.once("close", () => listeners.clear());
  return {
    send: async (method, params = {}) => (await s.send(method, params)) as Record<string, unknown>,
    on: (l) => listeners.add(l),
  };
}

let nextId = 1;

interface Wire {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

/** A node for the child session `sessionId` that `parent` attached. When the
 *  target detaches, pending commands fail and every listener goes. */
export function childNode(parent: CdpNode, sessionId: string): CdpNode {
  const pending = new Map<
    number,
    { ok: (r: Record<string, unknown>) => void; fail: (e: Error) => void }
  >();
  const listeners = listenerSet();
  let closed = false;
  const off = parent.on((method, p) => {
    if (p.sessionId !== sessionId) return;
    if (method === "Target.detachedFromTarget") {
      closed = true;
      for (const w of pending.values()) w.fail(new Error("target detached"));
      pending.clear();
      listeners.clear();
      off();
      return;
    }
    if (method !== "Target.receivedMessageFromTarget") return;
    let msg: Wire;
    try {
      msg = JSON.parse(String(p.message)) as Wire;
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const w = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) w?.fail(new Error(msg.error.message ?? "protocol error"));
      else w?.ok(msg.result ?? {});
    } else if (msg.method) {
      listeners.emit(msg.method, msg.params ?? {});
    }
  });
  return {
    send: (method, params = {}) =>
      new Promise((ok, fail) => {
        if (closed) return fail(new Error("target detached"));
        const id = nextId++;
        pending.set(id, { ok, fail });
        const message = JSON.stringify({ id, method, params });
        parent.send("Target.sendMessageToTarget", { sessionId, message }).catch((err: Error) => {
          pending.delete(id);
          fail(err);
        });
      }),
    on: (l) => listeners.add(l),
  };
}
