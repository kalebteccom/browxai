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
import type { BrowserContext, Page } from "playwright-core";
import { BROWX_PAGE_STUB, HUMAN_WORLD } from "./browx-page.js";
import { abortReason } from "./abort-reason.js";
import { HumanControl } from "./human-control.js";
import type { OperatorChannel, OperatorPrompt } from "./operator-channel.js";
import { boundPageCall, teardownCall } from "../util/deadline.js";
import { log } from "../util/logging.js";
import { redactUrlForLog } from "../util/url-sanitizer.js";
import {
  DetectionDesk,
  type DetectionListener,
  type DetectionOutcome,
  type HumanDetection,
} from "./human-detection.js";
import {
  HUMAN_ABORTED,
  HUMAN_CANCELLED,
  NO_HUMAN_CHANNEL,
  cancelledError,
  detachBridgeChannels,
  dropWiredCdp,
  normalizeTimeoutMs,
  parseBridgePayload,
  promptKind,
  runOperatorAsk,
  wireBridgePage,
  type AwaitSignalOptions,
  type BrowxBridgeOptions,
  type BrowxSignal,
  type HumanVia,
  type PageChannel,
  type Waiter,
} from "./bridge-helpers.js";

export { HUMAN_WORLD } from "./browx-page.js";
export type {
  DetectionListener,
  DetectionOutcome,
  HumanDetection,
  PendingDetection,
} from "./human-detection.js";
export {
  HUMAN_ABORTED,
  HUMAN_CANCELLED,
  NO_HUMAN_CHANNEL,
  type AwaitSignalOptions,
  type BrowxBridgeOptions,
  type BrowxSignal,
  type HumanVia,
};

export class BrowxBridge {
  private waiters: Waiter[] = [];
  private channels = new Map<Page, PageChannel>();
  private wiring = new Set<Page>();
  private closeListeners = new Map<Page, () => void>();
  private detached = false;
  /** Takes the new-page listener off the context, which outlives an attached session. */
  private offPages: () => void = () => undefined;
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
    if (this.detached) return;
    const { root } = opts;
    const warnStub = (): void => log.warn("browx-bridge: timed out injecting stub; skipping");
    await context.addInitScript({ content: BROWX_PAGE_STUB });
    if (this.detached) return;
    for (const page of root ? [root] : context.pages()) {
      if (this.detached) return;
      await boundPageCall(page.evaluate(BROWX_PAGE_STUB), "browx-bridge-page-stub", warnStub);
      await this.wirePage(page);
    }
    const onPage = (page: Page): void => {
      void (async () => {
        if (this.detached) return;
        if (root) {
          const opener = await page.opener().catch(() => null);
          if (this.detached || !opener || !this.channels.has(opener)) return;
        }
        await boundPageCall(page.evaluate(BROWX_PAGE_STUB), "browx-bridge-page-stub", warnStub);
        await this.wirePage(page);
      })();
    };
    if (this.detached) return;
    this.offPages();
    context.on("page", onPage);
    this.offPages = () => void context.off("page", onPage);
  }

  /** Install the isolated-world channel on one page. Leaves the page without a
   *  channel when the engine has no CDP. */
  private async wirePage(page: Page): Promise<void> {
    if (this.detached || this.channels.has(page) || this.wiring.has(page)) return;
    this.wiring.add(page);
    try {
      const unwatchControl = (p: Page, cdp: PageChannel["cdp"]): void =>
        this.control.unwatch(p, cdp);
      const channel = await wireBridgePage(page, {
        world: this.world,
        binding: this.binding,
        isDetached: () => this.detached,
        watchControl: (p, cdp) => this.control.watch(p, cdp),
        unwatchControl,
        onPayload: (payload, p) => this.onPayload(payload, p),
      });
      if (!channel) return;
      if (this.detached || page.isClosed?.()) {
        await dropWiredCdp(page, channel.cdp, unwatchControl);
        return;
      }
      this.channels.set(page, channel);
      const onClose = (): void => {
        this.channels.delete(page);
        this.closeListeners.delete(page);
      };
      page.on("close", onClose);
      this.closeListeners.set(page, () => void page.off?.("close", onClose));
    } finally {
      this.wiring.delete(page);
    }
  }

  private onPayload(payload: string, page: Page): void {
    const sig = parseBridgePayload(
      payload,
      () => page.url(),
      (control, ticket) => this.control.vouches(control, ticket),
    );
    if (sig) this.onSignal(sig);
  }

  /** True when a human can be asked: the operator channel is wired, or at least
   *  one page carries the isolated-world channel. */
  humanChannelAvailable(): boolean {
    return !this.detached && (this.operator !== null || this.channels.size > 0);
  }

  /** Stop listening, reject outstanding waiters, and drop the CDP sessions. */
  async detach(): Promise<void> {
    this.detached = true;
    this.offPages();
    for (const off of this.closeListeners.values()) off();
    this.closeListeners.clear();
    this.operatorAbort.abort();
    await teardownCall(this.control.dispose());
    for (const w of this.waiters.splice(0)) {
      if (w.timeout) clearTimeout(w.timeout);
      w.reject(new Error("bridge detached"));
    }
    await detachBridgeChannels(this.channels, this.binding);
  }

  /** Test introspection: true once detach() has fired. */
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
      const boundedMs = normalizeTimeoutMs(timeoutMs);
      if (boundedMs > 0) {
        w.timeout = setTimeout(() => {
          this.dropWaiter(w);
          w.reject(new Error(`awaitHuman timed out after ${boundedMs}ms`));
        }, boundedMs);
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

  private awaitOperator(
    channel: OperatorChannel,
    timeoutMs: number,
    prompt: OperatorPrompt | undefined,
    cancel?: AbortSignal,
    ticket?: string,
  ): Promise<BrowxSignal> {
    if (this.detached) return Promise.reject(new Error("bridge detached"));
    if (!prompt) {
      return Promise.reject(
        new Error(
          "operator-channel: this prompt has no operator form, so it is refused while the channel is on",
        ),
      );
    }
    if (cancel?.aborted) return Promise.reject(cancelledError());
    return runOperatorAsk({
      channel,
      sessionId: this.sessionId,
      timeoutMs,
      mask: this.mask,
      prompt,
      operatorAbort: this.operatorAbort.signal,
      cancel,
      registerDetect: (onDetected) =>
        ticket ? this.desk.register(ticket, promptKind(prompt), onDetected) : null,
    });
  }

  private onSignal(sig: BrowxSignal): void {
    log.info("browx-bridge: signal", {
      name: sig.name,
      url: sig.url === undefined ? undefined : redactUrlForLog(sig.url),
    });
    if (sig.name === "abort") {
      if (!this.abortWaiter(sig)) {
        log.warn("browx-bridge: dropped an abort that matches no abortable prompt", {
          ticket: sig.ticket ?? null,
        });
      }
      return;
    }
    // Not yet answers nothing, and only the control's own click counts.
    if (sig.name === "veto") {
      if (sig.via === "control" && sig.ticket) this.control.veto(sig.ticket);
      return;
    }
    // The first pending waiter this answers (FIFO). No match -> dropped.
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
