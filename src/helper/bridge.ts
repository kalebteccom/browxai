// Server-side `__browx` bridge: the human channel that releases `await_human`,
// the confirm hooks, and every `ask-human` policy.
//
// Page content is untrusted, so a human answer must come from somewhere the
// page's scripts cannot reach. The bridge installs a CDP binding scoped to an
// isolated world named `browxai-<random>` on every page, evaluates the
// `__browx` helper in that world, and accepts a binding call only when CDP
// reports it came from one of that world's execution contexts. The random
// suffix matters: `Runtime.addBinding({executionContextName})` also lands in
// any other world with the same name, and a Chrome extension's content-script
// world is named after the extension. A context whose origin is an extension
// origin is refused as well. A human reaches the world from DevTools by picking
// the name printed in `humanHint()`. The page's main world gets a display-only
// stub (`BROWX_PAGE_STUB`).
//
// An engine without CDP (firefox, webkit, safari, the native engines) has no
// isolated world browxai can create, so it gets no human channel at all:
// `awaitSignal` refuses immediately and the callers fail closed. Nothing on
// those engines falls back to a page-reachable path.
//
// With the operator-channel capability on, a bridge also carries the operator
// channel. From then on `awaitSignal` sends the prompt to the daemon and waits
// for its answer there, and DevTools answers match nothing. A prompt that has no
// operator form (the file picker) is refused and never left to DevTools. The
// channel decides who answers, so it also lifts the CDP requirement.

import { randomBytes } from "node:crypto";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import { BROWX_PAGE_STUB, HUMAN_WORLD, browxHumanScript } from "./browx-page.js";
import { HumanControl } from "./human-control.js";
import type {
  OperatorAnswer,
  OperatorChannel,
  OperatorGrant,
  OperatorPrompt,
  OperatorRemember,
} from "./operator-channel.js";
import { teardownCall } from "../util/deadline.js";
import { log } from "../util/logging.js";
import { redactUrlForLog } from "../util/url-sanitizer.js";
import {
  DetectionDesk,
  type DetectionListener,
  type DetectionOutcome,
  type HumanDetection,
} from "./human-detection.js";

export { HUMAN_WORLD } from "./browx-page.js";
export type {
  DetectionListener,
  DetectionOutcome,
  HumanDetection,
  PendingDetection,
} from "./human-detection.js";

/** Error message prefix `awaitSignal` rejects with when the session has no
 *  human channel. Callers key refusals on it. */
export const NO_HUMAN_CHANNEL = "no-human-channel";

/** Error message prefix when the person cancels a prompt from the isolated
 *  world (`__browx.abort`). Same shape as `operator-aborted`. */
export const HUMAN_ABORTED = "human-aborted";

/** Error message prefix when the caller's own signal ends the wait (the MCP
 *  request was cancelled, or the agent was interrupted). */
export const HUMAN_CANCELLED = "human-cancelled";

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

/** The longest cancel reason carried into an error, after cleaning. */
const MAX_ABORT_REASON = 200;

/** How much of a raw cancel reason is read at all. */
const MAX_ABORT_REASON_INPUT = 800;

/** C0, DEL, C1, the line and paragraph separators, and the bidi embedding,
 *  override and isolate controls: none belongs in a one-line reason, and the
 *  bidi ones can reorder how the agent's transcript shows it. */
