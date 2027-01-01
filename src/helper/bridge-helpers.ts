// Protocol, CDP wiring, and signal-framing helpers for BrowxBridge. Kept in a
// sibling leaf so bridge.ts stays focused on waiter and channel orchestration
// with headroom under the 450-line ceiling.

import type { CDPSession, Page } from "playwright-core";
import { browxHumanScript } from "./browx-page.js";
import type {
  OperatorAnswer,
  OperatorChannel,
  OperatorGrant,
  OperatorPrompt,
  OperatorRemember,
} from "./operator-channel.js";
import { CDP_OPEN_MS, openPageCdp } from "../util/cdp-open.js";
import { teardownCall, withDeadline } from "../util/deadline.js";
import { log } from "../util/logging.js";
import type { DetectableHandle, HumanDetection } from "./human-detection.js";

/** Error message prefix `awaitSignal` rejects with when the session has no
 *  human channel. Callers key refusals on it. */
export const NO_HUMAN_CHANNEL = "no-human-channel";

/** Error message prefix when the person cancels a prompt from the isolated
 *  world (`__browx.abort`). Same shape as `operator-aborted`. */
export const HUMAN_ABORTED = "human-aborted";

/** Error message prefix when the caller's own signal ends the wait (the MCP
 *  request was cancelled, or the agent was interrupted). */
export const HUMAN_CANCELLED = "human-cancelled";

/** Maximum accepted isolated-world binding payload size in UTF-8 bytes. */
export const MAX_BRIDGE_PAYLOAD_BYTES = 64 * 1024;

/** Maximum `setTimeout` delay accepted by Node without overflowing to 1 ms. */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Clamp a caller-supplied timeout to `[0, MAX_TIMEOUT_MS]`; non-finite or
 *  non-positive values normalize to `0` (meaning default/unbounded). */
export function normalizeTimeoutMs(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(timeoutMs, MAX_TIMEOUT_MS) : 0;
}

/** Where a person's answer came from. Every path is a person. `control` is a
 *  click in the in-page control, set only when the answer carries the token
 *  minted for that prompt's control, and it is the one value the bridge acts
 *  on: a Not yet counts only with it. */
export type HumanVia = "devtools" | "operator" | "control";

/** Per-wait options for `awaitSignal`. */
export interface AwaitSignalOptions {
  /** Ends the wait with `HUMAN_CANCELLED`, and withdraws an operator request. */
  signal?: AbortSignal | undefined;
  /** Let an `abort` signal with this wait's ticket end it with `HUMAN_ABORTED`.
   *  Off for the confirm hooks and policies, which keep their own answer set. */
  abortable?: boolean;
}

export interface BrowxSignal {
  name: string;
  data: unknown;
  /** The prompt ticket the human passed, if any. */
  ticket?: string | null;
  ts: number;
  /** URL of the page that emitted it (best-effort). */
  url?: string;
  /** A grant the operator attached to an approval. Operator channel only. */
  grant?: OperatorGrant;
  /** Result of the app's "Always allow" write on a rememberable desktop prompt. */
  remember?: OperatorRemember;
  /** Which path the answer came in on. */
  via?: HumanVia;
  /** Set when detection ended the wait, not a person. Acknowledge only. */
  detected?: HumanDetection;
}

export interface BrowxBridgeOptions {
  /** Fixed world name. Tests only: production worlds are random per bridge. */
  worldName?: string;
  /** The operator channel, when the capability is on and the channel is wired. */
  operator?: OperatorChannel | null;
  /** The session this bridge belongs to. Named in operator requests. */
  sessionId?: string;
  /** The session's secret masker, applied to every string sent to the operator. */
  mask?: <T>(value: T) => T;
}

export interface Waiter {
  name?: string;
  /** When set, only a signal carrying this ticket answers the waiter. */
  ticket?: string;
  /** An `abort` signal with the waiter's ticket rejects it. */
  abortable?: boolean;
  resolve: (sig: BrowxSignal) => void;
  reject: (err: Error) => void;
  timeout?: NodeJS.Timeout;
}

export interface PageChannel {
  cdp: CDPSession;
  /** Execution-context ids of `HUMAN_WORLD` on this page. A binding call from
   *  any other context is dropped. */
  worlds: Set<number>;
  /** One warning per page for calls from a foreign context, not one per call. */
  warnedForeign?: boolean;
}

interface BindingCalledEvent {
  name: string;
  payload: string;
  executionContextId: number;
}

interface ContextCreatedEvent {
  context: { id: number; name: string; origin?: string; auxData?: { type?: string } };
}

