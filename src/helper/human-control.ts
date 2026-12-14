// Server side of the in-page `await_human` control (RFC 0029, pillar 1).
//
// One per bridge, drawing in the bridge's isolated world. The bridge hands it
// each page's CDP session as the page is wired (`watch`), before
// `Runtime.enable`, so it sees every context of that world from the first one.
// It registers `HUMAN_CONTROL_FN` at document start in that world, so the
// control's window capture listeners are in place before any page script runs,
// and keeps the world's top-frame contexts. While a prompt is pending it draws
// the control into each of them and into every new one, which is how the
// control survives navigations, redirects and popups. The page side refuses to
// draw outside the top frame.
//
// Prompts stack: a second `await_human` on the same session shows its own
// control, and when it ends the first one comes back if it is still pending.
//
// `withHumanControlHidden` lets a capture path hide the control for one
// screenshot. The control's answer path is `__browx` in the same world; nothing
// here answers anything.

import type { CDPSession, Page } from "playwright-core";
import {
  HUMAN_CONTROL_FN,
  type HumanControlOp,
  type HumanControlSpec,
  type HumanControlState,
} from "./human-control-page.js";
import { noteControlShown } from "./human-control-filter.js";
import { log } from "../util/logging.js";

const SOURCE = HUMAN_CONTROL_FN.toString();
const BOOT = `(${SOURCE})("boot");`;
const EXTENSION_ORIGIN = /^(chrome|moz|safari-web)-extension:\/\//i;
/** A page that hangs its renderer cannot hold a prompt's result hostage. */
const CALL_MS = 2_000;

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
}

/** What `show` returns: the one way to take that prompt's control down. */
export interface ShownControl {
  hide(): Promise<void>;
}

const shownOn = new WeakMap<Page, HumanControl>();

/** Run `capture` on `page` with the control hidden, when one is shown there. */
export async function withHumanControlHidden<T>(
  page: Page,
  capture: (page: Page) => Promise<T>,
): Promise<T> {
  const control = shownOn.get(page);
  if (!control) return capture(page);
  await control.run(page, "suspend");
  try {
    return await capture(page);
  } finally {
    await control.run(page, "resume");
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

  constructor(private readonly world: string) {}

  private get spec(): HumanControlSpec | undefined {
    return this.stack[this.stack.length - 1];
  }

  /** Start tracking `page`. Call before `Runtime.enable` on `cdp`. */
  watch(page: Page, cdp: CDPSession): void {
    if (this.pages.has(page)) return;
    const w: Watched = { cdp, contexts: new Map() };
    this.pages.set(page, w);
    cdp.on("Runtime.executionContextCreated", (ev: ContextCreated) => this.onContext(w, ev));
    cdp.on("Runtime.executionContextDestroyed", (ev: { executionContextId: number }) => {
      w.contexts.delete(ev.executionContextId);
    });
    cdp.on("Runtime.executionContextsCleared", () => w.contexts.clear());
    cdp.on("Page.frameNavigated", (ev: { frame: { id: string; parentId?: string } }) => {
      if (!ev.frame.parentId) w.mainFrame = ev.frame.id;
    });
    page.on("close", () => {
      this.pages.delete(page);
      shownOn.delete(page);
    });
    cdp
      .send("Page.addScriptToEvaluateOnNewDocument", { source: BOOT, worldName: this.world })
      .catch(() => undefined);
    if (this.spec) shownOn.set(page, this);
  }

  /** Draw `spec` on every watched page until the returned `hide` runs. */
  show(spec: HumanControlSpec): ShownControl {
    this.stack.push(spec);
    noteControlShown(1);
    this.drawAll(spec);
    let done = false;
    return {
      hide: async () => {
        if (done) return;
        done = true;
        noteControlShown(-1);
        const wasTop = this.spec === spec;
        this.stack.splice(this.stack.indexOf(spec), 1);
        if (!wasTop) return;
        const next = this.spec;
        if (next) this.drawAll(next);
        else await this.hideAll();
      },
    };
  }

  /** Run a control op in every top-frame context of `page`. */
  async run(page: Page, op: HumanControlOp): Promise<void> {
    const w = this.pages.get(page);
    if (!w) return;
    await Promise.all(this.topContexts(w).map((id) => this.call(w, id, op)));
  }

  /** Forget every page. The bridge calls this when it detaches. */
  dispose(): void {
    this.pages.clear();
    this.stack.length = 0;
  }

  private onContext(w: Watched, ev: ContextCreated): void {
    const c = ev.context;
    if (c.name !== this.world || c.auxData?.type !== "isolated") return;
    if (EXTENSION_ORIGIN.test(c.origin ?? "")) return;
    w.contexts.set(c.id, c.auxData.frameId);
    const spec = this.spec;
    if (!this.isTop(w, c.id)) return;
    void this.call(w, c.id, spec ? "show" : "boot", spec);
  }

  private isTop(w: Watched, id: number): boolean {
    const frame = w.contexts.get(id);
    return !w.mainFrame || frame === undefined || frame === w.mainFrame;
  }

  private topContexts(w: Watched): number[] {
    return [...w.contexts.keys()].filter((id) => this.isTop(w, id));
  }

  private drawAll(spec: HumanControlSpec): void {
    for (const [page, w] of this.pages) {
      shownOn.set(page, this);
      for (const id of this.topContexts(w)) void this.call(w, id, "show", spec);
    }
  }

  private async hideAll(): Promise<void> {
    const calls: Array<Promise<HumanControlState | undefined>> = [];
    for (const [page, w] of this.pages) {
      shownOn.delete(page);
      for (const id of this.topContexts(w)) calls.push(this.call(w, id, "hide"));
    }
    const states = await Promise.all(calls);
    if (states.some((s) => s?.gaveUp)) {
      log.warn("human-control: a page removed the control 20 times in 10 s, so it stayed down");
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
