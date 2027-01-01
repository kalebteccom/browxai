// Server side of the in-page `await_human` control (RFC 0029, pillar 1).
//
// One per bridge, drawing in the bridge's isolated world. The bridge hands it
// each page's CDP session as the page is wired (`watch`), before
// `Runtime.enable`, so it sees every context of that world from the first one.
// It registers `HUMAN_CONTROL_GUARD_FN` and `HUMAN_CONTROL_FN` at document start
// in that world, so their window capture listeners are in place before any page
// script runs, and keeps the world's top-frame contexts. While a prompt is
// pending it draws the control into each of them and into every new one, which
// is how the control survives navigations, redirects and popups (a popup opened
// from a wired page is wired too, and the same rules apply there). The page
// side refuses to draw outside the top frame.
//
// After each draw it resolves the host's backend node id through the world and
// registers it with the filters, so the agent's reads drop the host by
// identity wherever the page moves it. While a prompt is pending it polls the
// control: when a page fought it until it gave up, the prompt is not drawn
// again and stderr says to answer from DevTools.
//
// Prompts stack: a second `await_human` on the same session shows its own
// control, and when it ends the first one comes back if it is still pending.
//
// `withHumanControlHidden` lets a capture path hide the control for one
// capture; overlapping captures share one hide. The control's answer path is
// `__browx` in the same world; nothing here answers anything. Each answer
// carries the prompt's random token, and `vouches` is how the bridge tells a
// control click (`via: "control"`) from a DevTools call.
//
// `countdown` is the control's detection listener: when detection would end
// the drawn prompt, the page shows a 3 s countdown with Not yet, and the Not
// yet click (held to the same checks as every button) reaches `veto`.

import { randomInt } from "node:crypto";
import type { CDPSession, Page } from "playwright-core";
import { HUMAN_CONTROL_BUILD_FN } from "./human-control-build-page.js";
import { HUMAN_CONTROL_COUNTDOWN_FN } from "./human-control-countdown-page.js";
import { HUMAN_CONTROL_GUARD_FN } from "./human-control-guard-page.js";
import { HUMAN_CONTROL_FN, HUMAN_CONTROL_HOST_FN } from "./human-control-page.js";
import type { HumanControlOp, HumanControlSpec, HumanControlState } from "./human-control-types.js";
import {
  noteTagHidden,
  noteTagShown,
  registerShownHost,
  unregisterShownHost,
} from "./human-control-filter.js";
import type { PendingDetection } from "./human-detection.js";
import { log } from "../util/logging.js";

/** The guard, the node builder and the countdown install themselves once per
 *  world; the control runs after them. */
const HELPERS = [HUMAN_CONTROL_GUARD_FN, HUMAN_CONTROL_BUILD_FN, HUMAN_CONTROL_COUNTDOWN_FN]
  .map((fn) => `(${fn.toString()})();`)
  .join(" ");
const CONTROL = HUMAN_CONTROL_FN.toString();
const SOURCE = `function (op, spec) { ${HELPERS} return (${CONTROL})(op, spec); }`;
const BOOT = `${HELPERS} (${CONTROL})("boot");`;
const HOST = HUMAN_CONTROL_HOST_FN.toString();
const EXTENSION_ORIGIN = /^(chrome|moz|safari-web)-extension:\/\//i;
/** A page that hangs its renderer cannot hold a prompt's result hostage. */
const CALL_MS = 2_000;
const POLL_MS = 500;

const CUE_WORDS = ["maple", "harbor", "copper", "lantern", "meadow", "orbit", "pepper", "quartz"];
const CUE_MARKS = ["🦊", "🌵", "🍋", "🐙", "🌙", "🎈", "🧭", "🪁"];

/** A short phrase for one session that the page cannot read: printed on stderr
 *  with each prompt and shown inside the closed root, so a person can tell the
 *  real control from a page's copy of it. */