/** Origins that belong to browser extensions, never to a world browxai made. */
const EXTENSION_ORIGIN = /^(chrome|moz|safari-web)-extension:\/\//i;

export interface WirePageContext {
  world: string;
  binding: string;
  isDetached: () => boolean;
  watchControl: (page: Page, cdp: CDPSession) => void;
  unwatchControl?: (page: Page, cdp: CDPSession) => void;
  onPayload: (payload: string, page: Page) => void;
}

/** Unwatch any control listeners and detach a page's CDP session best-effort. */
export async function dropWiredCdp(
  page: Page,
  cdp: CDPSession,
  unwatchControl?: (page: Page, cdp: CDPSession) => void,
): Promise<void> {
  try {
    unwatchControl?.(page, cdp);
  } catch (e) {
    log.warn("browx-bridge: failed to unwatch control during page cleanup", {
      error: e instanceof Error ? e.message : String(e),
    });
  }
  await teardownCall(cdp.detach());
}

export function cancelledError(): Error {
  return new Error(`${HUMAN_CANCELLED}: the call was cancelled before a person answered`);
}

/** The kind detection checks: the human prompt's kind, or the operator prompt
 *  kind (`approval`) for the hooks and policies, or `unknown`. */
export function promptKind(prompt: OperatorPrompt | undefined): string {
  if (!prompt) return "unknown";
  return prompt.kind === "human" ? prompt.humanKind : prompt.kind;
}

/** The daemon's answer, shaped like the DevTools signal the callers parse. */
export function operatorSignal(
  prompt: OperatorPrompt,
  answer: OperatorAnswer,
  ts: number,
): BrowxSignal {
  const via: HumanVia = "operator";
  if (prompt.kind === "approval") {
    return {
      name: "respond",
      data: { kind: "confirm", value: answer.decision === "approve" },
      ts,
      via,
      ...(answer.grant ? { grant: answer.grant } : {}),
      ...(answer.remember !== undefined ? { remember: answer.remember } : {}),
    };
  }
  if (prompt.humanKind === "acknowledge") return { name: "proceed", data: null, ts, via };
  return { name: "respond", data: { kind: prompt.humanKind, value: answer.value }, ts, via };
}

/** Send one prompt over the operator channel, wiring caller cancel, bridge
 *  detach, and optional detection withdrawal with clamped timeout. */
export async function runOperatorAsk(args: {
  channel: OperatorChannel;
  sessionId: string;
  timeoutMs: number;
  mask: <T>(value: T) => T;
  prompt: OperatorPrompt;
  operatorAbort: AbortSignal;
  cancel?: AbortSignal;
  registerDetect: (onDetected: (d: HumanDetection) => void) => DetectableHandle | null;
}): Promise<BrowxSignal> {
  const { channel, sessionId, timeoutMs, mask, prompt, operatorAbort, cancel, registerDetect } =
    args;
  const withdraw = cancel ? AbortSignal.any([operatorAbort, cancel]) : operatorAbort;
  const detect = new AbortController();
  const hit: { detected?: HumanDetection } = {};
  let cancelled = false;
  const onCancel = (): void => {
    if (!operatorAbort.aborted) cancelled = true;
  };
  cancel?.addEventListener("abort", onCancel, { once: true });
  const handle = registerDetect((d) => {
    hit.detected = d;
    detect.abort();
  });
  let ask: ReturnType<OperatorChannel["ask"]>;
  try {
    ask = channel.ask(
      { session: sessionId, timeoutMs: normalizeTimeoutMs(timeoutMs) || 300_000, mask, prompt },
      withdraw,
      detect.signal,
    );
  } catch (e) {
    cancel?.removeEventListener("abort", onCancel);
    handle?.end();
    throw e;
  }
  const answer = await ask
    .catch((e: unknown) => {
      if (hit.detected && !withdraw.aborted) return null;
      if (cancelled) throw cancelledError();
      throw e;
    })
    .finally(() => {
      cancel?.removeEventListener("abort", onCancel);
      handle?.end();
    });
  if (answer === null) {
    // Only an acknowledge wait can get here: the desk refuses every other kind.
    return { name: "proceed", data: null, ts: Date.now(), detected: hit.detected! };
  }
  if (answer.decision === "abort") {
    throw new Error("operator-aborted: the operator aborted the request");
  }
  return operatorSignal(prompt, answer, Date.now());
}

/** Parse one isolated-world binding payload into a `BrowxSignal`, or return
 *  null when malformed, oversized, or not a signal event. */
