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
import { withDeadline } from "../util/deadline.js";

/** Default per-command timeout while the egress guard arms a target (ms). */
export const EGRESS_ARM_COMMAND_MS = 10_000;

/** Default cap on targets arming concurrently over CDP. */
export const EGRESS_MAX_CONCURRENT_ARMS = 8;

/** Default cap on total active + queued target arms before failing closed. */
export const EGRESS_MAX_PENDING_ARMS = 64;

/** Default cap on in-flight CDP commands per CdpNode. */
export const EGRESS_MAX_PENDING_CDP_COMMANDS = 128;

/** Default cap on CDP commands issued within a single target arm sequence. */
export const EGRESS_MAX_COMMANDS_PER_ARM = 16;

export interface EgressArmLimits {
  readonly commandTimeoutMs?: number;
  readonly maxConcurrentArms?: number;
  readonly maxPendingArms?: number;
  readonly maxPendingCommands?: number;
  readonly maxCommandsPerArm?: number;
}

export interface CdpNodeOptions {
  readonly maxPending?: number;
}

export interface CdpSendOptions {
  readonly signal?: AbortSignal;
  /** Not held to the in-flight limit: the continue or fail of a paused request.
   *  Refusing one would leave that request paused for good. */
  readonly uncapped?: boolean;
}

export type CdpListener = (method: string, params: Record<string, unknown>) => void;

export interface CdpNode {
  /** Send a command; rejects with the protocol error message. */
  send(
    method: string,
    params?: Record<string, unknown>,
    opts?: CdpSendOptions,
  ): Promise<Record<string, unknown>>;
  /** Listen to the node's events; returns the unsubscribe. */
  on(listener: CdpListener): () => void;
  /** Release local listeners and fail any still-pending commands on this node. */
  dispose?(): void;
}