function sessionCue(): string {
  const word = CUE_WORDS[randomInt(0, CUE_WORDS.length)]!;
  const mark = CUE_MARKS[randomInt(0, CUE_MARKS.length)]!;
  return `${word} ${mark} ${randomInt(10, 100)}`;
}

interface ContextCreated {
  context: {
    id: number;
    name: string;
    origin?: string;
    auxData?: { type?: string; frameId?: string };
  };
}

interface Watched {
  cdp: CDPSession;
  mainFrame?: string;
  /** Context id to frame id, for this world only. */
  contexts: Map<number, string | undefined>;
  /** Context id to the backend node id and tag of the host drawn there. */
  hosts: Map<number, { backendNodeId: number; tag: string }>;
  scriptIdentifier?: string;
  detached: boolean;
  onContextCreated: (ev: ContextCreated) => void;
  onContextDestroyed: (ev: { executionContextId: number }) => void;
  onContextsCleared: () => void;
  onFrameNavigated: (ev: { frame: { id: string; parentId?: string } }) => void;
  onClose: () => void;
}

/** What `show` returns: the one way to take that prompt's control down. */
export interface ShownControl {
  hide(): Promise<void>;
}

interface EventRemover {
  off?: (event: string, listener: (...args: never[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: never[]) => void) => unknown;
}

function detachListener(
  emitter: EventRemover,
  event: string,
  listener: (...args: never[]) => void,
): void {
  if (typeof emitter.off === "function") emitter.off(event, listener);
  else if (typeof emitter.removeListener === "function") emitter.removeListener(event, listener);
}

const shownOn = new WeakMap<Page, HumanControl>();
const hiddenFor = new WeakMap<Page, number>();
const suspending = new WeakMap<Page, Promise<void>>();

/** Run `capture` on `page` with the control hidden, when one is shown there.
 *  Overlapping captures share the hide; the last one to finish resumes it. */
export async function withHumanControlHidden<T>(
  page: Page,
  capture: (page: Page) => Promise<T>,
): Promise<T> {
  const control = shownOn.get(page);
  if (!control) return capture(page);
  const holders = hiddenFor.get(page) ?? 0;
  hiddenFor.set(page, holders + 1);
  let suspendPromise: Promise<void>;
  if (holders === 0) {
    suspendPromise = control.run(page, "suspend");
    suspending.set(page, suspendPromise);
    suspendPromise.then(
      () => {
        if (suspending.get(page) === suspendPromise) suspending.delete(page);
      },
      () => {
        if (suspending.get(page) === suspendPromise) suspending.delete(page);
      },
    );
  } else {
    suspendPromise = suspending.get(page) ?? Promise.resolve();
  }
  try {
    await suspendPromise;
    return await capture(page);
  } finally {
    const left = (hiddenFor.get(page) ?? 1) - 1;
    hiddenFor.set(page, Math.max(0, left));
    if (left <= 0) {
      if (suspending.get(page) === suspendPromise) suspending.delete(page);
      await control.run(page, "resume");
    }
  }
}

function bounded<T>(p: Promise<T>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), CALL_MS);
  });
  return Promise.race([p.catch(() => undefined), late]).finally(() => clearTimeout(timer));
}

export class HumanControl {
  private readonly pages = new Map<Page, Watched>();
  private readonly stack: HumanControlSpec[] = [];
  private readonly gaveUp = new Set<string>();
  private poller: NodeJS.Timeout | null = null;
  private polling = false;
  /** Each prompt whose detection countdown is showing: its Not yet, and when
   *  the countdown ends, so a document drawn mid-countdown shows the rest. */
  private readonly countdowns = new Map<string, { veto: () => void; endsAt: number }>();
  /** This session's check phrase. */
  readonly cue = sessionCue();

  constructor(private readonly world: string) {}

  private get spec(): HumanControlSpec | undefined {
    return this.stack[this.stack.length - 1];
  }