export function parseBridgePayload(
  payload: string,
  getPageUrl: () => string,
  vouches: (control: unknown, ticket: string | null) => boolean,
): BrowxSignal | null {
  if (
    typeof payload !== "string" ||
    payload.length > MAX_BRIDGE_PAYLOAD_BYTES ||
    Buffer.byteLength(payload, "utf8") > MAX_BRIDGE_PAYLOAD_BYTES
  ) {
    log.warn("browx-bridge: dropped oversized or non-string payload");
    return null;
  }
  try {
    const raw: unknown = JSON.parse(payload);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const o = raw as {
      kind?: unknown;
      name?: unknown;
      data?: unknown;
      ticket?: unknown;
      control?: unknown;
    };
    const ticket = typeof o.ticket === "string" ? o.ticket : null;
    if (o.kind !== "signal" || typeof o.name !== "string") return null;
    let url: string | undefined;
    try {
      url = getPageUrl();
    } catch {
      url = undefined;
    }
    return {
      name: o.name,
      data: o.data,
      ticket,
      ts: Date.now(),
      url,
      via: vouches(o.control, ticket) ? "control" : "devtools",
    };
  } catch (e) {
    log.warn("browx-bridge: bad payload", {
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/** Install the isolated-world CDP binding and helper script on one page.
 *  Returns null when the engine has no CDP, wiring fails, or the bridge
 *  detaches mid-setup. */
export async function wireBridgePage(
  page: Page,
  ctx: WirePageContext,
): Promise<PageChannel | null> {
  let cdp: CDPSession;
  try {
    cdp = await openPageCdp(page);
  } catch (e) {
    log.info("browx-bridge: no CDP session for this page; the human channel is unavailable", {
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
  const channel: PageChannel = { cdp, worlds: new Set() };
  ctx.watchControl(page, cdp);
  cdp.on("Runtime.executionContextCreated", (ev: ContextCreatedEvent) => {
    const c = ev.context;
    if (c.name !== ctx.world || c.auxData?.type !== "isolated") return;
    if (EXTENSION_ORIGIN.test(c.origin ?? "")) {
      log.warn("browx-bridge: refused an extension context that carries the human-world name");
      return;
    }
    channel.worlds.add(c.id);
  });
  cdp.on("Runtime.executionContextDestroyed", (ev: { executionContextId: number }) => {
    channel.worlds.delete(ev.executionContextId);
  });
  cdp.on("Runtime.executionContextsCleared", () => channel.worlds.clear());
  cdp.on("Runtime.bindingCalled", (ev: BindingCalledEvent) => {
    if (ctx.isDetached() || ev.name !== ctx.binding) return;
    if (!channel.worlds.has(ev.executionContextId)) {
      if (!channel.warnedForeign) {
        channel.warnedForeign = true;
        log.warn("browx-bridge: dropped a human-channel call from outside the isolated world");
      }
      return;
    }
    ctx.onPayload(ev.payload, page);
  });
  const script = browxHumanScript(ctx.binding);
  const until = Date.now() + CDP_OPEN_MS;
  const step = <T>(p: Promise<T>): Promise<T> =>
    withDeadline(p, Math.max(1, until - Date.now()), "browx-bridge-wire");
  try {
    await step(cdp.send("Runtime.enable"));
    await step(cdp.send("Page.enable"));
    await step(
      cdp.send("Runtime.addBinding", { name: ctx.binding, executionContextName: ctx.world }),
    );
    await step(
      cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: script,
        worldName: ctx.world,
        runImmediately: true,
      }),
    );
    const { frameTree } = await step(cdp.send("Page.getFrameTree"));
    const { executionContextId } = await step(
      cdp.send("Page.createIsolatedWorld", {
        frameId: frameTree.frame.id,
        worldName: ctx.world,
      }),
    );
    await step(cdp.send("Runtime.evaluate", { expression: script, contextId: executionContextId }));
  } catch (e) {
    log.warn("browx-bridge: failed to install the human channel on a page", {
      error: e instanceof Error ? e.message : String(e),
    });
    await dropWiredCdp(page, cdp, ctx.unwatchControl);
    return null;
  }
  if (ctx.isDetached()) {
    // The session closed while this page was being wired, so `detach` did not see it.
    await dropWiredCdp(page, cdp, ctx.unwatchControl);
    return null;
  }
  return channel;
}

/** Remove the bridge binding and detach every wired CDP session. */
export async function detachBridgeChannels(
  channels: Map<Page, PageChannel>,
  binding: string,
): Promise<void> {
  const sessions = [...channels.values()].map((c) => c.cdp);
  channels.clear();
  await Promise.all(
    sessions.flatMap((cdp) => [
      // Sent in this order, so the binding is gone before the session is.
      teardownCall(cdp.send("Runtime.removeBinding", { name: binding })),
      teardownCall(cdp.detach()),
    ]),
  );
}