export type ArmSend = (
  node: CdpNode,
  method: string,
  params?: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/** Bounds concurrent target arms, total queued arms, per-arm CDP command count,
 *  and per-command latency so a flood of targets or a hung renderer cannot
 *  wedge or exhaust the browser CDP channel while arming. */
export class EgressArmLimiter {
  readonly commandTimeoutMs: number;
  readonly maxConcurrentArms: number;
  readonly maxPendingArms: number;
  readonly maxCommandsPerArm: number;
  private active = 0;
  private disposed = false;
  private readonly queue: Array<{
    resolve: () => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  constructor(limits: EgressArmLimits = {}) {
    this.commandTimeoutMs = limits.commandTimeoutMs ?? EGRESS_ARM_COMMAND_MS;
    this.maxConcurrentArms = limits.maxConcurrentArms ?? EGRESS_MAX_CONCURRENT_ARMS;
    this.maxPendingArms = limits.maxPendingArms ?? EGRESS_MAX_PENDING_ARMS;
    this.maxCommandsPerArm = limits.maxCommandsPerArm ?? EGRESS_MAX_COMMANDS_PER_ARM;
  }

  /** Run a single CDP command bounded by `commandTimeoutMs`. */
  async sendBounded(
    node: CdpNode,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const ac = new AbortController();
    try {
      return await withDeadline(
        node.send(method, params, { signal: ac.signal }),
        this.commandTimeoutMs,
        "egress-guard-arm",
      );
    } catch (err) {
      ac.abort(err);
      throw err;
    }
  }

  private releaseSlot(): void {
    const next = this.queue.shift();
    if (next) {
      // Hand the active slot directly to the next waiter without decrementing
      // `this.active`, so a newcomer arriving before the microtask resumes
      // cannot barge in and push concurrency past `maxConcurrentArms`.
      next.resolve();
      return;
    }
    this.active -= 1;
  }

  /** Acquire an arming slot and execute `fn` with a command-counted, timed sender. */
  async run<T>(fn: (armSend: ArmSend) => Promise<T>): Promise<T> {
    if (this.disposed) throw new Error("egress-guard: disposed");
    if (this.active + this.queue.length >= this.maxPendingArms) {
      throw new Error(
        `egress-guard: concurrent arming queue limit (${this.maxPendingArms}) exceeded`,
      );
    }
    if (this.active < this.maxConcurrentArms && this.queue.length === 0) {
      this.active += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        const entry = {
          resolve: () => {
            clearTimeout(entry.timer);
            resolve();
          },
          reject: (err: Error) => {
            clearTimeout(entry.timer);
            reject(err);
          },
          timer: setTimeout(() => {
            const idx = this.queue.indexOf(entry);
            if (idx !== -1) this.queue.splice(idx, 1);
            reject(
              new Error(
                `egress-guard: timed out waiting for arming slot after ${this.commandTimeoutMs}ms`,
              ),
            );
          }, this.commandTimeoutMs),
        };
        entry.timer.unref?.();
        this.queue.push(entry);
      });
    }
    try {
      if (this.disposed) throw new Error("egress-guard: disposed");
      let commandsSent = 0;
      const armSend: ArmSend = (node, method, params) => {
        if (commandsSent >= this.maxCommandsPerArm) {
          return Promise.reject(
            new Error(
              `egress-guard: per-arm CDP command limit (${this.maxCommandsPerArm}) exceeded`,
            ),
          );
        }
        commandsSent += 1;
        return this.sendBounded(node, method, params);
      };
      return await fn(armSend);
    } finally {
      this.releaseSlot();
    }
  }

  dispose(): void {
    this.disposed = true;
    const err = new Error("egress-guard: disposed");
    for (const waiter of this.queue.splice(0)) waiter.reject(err);
  }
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
export function rootNode(session: CDPSession, opts: CdpNodeOptions = {}): CdpNode {
  const s = session as unknown as LooseSession;
  const maxPending = opts.maxPending ?? EGRESS_MAX_PENDING_CDP_COMMANDS;
  const listeners = listenerSet();
  let inFlight = 0;
  for (const event of ROOT_EVENTS) {
    s.on(event, (p) => listeners.emit(event, (p ?? {}) as Record<string, unknown>));
  }
  session.once("close", () => listeners.clear());
  return {
    send: (method, params = {}, sendOpts) => {
      const signal = sendOpts?.signal;
      if (signal?.aborted) {
        return Promise.reject(
          signal.reason instanceof Error ? signal.reason : new Error("egress-guard: aborted"),
        );
      }
      const counted = sendOpts?.uncapped !== true;
      if (counted && inFlight >= maxPending) {
        return Promise.reject(
          new Error(`egress-guard: CDP in-flight command limit (${maxPending}) exceeded`),
        );
      }
      if (counted) inFlight += 1;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        let settled = false;
        const finish = (cb: () => void): void => {
          if (settled) return;
          settled = true;
          if (counted) inFlight -= 1;
          signal?.removeEventListener("abort", onAbort);
          cb();
        };
        const onAbort = (): void => {
          const err =
            signal?.reason instanceof Error ? signal.reason : new Error("egress-guard: aborted");
          finish(() => reject(err));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          s.send(method, params).then(
            (res) => finish(() => resolve(res as Record<string, unknown>)),
            (err: unknown) =>
              finish(() => reject(err instanceof Error ? err : new Error(String(err)))),
          );
        } catch (err) {
          finish(() => reject(err instanceof Error ? err : new Error(String(err))));
        }
      });
    },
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
export function childNode(parent: CdpNode, sessionId: string, opts: CdpNodeOptions = {}): CdpNode {
  const maxPending = opts.maxPending ?? EGRESS_MAX_PENDING_CDP_COMMANDS;
  const pending = new Map<
    number,
    { ok: (r: Record<string, unknown>) => void; fail: (e: Error) => void }
  >();
  const listeners = listenerSet();
  let closed = false;
  let off: () => void = () => undefined;
  const dispose = (): void => {
    if (closed) return;
    closed = true;
    for (const w of [...pending.values()]) w.fail(new Error("target detached"));
    pending.clear();
    listeners.clear();
    off();
  };
  off = parent.on((method, p) => {
    if (p.sessionId !== sessionId) return;
    if (method === "Target.detachedFromTarget") {
      dispose();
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
    send: (method, params = {}, sendOpts) =>
      new Promise((ok, fail) => {
        const signal = sendOpts?.signal;
        if (closed) return fail(new Error("target detached"));
        if (signal?.aborted) {
          return fail(
            signal.reason instanceof Error ? signal.reason : new Error("egress-guard: aborted"),
          );
        }
        if (sendOpts?.uncapped !== true && pending.size >= maxPending) {
          return fail(
            new Error(
              `egress-guard: CDP in-flight command limit (${maxPending}) exceeded for session ${sessionId}`,
            ),
          );
        }
        const id = nextId++;
        let settled = false;
        const finish = (cb: () => void): void => {
          if (settled) return;
          settled = true;
          pending.delete(id);
          signal?.removeEventListener("abort", onAbort);
          cb();
        };
        const onAbort = (): void => {
          const err =
            signal?.reason instanceof Error ? signal.reason : new Error("egress-guard: aborted");
          finish(() => fail(err));
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        pending.set(id, {
          ok: (r) => finish(() => ok(r)),
          fail: (e) => finish(() => fail(e)),
        });
        const message = JSON.stringify({ id, method, params });
        parent
          .send("Target.sendMessageToTarget", { sessionId, message }, sendOpts)
          .catch((err: Error) => {
            finish(() => fail(err));
          });
      }),
    on: (l) => listeners.add(l),
    dispose,
  };
}