  /** Start tracking `page`. Call before `Runtime.enable` on `cdp`. */
  watch(page: Page, cdp: CDPSession): void {
    if (this.pages.has(page)) return;
    const w: Watched = {
      cdp,
      contexts: new Map(),
      hosts: new Map(),
      detached: false,
      onContextCreated: (ev: ContextCreated) => this.onContext(w, ev),
      onContextDestroyed: (ev: { executionContextId: number }) => {
        w.contexts.delete(ev.executionContextId);
        this.forgetHost(w, ev.executionContextId);
      },
      onContextsCleared: () => {
        w.contexts.clear();
        for (const id of [...w.hosts.keys()]) this.forgetHost(w, id);
      },
      onFrameNavigated: (ev: { frame: { id: string; parentId?: string } }) => {
        if (!ev.frame.parentId) w.mainFrame = ev.frame.id;
      },
      onClose: () => this.detachWatched(page, w),
    };
    this.pages.set(page, w);
    cdp.on("Runtime.executionContextCreated", w.onContextCreated);
    cdp.on("Runtime.executionContextDestroyed", w.onContextDestroyed);
    cdp.on("Runtime.executionContextsCleared", w.onContextsCleared);
    cdp.on("Page.frameNavigated", w.onFrameNavigated);
    page.on("close", w.onClose);
    cdp
      .send("Page.addScriptToEvaluateOnNewDocument", { source: BOOT, worldName: this.world })
      .then((res) => {
        const identifier = (res as { identifier?: string } | undefined)?.identifier;
        if (!identifier) return;
        if (w.detached) {
          void cdp
            .send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
            .catch(() => undefined);
          return;
        }
        w.scriptIdentifier = identifier;
      })
      .catch(() => undefined);
    if (this.spec) shownOn.set(page, this);
  }

  /** Stop tracking `page`. Idempotent; when `cdp` is given, cleans up only if
   *  it matches the session currently watched for `page`. */
  unwatch(page: Page, cdp?: CDPSession): void {
    const w = this.pages.get(page);
    if (!w || (cdp && w.cdp !== cdp)) return;
    this.detachWatched(page, w);
  }

  private detachWatched(page: Page, w: Watched): void {
    if (w.detached) return;
    w.detached = true;
    const cdp = w.cdp as unknown as EventRemover;
    detachListener(cdp, "Runtime.executionContextCreated", w.onContextCreated);
    detachListener(cdp, "Runtime.executionContextDestroyed", w.onContextDestroyed);
    detachListener(cdp, "Runtime.executionContextsCleared", w.onContextsCleared);
    detachListener(cdp, "Page.frameNavigated", w.onFrameNavigated);
    detachListener(page as unknown as EventRemover, "close", w.onClose);
    if (w.scriptIdentifier) {
      const identifier = w.scriptIdentifier;
      w.scriptIdentifier = undefined;
      void w.cdp
        .send("Page.removeScriptToEvaluateOnNewDocument", { identifier })
        .catch(() => undefined);
    }
    for (const id of [...w.hosts.keys()]) this.forgetHost(w, id);
    w.contexts.clear();
    this.pages.delete(page);
    if (shownOn.get(page) === this) shownOn.delete(page);
  }

  /** Draw `spec` on every watched page until the returned `hide` runs. */
  show(spec: HumanControlSpec): ShownControl {
    this.stack.push(spec);
    noteTagShown(spec.tag);
    this.drawAll(spec);
    this.poller ??= setInterval(() => void this.pollAll(), POLL_MS);
    this.poller.unref();
    let done = false;
    return {
      hide: async () => {
        if (done) return;
        done = true;
        const idx = this.stack.indexOf(spec);
        if (idx < 0) return;
        const wasTop = this.spec === spec;
        this.stack.splice(idx, 1);
        noteTagHidden(spec.tag);
        this.gaveUp.delete(spec.ticket);
        if (!wasTop) return;
        const next = this.spec;
        if (next) this.drawAll(next);
        else await this.hideAll();
      },
    };
  }