function isHiddenControl(code: number): boolean {
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

/** A person's cancel reason, made one short line. */
function abortReason(data: unknown): string {
  // Cut before splitting, so a huge reason costs nothing.
  const raw = typeof data === "string" ? data.slice(0, MAX_ABORT_REASON_INPUT) : "";
  const printable = Array.from(raw, (ch) => (isHiddenControl(ch.charCodeAt(0)) ? " " : ch)).join(
    "",
  );
  const line = printable.replace(/ +/g, " ").trim().slice(0, MAX_ABORT_REASON);
  return line.length > 0 ? line : "the person cancelled the prompt";
}

function cancelledError(): Error {
  return new Error(`${HUMAN_CANCELLED}: the call was cancelled before a person answered`);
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

/** The kind detection checks: the human prompt's kind, or the operator prompt
 *  kind (`approval`) for the hooks and policies, or `unknown`. */
function promptKind(prompt: OperatorPrompt | undefined): string {
  if (!prompt) return "unknown";
  return prompt.kind === "human" ? prompt.humanKind : prompt.kind;
}

interface Waiter {
  name?: string;
  /** When set, only a signal carrying this ticket answers the waiter. */
  ticket?: string;
  /** An `abort` signal with the waiter's ticket rejects it. */
  abortable?: boolean;
  resolve: (sig: BrowxSignal) => void;
  reject: (err: Error) => void;
  timeout?: NodeJS.Timeout;
}

interface PageChannel {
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

export class BrowxBridge {
  private waiters: Waiter[] = [];
  private channels = new Map<Page, PageChannel>();
  private detached = false;
  /** Random per bridge, so two bridges on one browser never read each other's
   *  calls, and a page cannot guess the name to probe for it. */
  private readonly binding = `__browx_human_${randomBytes(12).toString("hex")}`;
  /** The isolated world's name, unguessable per bridge. */
  readonly world: string;
  private readonly operator: OperatorChannel | null;
  private readonly sessionId: string;
  private readonly mask: <T>(value: T) => T;
  /** Aborts every request this bridge sent to the operator. Fired by `detach`. */
  private readonly operatorAbort = new AbortController();
  /** Pending human waits by ticket, for ending an acknowledge as detected. */
  private readonly desk = new DetectionDesk();
  /** The in-page `await_human` control, drawn in this bridge's isolated world. */
  readonly control: HumanControl;
  constructor(private readonly opts: BrowxBridgeOptions = {}) {
    this.world = opts.worldName ?? `${HUMAN_WORLD}-${randomBytes(6).toString("hex")}`;
    this.control = new HumanControl(this.world);
    this.operator = opts.operator ?? null;
    this.sessionId = opts.sessionId ?? "default";
    this.mask = opts.mask ?? ((v) => v);
  }

  /** A new bridge with the same operator wiring, for a rebuilt browser context. */
  successor(): BrowxBridge {
    return new BrowxBridge({ ...this.opts, worldName: undefined });
  }

  /** True when prompts go to the operator channel and DevTools answers are ignored. */
  usesOperatorChannel(): boolean {
    return this.operator !== null;
  }

  /** Whether the operator channel is connected now, or undefined when there is
   *  none or it cannot say. Used only to word a refusal; it decides nothing. */
  operatorConnected(): boolean | undefined {
    return this.operator?.connected?.();
  }

  /** The tail of a human prompt's log line: how it can be answered. */
  answerHint(devtoolsCall: string): string {
    if (this.operator) {
      return "answer on the operator channel (DevTools answers are ignored while it is on)";
    }
    return `${this.humanHint()}, call ${devtoolsCall}`;
  }

  /** The operator-facing instruction every human prompt carries. */
  humanHint(): string {
    return `in DevTools, pick the "${this.world}" console context (not "top")`;
  }

  /** A fresh prompt ticket. Print it with the prompt and pass it to
   *  `awaitSignal`; the human's answer has to carry it. */
  newTicket(): string {
    return randomBytes(3).toString("hex");
  }

  /**
   * Install the channel on `context`. With `root` set, the context is shared
   * with other sessions (an attached browser, where each session leases its own
   * tab), so the bridge wires only `root` and popups opened from a page it
   * already wired. Without it, the context belongs to this session and every
   * page in it is wired.
   */
  async attach(context: BrowserContext, opts: { root?: Page } = {}): Promise<void> {
    const { root } = opts;
    await context.addInitScript({ content: BROWX_PAGE_STUB });
    for (const page of root ? [root] : context.pages()) {
      await page.evaluate(BROWX_PAGE_STUB).catch(() => undefined);
      await this.wirePage(page);
    }
    context.on("page", (page) => {
      void (async () => {
        if (root) {
          const opener = await page.opener().catch(() => null);
          if (!opener || !this.channels.has(opener)) return;
        }
        page.evaluate(BROWX_PAGE_STUB).catch(() => undefined);
        await this.wirePage(page);
      })();
    });
  }

  /** Install the isolated-world channel on one page. Leaves the page without a
   *  channel when the engine has no CDP. */
  private async wirePage(page: Page): Promise<void> {
    if (this.detached || this.channels.has(page)) return;
    let cdp: CDPSession;
    try {
      cdp = await page.context().newCDPSession(page);
    } catch (e) {
      log.info("browx-bridge: no CDP on this engine; the human channel is unavailable", {
        error: e instanceof Error ? e.message : String(e),
      });
      return;
    }
    const channel: PageChannel = { cdp, worlds: new Set() };
    this.control.watch(page, cdp);
    cdp.on("Runtime.executionContextCreated", (ev: ContextCreatedEvent) => {
      const c = ev.context;
      if (c.name !== this.world || c.auxData?.type !== "isolated") return;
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
      if (this.detached || ev.name !== this.binding) return;
      if (!channel.worlds.has(ev.executionContextId)) {
        if (!channel.warnedForeign) {
          channel.warnedForeign = true;
          log.warn("browx-bridge: dropped a human-channel call from outside the isolated world");
        }
        return;
      }
      this.onPayload(ev.payload, page);
    });
    const script = browxHumanScript(this.binding);
    try {
      await cdp.send("Runtime.enable");
      await cdp.send("Page.enable");
      await cdp.send("Runtime.addBinding", {
        name: this.binding,
        executionContextName: this.world,
      });
      await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
        source: script,
        worldName: this.world,
        runImmediately: true,
      });
      const { frameTree } = await cdp.send("Page.getFrameTree");
      const { executionContextId } = await cdp.send("Page.createIsolatedWorld", {
        frameId: frameTree.frame.id,
        worldName: this.world,
      });
      await cdp.send("Runtime.evaluate", { expression: script, contextId: executionContextId });
    } catch (e) {
      log.warn("browx-bridge: failed to install the human channel on a page", {
        error: e instanceof Error ? e.message : String(e),
      });
      await cdp.detach().catch(() => undefined);
      return;
    }
    this.channels.set(page, channel);
    page.on("close", () => {
      this.channels.delete(page);
    });
  }

  private onPayload(payload: string, page: Page): void {
    try {
      const o = JSON.parse(payload) as {
        kind: string;
        name: string;
        data: unknown;
        ticket?: string | null;
        control?: unknown;
      };
      const ticket = typeof o.ticket === "string" ? o.ticket : null;
      if (o.kind === "signal" && typeof o.name === "string")
        this.onSignal({
          name: o.name,
          data: o.data,
          ticket,
          ts: Date.now(),
          url: page.url(),
          via: this.control.vouches(o.control, ticket) ? "control" : "devtools",
        });
    } catch (e) {
      log.warn("browx-bridge: bad payload", {
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /** True when a human can be asked: the operator channel is wired, or at least
   *  one page carries the isolated-world channel. */
  humanChannelAvailable(): boolean {
    return !this.detached && (this.operator !== null || this.channels.size > 0);
  }

  /** Stop listening, reject outstanding waiters, and drop the CDP sessions. */
  async detach(): Promise<void> {
    this.detached = true;
    this.operatorAbort.abort();
    await teardownCall(this.control.dispose());
    for (const w of this.waiters.splice(0)) {
      if (w.timeout) clearTimeout(w.timeout);
      w.reject(new Error("bridge detached"));
    }
    const sessions = [...this.channels.values()].map((c) => c.cdp);
    this.channels.clear();
    await Promise.all(
      sessions.map(async (cdp) => {
        await teardownCall(cdp.send("Runtime.removeBinding", { name: this.binding }));
        await cdp.detach().catch(() => undefined);
      }),
    );
  }

  /** test introspection — true once detach() has fired. */
  isDetached(): boolean {
    return this.detached;
  }

  /**
   * Wait for the next signal matching `name` (or any signal if `name` is omitted)
   * and, when `ticket` is given, carrying that ticket. Only signals that arrive
   * while the wait is pending count: nothing is queued, so an answer sent after
   * its prompt ended is dropped instead of answering the next one.
   * `timeoutMs > 0` rejects with a timeout error; `0` waits indefinitely.
   * Rejects at once with `NO_HUMAN_CHANNEL` when no page carries the channel.
   *
   * With the operator channel wired the wait goes there instead. `operator`
   * describes the prompt, and the daemon's answer comes back shaped like the
   * DevTools signal the caller already parses. `timeoutMs` bounds it, so a
   * request never waits unbounded. A call with no `operator` description is
   * refused. No DevTools waiter is registered in either case.
   *
   * `opts.signal` ends the wait with `HUMAN_CANCELLED` and, on the operator
   * channel, withdraws the request so the app's alert comes down. With
   * `opts.abortable`, a person's `__browx.abort(reason, ticket)` ends it with
   * `HUMAN_ABORTED`.
   */
  awaitSignal(
    name?: string,
    timeoutMs = 0,
    ticket?: string,
    operator?: OperatorPrompt,
    opts: AwaitSignalOptions = {},
  ): Promise<BrowxSignal> {
    if (this.operator) {
      return this.awaitOperator(this.operator, timeoutMs, operator, opts.signal, ticket);
    }
    if (!this.humanChannelAvailable()) {
      return Promise.reject(
        new Error(
          `${NO_HUMAN_CHANNEL}: this session has no human channel (it needs a CDP-capable ` +
            "engine: chromium, an attached Chrome, Chrome on Android, or Electron)",
        ),
      );
    }
    const signal = opts.signal;
    if (signal?.aborted) return Promise.reject(cancelledError());
    return new Promise<BrowxSignal>((resolve, reject) => {
      const onCancel = (): void => {
        this.dropWaiter(w);
        w.reject(cancelledError());
      };
      const handle = ticket
        ? this.desk.register(ticket, promptKind(operator), (detected) => {
            this.dropWaiter(w);
            w.resolve({ name: name ?? "proceed", data: null, ticket, ts: Date.now(), detected });
          })
        : null;
      const w: Waiter = {
        name,
        ticket,
        abortable: opts.abortable === true,
        resolve: (sig) => {
          signal?.removeEventListener("abort", onCancel);
          handle?.end();
          resolve(sig);
        },
        reject: (err) => {
          signal?.removeEventListener("abort", onCancel);
          handle?.end();
          reject(err);
        },
      };
      if (timeoutMs > 0) {
        w.timeout = setTimeout(() => {
          this.dropWaiter(w);
          w.reject(new Error(`awaitHuman timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      signal?.addEventListener("abort", onCancel, { once: true });
      this.waiters.push(w);
    });
  }

  /** Remove `w` from the pending list and stop its timer. */
  private dropWaiter(w: Waiter): void {
    const i = this.waiters.indexOf(w);
    if (i >= 0) this.waiters.splice(i, 1);
    if (w.timeout) clearTimeout(w.timeout);
  }

  /** How many DevTools waiters are pending. Tests read it to prove a cancelled
   *  or aborted wait left nothing behind. */
  pendingWaiters(): number {
    return this.waiters.length;
  }

  /**
   * End the pending wait with `ticket` as detected (RFC 0029). Refuses any wait
   * that is not an `acknowledge` (`refused`), so detection never answers a
   * decision, a confirm hook or an `ask-human` policy. On the DevTools path a
   * listener from `onDetectionPending` may hold it for a countdown and veto it.
   * On the operator channel the request is withdrawn with `resolved` outcome
   * `detected`. Only `await_human` calls this; an architecture test pins it.
   */
  completeDetected(
    ticket: string,
    detected: HumanDetection,
    stillHolds?: () => boolean,
  ): Promise<DetectionOutcome> {
    return this.desk.complete(ticket, detected, { countdown: this.operator === null, stillHolds });
  }

  /** The session's secret masker, for text browxai shows outside the agent's
   *  results (the in-page control's prompt and choices). */
  maskText(text: string): string {
    return this.mask(text);
  }

  /** The countdown hook for the in-page control. See `human-detection.ts`.
   *  Returns the unsubscribe. */
  onDetectionPending(listener: DetectionListener): () => void {
    return this.desk.onPending(listener);
  }

  private async awaitOperator(
    channel: OperatorChannel,
    timeoutMs: number,
    prompt: OperatorPrompt | undefined,
    cancel?: AbortSignal,
    ticket?: string,
  ): Promise<BrowxSignal> {
    if (this.detached) throw new Error("bridge detached");
    if (!prompt) {
      throw new Error(
        "operator-channel: this prompt has no operator form, so it is refused while the channel is on",
      );
    }
    if (cancel?.aborted) throw cancelledError();
    // Either signal withdraws the request: the daemon gets `resolved` `aborted`
    // and the app brings its alert down.
    const withdraw = cancel
      ? AbortSignal.any([this.operatorAbort.signal, cancel])
      : this.operatorAbort.signal;
    // Detection withdraws it with `resolved` `detected` instead.
    const detect = new AbortController();
    const hit: { detected?: HumanDetection } = {};
    const handle = ticket
      ? this.desk.register(ticket, promptKind(prompt), (d) => {
          hit.detected = d;
          detect.abort();
        })
      : null;
    const ask = channel.ask(
      {
        session: this.sessionId,
        timeoutMs: timeoutMs > 0 ? timeoutMs : 300_000,
        mask: this.mask,
        prompt,
      },
      withdraw,
      detect.signal,
    );
    const answer = await ask
      .catch((e: unknown) => {
        if (hit.detected) return null;
        if (cancel?.aborted && !this.operatorAbort.signal.aborted) throw cancelledError();
        throw e;
      })
      .finally(() => handle?.end());
    if (answer === null) {
      // Only an acknowledge wait can get here: the desk refuses every other kind.
      return { name: "proceed", data: null, ts: Date.now(), detected: hit.detected! };
    }
    if (answer.decision === "abort") {
      throw new Error("operator-aborted: the operator aborted the request");
    }
    return operatorSignal(prompt, answer, Date.now());
  }

  private onSignal(sig: BrowxSignal): void {
    log.info("browx-bridge: signal", {
      name: sig.name,
      url: sig.url === undefined ? undefined : redactUrlForLog(sig.url),
    });
    if (sig.name === "abort" && this.abortWaiter(sig)) return;
    // Not yet answers nothing, and only the control's own click counts.
    if (sig.name === "veto") {
      if (sig.via === "control" && sig.ticket) this.control.veto(sig.ticket);
      return;
    }
    // The first pending waiter this answers (FIFO). No match → dropped.
    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i]!;
      if (w.name && w.name !== sig.name) continue;
      if (w.ticket && w.ticket !== sig.ticket) continue;
      this.waiters.splice(i, 1);
      if (w.timeout) clearTimeout(w.timeout);
      w.resolve(sig);
      return;
    }
    log.warn("browx-bridge: dropped a human answer that matches no pending prompt", {
      name: sig.name,
      ticket: sig.ticket ?? null,
    });
  }

  /** End the abortable waiter whose ticket the `abort` carries. A waiter that
   *  did not opt in, or an abort with no ticket, is left alone. */
  private abortWaiter(sig: BrowxSignal): boolean {
    if (!sig.ticket) return false;
    const w = this.waiters.find((x) => x.abortable === true && x.ticket === sig.ticket);
    if (!w) return false;
    this.dropWaiter(w);
    w.reject(new Error(`${HUMAN_ABORTED}: ${abortReason(sig.data)}`));
    return true;
  }
}

/** The daemon's answer, shaped like the DevTools signal the callers parse. */
function operatorSignal(prompt: OperatorPrompt, answer: OperatorAnswer, ts: number): BrowxSignal {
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
