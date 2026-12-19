// A tree of CDP sessions for the egress guard, in the non-flat mode: a child
// target's commands go through its parent's `Target.sendMessageToTarget` and
// its events come back as `Target.receivedMessageFromTarget`. Playwright's
// `CDPSession` sends only on its own session and drops messages addressed to a
// flattened child it did not create, so the non-flat mode is the one that lets
// the guard hold a session on an out-of-process iframe or a worker of its own.

import type { CDPSession } from "playwright-core";

export type CdpListener = (method: string, params: Record<string, unknown>) => void;

export interface CdpNode {
  /** Send a command; rejects with the protocol error message. */
  send(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  on(listener: CdpListener): void;
}

/** The events a root session forwards. */
const ROOT_EVENTS = [
  "Target.attachedToTarget",
  "Target.detachedFromTarget",
  "Target.receivedMessageFromTarget",
  "Target.targetCreated",
  "Fetch.requestPaused",
  "Network.responseReceived",
  "Network.webSocketCreated",
] as const;

interface LooseSession {
  send(method: string, params?: unknown): Promise<unknown>;
  on(event: string, fn: (params: unknown) => void): void;
}

/** A node on a Playwright CDP session (a page's or the browser's). */
export function rootNode(session: CDPSession): CdpNode {
  const s = session as unknown as LooseSession;
  const listeners: CdpListener[] = [];
  for (const event of ROOT_EVENTS) {
    s.on(event, (p) => {
      for (const l of listeners) l(event, (p ?? {}) as Record<string, unknown>);
    });
  }
  return {
    send: async (method, params = {}) => (await s.send(method, params)) as Record<string, unknown>,
    on: (l) => void listeners.push(l),
  };
}

let nextId = 1;

/** A node for the child session `sessionId` that `parent` attached. */
export function childNode(parent: CdpNode, sessionId: string): CdpNode {
  const pending = new Map<
    number,
    { ok: (r: Record<string, unknown>) => void; fail: (e: Error) => void }
  >();
  const listeners: CdpListener[] = [];
  let closed = false;
  parent.on((method, p) => {
    if (p.sessionId !== sessionId) return;
    if (method === "Target.detachedFromTarget") {
      closed = true;
      for (const w of pending.values()) w.fail(new Error("target detached"));
      pending.clear();
      return;
    }
    if (method !== "Target.receivedMessageFromTarget") return;
    let msg: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: Record<string, unknown>;
      error?: { message?: string };
    };
    try {
      msg = JSON.parse(String(p.message)) as typeof msg;
    } catch {
      return;
    }
    if (msg.id !== undefined) {
      const w = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) w?.fail(new Error(msg.error.message ?? "protocol error"));
      else w?.ok(msg.result ?? {});
    } else if (msg.method) {
      for (const l of listeners) l(msg.method, msg.params ?? {});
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
    on: (l) => void listeners.push(l),
  };
}