  /** True when `token` is the one minted for the pending prompt `ticket`: the
   *  answer came from that prompt's control. The bridge sets `via` from it. */
  vouches(token: unknown, ticket: string | null): boolean {
    if (typeof token !== "string" || ticket === null) return false;
    return this.stack.some((s) => s.ticket === ticket && s.token === token);
  }

  /** Show `pending`'s countdown when its prompt's control is drawn. True when
   *  it is, so the bridge holds the detection for the countdown. False (the
   *  control gave up, or nothing is drawn) lets the wait end at once. */
  countdown(pending: PendingDetection): boolean {
    const spec = this.spec;
    if (!spec || spec.ticket !== pending.ticket || this.gaveUp.has(spec.ticket)) return false;
    if (![...this.pages.values()].some((w) => w.hosts.size > 0)) return false;
    const shown = { ...spec, countdownMs: pending.countdownMs };
    const endsAt = Date.now() + pending.countdownMs;
    const entry = { veto: () => pending.veto(), endsAt };
    this.countdowns.set(spec.ticket, entry);
    this.runAll("countdown", shown);
    void pending.outcome.then(() => {
      if (this.countdowns.get(pending.ticket) !== entry) return;
      this.countdowns.delete(pending.ticket);
      this.runAll("countdown-end", shown);
    });
    return true;
  }

  /** Not yet from the control. The bridge calls it only for a signal the
   *  control vouched for; nothing happens when no countdown is showing. */
  veto(ticket: string): void {
    this.countdowns.get(ticket)?.veto();
  }

  /** After a draw: a countdown still running for `spec` goes on in the new
   *  document (a navigation or a popup mid-countdown) with the time left. */
  private replayCountdown(w: Watched, id: number, spec: HumanControlSpec): void {
    const running = this.countdowns.get(spec.ticket);
    const left = running ? running.endsAt - Date.now() : 0;
    if (left > 0) void this.call(w, id, "countdown", { ...spec, countdownMs: left });
  }

  private runAll(op: HumanControlOp, spec: HumanControlSpec): void {
    for (const w of this.pages.values()) {
      for (const id of this.topContexts(w)) void this.call(w, id, op, spec);
    }
  }

  /** Run a control op in every top-frame context of `page`. */
  async run(page: Page, op: HumanControlOp): Promise<void> {
    const w = this.pages.get(page);
    if (!w) return;
    await Promise.all(this.topContexts(w).map((id) => this.call(w, id, op)));
  }

  /** Take the control down everywhere, then forget every page. The bridge
   *  calls this when it detaches, so a tab that outlives the session (an
   *  attached one) does not keep a panel. */
  async dispose(): Promise<void> {
    for (const s of this.stack) noteTagHidden(s.tag);
    this.stack.length = 0;
    this.gaveUp.clear();
    this.countdowns.clear();
    await this.hideAll();
    for (const [page, w] of [...this.pages]) this.detachWatched(page, w);
    this.pages.clear();
  }

  private onContext(w: Watched, ev: ContextCreated): void {
    const c = ev.context;
    if (c.name !== this.world || c.auxData?.type !== "isolated") return;
    if (EXTENSION_ORIGIN.test(c.origin ?? "")) return;
    w.contexts.set(c.id, c.auxData.frameId);
    if (!this.isTop(w, c.id)) return;
    const spec = this.spec;
    if (spec && !this.gaveUp.has(spec.ticket)) void this.draw(w, c.id, spec);
    else void this.call(w, c.id, "boot");
  }

  private isTop(w: Watched, id: number): boolean {
    const frame = w.contexts.get(id);
    return !w.mainFrame || frame === undefined || frame === w.mainFrame;
  }

  private topContexts(w: Watched): number[] {
    return [...w.contexts.keys()].filter((id) => this.isTop(w, id));
  }

