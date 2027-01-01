// Held calls in flight, so `await_human` never starts under one.
//
// `holdForHuman` refuses a held call when a prompt is already pending. A held
// call that passed that check before the prompt began could still be running:
// a `click` waiting up to an hour for its element, or an attached-session call
// waiting on its `byob_action` confirm. Playwright gives no hook between its
// wait and its `Input.dispatch*`, so that call would press the page while the
// person signs in. So every held call is counted from its check until its
// handler returns, and `await_human` waits a short, bounded time for its
// session's count to reach zero and refuses with `session-busy` otherwise. The
// check and the prompt's registration happen in one synchronous step, so no
// held call can slip between them.
//
// `native-desktop` tools drive OS input, which can land in the managed browser's
// window whatever session they name. They are held while a prompt is pending on
// any session of this server, and counted under one server-wide key, so a prompt
// on any session also waits for them.

import { HUMAN_CANCELLED } from "../helper/bridge.js";
import type { RefusalCode } from "../util/refusal-code.js";
import type { SessionEntry, SessionRegistry } from "../session/registry.js";
import type { Capability } from "../util/capabilities.js";
import type { ToolResponse } from "./host.js";
import { HUMAN_PROMPT_PENDING, holdForHuman, sessionOf } from "./human-hold.js";
import { jsonResult } from "./json-result.js";

/** Error prefix when `await_human` cannot start because a held call is running. */
export const SESSION_BUSY = "session-busy";

/** How long `await_human` waits for running held calls before it refuses. */
export const BUSY_WAIT_MS = 2_000;
const BUSY_POLL_MS = 25;

/** The count key for calls that can reach every session's window. */
const ANY_SESSION = "\u0000any";

/** Capabilities whose tools are held by a prompt on any session. */
const SERVER_WIDE: ReadonlySet<Capability> = new Set<Capability>(["native-desktop"]);

/** Held calls in flight on one server, by session. */
export class HeldCalls {
  readonly #count = new Map<string, number>();

  enter(key: string): () => void {
    this.#count.set(key, (this.#count.get(key) ?? 0) + 1);
    let left = false;
    return () => {
      if (left) return;
      left = true;
      const n = (this.#count.get(key) ?? 1) - 1;
      if (n > 0) this.#count.set(key, n);
      else this.#count.delete(key);
    };
  }

  /** Held calls that could reach `session`: its own and the server-wide ones. */
  running(session: string): number {
    return (this.#count.get(session) ?? 0) + (this.#count.get(ANY_SESSION) ?? 0);
  }
}

const bySessions = new WeakMap<object, HeldCalls>();

/** The in-flight counts for one server, keyed by its session registry. */
export function heldCallsFor(registry: SessionRegistry | object): HeldCalls {
  let calls = bySessions.get(registry);
  if (!calls) {
    calls = new HeldCalls();
    bySessions.set(registry, calls);
  }
  return calls;
}

export interface HeldCallDeps {
  peek: (id: string) => SessionEntry | undefined;
  list: () => SessionEntry[];
  calls: HeldCalls;
}

/** The first prompt pending on any session, with its session. */
function anyPending(list: () => SessionEntry[]): { session: string; kind: string } | null {
  for (const e of list()) {
    const p = e.humanPending?.[0];
    if (p) return { session: e.id, kind: p.kind };
  }
  return null;
}

/**
 * Admit one call of a held tool. Returns the refusal when a prompt is pending
 * where the call could reach, or the `leave` to run once its handler is done.
 */
export function enterHeldCall(
  toolName: string,
  args: unknown,
  capability: Capability | undefined,
  deps: HeldCallDeps,
): { refused: ToolResponse } | { leave: () => void } {
  const serverWide = capability !== undefined && SERVER_WIDE.has(capability);
  if (serverWide) {
    const pending = anyPending(deps.list);
    if (pending) {
      return {
        refused: jsonResult({
          ok: false,
          tool: toolName,
          error: `${HUMAN_PROMPT_PENDING}: a person is answering an await_human prompt on session "${pending.session}", and desktop input can reach that session's window`,
          refusalCode: HUMAN_PROMPT_PENDING satisfies RefusalCode,
          humanKind: pending.kind,
          session: pending.session,
          hint: "Desktop input tools refuse while any await_human prompt is pending on this server. Wait for it to return, or cancel it.",
        }),
      };
    }
    return { leave: deps.calls.enter(ANY_SESSION) };
  }
  const refused = holdForHuman(toolName, args, deps.peek);
  if (refused) return { refused };
  return { leave: deps.calls.enter(sessionOf(args)) };
}

/** How `startWhenIdle` waits. */
export interface StartWhenIdleOptions {
  /** Default `BUSY_WAIT_MS`. */
  waitMs?: number;
  /** The caller's cancel. Ends the wait at once with `cancelled`. */
  signal?: AbortSignal | undefined;
}

/**
 * Wait up to `BUSY_WAIT_MS` for the held calls that could reach `session` to
 * finish, then run `start` in the same tick as the last check. Returns the
 * `session-busy` refusal when they did not finish in time, and `cancelled`
 * (an error starting `human-cancelled`) when the caller cancelled first, so a
 * cancelled call asks nobody and shows nothing.
 */
function sleepOrAbort(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    timer.unref?.();
    signal?.addEventListener("abort", finish, { once: true });
  });
}

export async function startWhenIdle<T>(
  calls: HeldCalls,
  session: string,
  start: () => T,
  opts: StartWhenIdleOptions = {},
): Promise<{ started: T } | { busy: string } | { cancelled: string }> {
  const waitMs =
    opts.waitMs !== undefined && Number.isFinite(opts.waitMs) && opts.waitMs >= 0
      ? opts.waitMs
      : BUSY_WAIT_MS;
  const until = Date.now() + waitMs;
  const cancelled = {
    cancelled: `${HUMAN_CANCELLED}: the call was cancelled before a person was asked`,
  };
  while (calls.running(session) > 0) {
    if (opts.signal?.aborted) return cancelled;
    const remaining = until - Date.now();
    if (remaining <= 0) {
      return {
        busy: `${SESSION_BUSY}: ${calls.running(session)} input, navigation or script call(s) on session "${session}" are still running, so a person cannot be asked yet. Let them finish (or lower their timeoutMs), then call await_human again.`,
      };
    }
    await sleepOrAbort(Math.min(BUSY_POLL_MS, remaining), opts.signal);
  }
  if (opts.signal?.aborted) return cancelled;
  return { started: start() };
}