  private drawAll(spec: HumanControlSpec): void {
    if (this.gaveUp.has(spec.ticket)) return;
    for (const [page, w] of this.pages) {
      shownOn.set(page, this);
      for (const id of this.topContexts(w)) void this.draw(w, id, spec);
    }
  }

  /** Draw in one context, then register the host's node identity. */
  private async draw(w: Watched, id: number, spec: HumanControlSpec): Promise<void> {
    const stillActive = () =>
      !w.detached && this.spec === spec && !this.gaveUp.has(spec.ticket) && w.contexts.has(id);
    if (!stillActive()) return;
    const state = await this.call(w, id, "show", spec);
    if (!state?.shown || !stillActive()) return;
    this.replayCountdown(w, id, spec);
    const res = await bounded(
      w.cdp.send("Runtime.callFunctionOn", { functionDeclaration: HOST, executionContextId: id }),
    );
    const objectId = res?.result?.objectId;
    if (!objectId) return;
    if (!stillActive()) {
      void w.cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
      return;
    }
    const desc = await bounded(w.cdp.send("DOM.describeNode", { objectId }));
    void w.cdp.send("Runtime.releaseObject", { objectId }).catch(() => undefined);
    if (!stillActive()) return;
    const node = desc?.node as { backendNodeId?: number; localName?: string } | undefined;
    if (node?.backendNodeId === undefined || node.localName !== spec.tag) return;
    this.forgetHost(w, id);
    w.hosts.set(id, { backendNodeId: node.backendNodeId, tag: spec.tag });
    registerShownHost(node.backendNodeId, spec.tag);
  }

  private forgetHost(w: Watched, id: number): void {
    const host = w.hosts.get(id);
    if (!host) return;
    w.hosts.delete(id);
    unregisterShownHost(host.backendNodeId, host.tag);
  }

  private async hideAll(): Promise<void> {
    if (this.poller) clearInterval(this.poller);
    this.poller = null;
    const calls: Array<Promise<HumanControlState | undefined>> = [];
    for (const [page, w] of this.pages) {
      if (shownOn.get(page) === this) shownOn.delete(page);
      for (const id of [...w.hosts.keys()]) this.forgetHost(w, id);
      for (const id of this.topContexts(w)) calls.push(this.call(w, id, "hide"));
    }
    await Promise.all(calls);
  }

  /** Look for a control that gave up. Its prompt is not drawn again, and the
   *  person is told on stderr to answer from DevTools. */
  private async pollAll(): Promise<void> {
    if (this.polling) return;
    const spec = this.spec;
    if (!spec || this.gaveUp.has(spec.ticket)) return;
    this.polling = true;
    try {
      for (const w of this.pages.values()) {
        for (const id of this.topContexts(w)) {
          const state = await this.call(w, id, "state");
          if (this.spec !== spec) return;
          if (!state?.gaveUp || this.gaveUp.has(spec.ticket)) continue;
          if (w.hosts.get(id)?.tag === spec.tag) this.forgetHost(w, id);
          this.gaveUp.add(spec.ticket);
          log.warn(
            `await_human: the page kept tampering with the in-page control, so it is hidden for ` +
              `this prompt. Answer in DevTools: select "${this.world}" and call __browx with ticket "${spec.ticket}".`,
          );
        }
      }
    } finally {
      this.polling = false;
    }
  }

  private async call(
    w: Watched,
    id: number,
    op: HumanControlOp,
    spec?: HumanControlSpec,
  ): Promise<HumanControlState | undefined> {
    const args = spec ? [{ value: op }, { value: spec }] : [{ value: op }];
    const res = await bounded(
      w.cdp.send("Runtime.callFunctionOn", {
        functionDeclaration: SOURCE,
        executionContextId: id,
        arguments: args,
        returnByValue: true,
      }),
    );
    const state = res?.result?.value as HumanControlState | undefined;
    if (state && !state.top) w.contexts.delete(id);
    return state;
  }
}
