// The page reads around an action body: opening the window (accessibility tree,
// navigation listener, network tap), the settle wait, and the reads after it.
// Every one of them is bounded by the window's `WindowDeadline`, so a page that
// stops answering costs a warning. Split out of actionresult.ts, which composes
// these and shapes the result.

import type { ActionContext } from "./action-context.js";
import type { A11yNode } from "./a11y.js";
import { capList, RESULT_MAX_NEW_TABS, resultText, resultUrl } from "./actionresult-caps.js";
import { type Region, type RegionDiff, sleep, topLevelRegions } from "./actionresult-shape.js";
import { type ChallengeWatch, watchForChallenge } from "./challenge.js";
import type { WindowNetwork } from "./network-window.js";
import { isOriginAllowed } from "../policy/origin.js";
import { textCutFor } from "../util/frame-cap.js";
import {
  NETWORK_IDLE_MS,
  TAP_CLOSE_MS,
  TAP_OPEN_MS,
  TITLE_READ_MS,
  TREE_READ_MAX_MS,
  type WindowDeadline,
} from "./window-deadline.js";

/** The network slice when there is no CDP tap (off Chromium, where the
 *  Playwright-event network tap is used instead). Matches `NetworkTap.close()`'s
 *  shape so the envelope builder downstream is engine-blind: zero requests, zero
 *  mutations. Frozen so it is never mutated by a downstream consumer. */
const EMPTY_NETWORK: WindowNetwork = Object.freeze({
  summary: { total: 0, byType: {}, failed: 0 },
  requests: [],
  mutations: [],
});

/** Let CDP events and framework reconciliations drain before the post-state is
 *  read: a fixed delay, then a bounded networkidle wait that noisy SPAs never
 *  satisfy — so the wait is best-effort and its expiry is not a failure. */
export async function settleAfterDispatch(ctx: ActionContext, settleMs: number): Promise<void> {
  await sleep(settleMs);
  try {
    await ctx.page.waitForLoadState("networkidle", { timeout: NETWORK_IDLE_MS });
  } catch {
    /* noisy SPAs never idle */
  }
}

/** One accessibility-tree read of the window, with its top-level regions. */
export interface PageState {
  tree: A11yNode | null;
  regions: Map<string, Region>;
  /** The page did not answer in time, so `tree` and `regions` say nothing. */
  timedOut: boolean;
}

/** The warning for a tree read that got no answer in time. The page may be stuck
 *  or only slow, and one missed read does not tell which. */
export function stateUnavailable(when: "before" | "after", treeMs: number): string {
  const name = when === "before" ? "pre-state" : "post-state";
  const empty =
    when === "before" ? "`structure` lists no change" : "`structure` and `snapshotDelta` are empty";
  return (
    `${name} unavailable: the accessibility-tree read ${when} the action got no answer within ` +
    `${treeMs / 1000}s, so ${empty}; \`ok\` is the outcome of the action itself. The page may only be ` +
    `slow or very large: call snapshot() to read it. If that times out, set_config ` +
    `\`actionTimeoutMs\` to ${TREE_READ_MAX_MS}, which gives snapshot and the reads around each ` +
    `action that long`
  );
}

export async function readTree(ctx: ActionContext, window: WindowDeadline): Promise<PageState> {
  const read = await window.read(
    ctx.snapshot.a11yTree(ctx.refs, ctx.testAttributes, textCutFor(ctx.secrets)).catch(() => null),
    window.treeMs,
    "a11y-tree",
  );
  const tree = read.timedOut ? null : read.value;
  return {
    tree,
    regions: tree ? topLevelRegions(tree) : new Map<string, Region>(),
    timedOut: read.timedOut,
  };
}

/** Close the tap and take its slice. A tap that does not close in time leaves
 *  an empty slice and a warning. */
export async function closeTap(
  net: OpenWindow["net"],
  window: WindowDeadline,
  warnings: string[],
): Promise<WindowNetwork> {
  if (!net) return EMPTY_NETWORK;
  const closed = await window.read(net.close(), TAP_CLOSE_MS, "network-tap");
  if (!closed.timedOut) return closed.value;
  warnings.push(
    "network unavailable: the browser did not answer when the action's network capture closed; call network_read for the recent requests",
  );
  return EMPTY_NETWORK;
}

interface OpenWindow {
  urlBefore: string;
  tabsBefore: Set<string>;
  tBefore: number;
  state: PageState;
  net: ReturnType<NonNullable<ActionContext["network"]>["openActionTap"]> | null;
  challenge: ChallengeWatch;
  detach: () => boolean;
}

/** Open the action window: capture pre-state (url / tabs / time / a11y tree +
 *  top-level regions), wire the cross-browser `framenavigated` listener, and open
 *  the per-action network tap from the engine's substrate. `detach()` removes the
 *  listener and reports whether the main frame fully navigated. The order
 *  (pre-tree → listener → tap) is preserved verbatim from the inline version. */
export async function openActionWindow(
  ctx: ActionContext,
  window: WindowDeadline,
  warnings: string[],
): Promise<OpenWindow> {
  const urlBefore = ctx.page.url();
  const tabsBefore = new Set(ctx.pages().map((p) => p.url()));
  const tBefore = Date.now();
  const state = await readTree(ctx, window);
  if (state.timedOut) warnings.push(stateUnavailable("before", window.treeMs));
  // Playwright's `framenavigated` is cross-browser and fires on the same main-frame
  // nav the CDP `Page.frameNavigated` did, so navigation detection works on every
  // engine (the CDP `Page.enable` + raw listener it replaced was Chromium-only).
  let frameNavigatedMain = false;
  const onFrameNav = (frame: import("playwright-core").Frame) => {
    if (frame === ctx.page.mainFrame()) frameNavigatedMain = true;
  };
  ctx.page.on("framenavigated", onFrameNav);
  // The per-action network tap comes from the engine's substrate: chromium → the
  // CDP NetworkTap; firefox/webkit → the Playwright context-event tap. Both emit
  // the same `{summary, requests, mutations}` close shape, so the envelope builder
  // is engine-blind. (`ctx.secrets` was wired into the substrate at session
  // creation; the tap inherits it.)
  const policy = ctx.originPolicy;
  const net = ctx.network
    ? ctx.network.openActionTap(
        policy && policy.allowed.length > 0 ? (url) => !isOriginAllowed(url, policy) : undefined,
      )
    : null;
  const challenge = watchForChallenge(ctx.page, textCutFor(ctx.secrets).mask);
  if (net) {
    const opened = await window.read(net.open(), TAP_OPEN_MS, "network-tap");
    if (opened.timedOut) {
      warnings.push(
        "network capture did not start in time, so `network` may miss requests this action caused",
      );
    }
  }
  return {
    urlBefore,
    tabsBefore,
    tBefore,
    state,
    net,
    challenge,
    detach: () => {
      ctx.page.off("framenavigated", onFrameNav);
      return frameNavigatedMain;
    },
  };
}

/** The tabs that opened in the window. Titles are read at the same time, each
 *  with its own cap: a popup stuck in a loop never answers. */
export async function readNewTabs(p: {
  ctx: ActionContext;
  window: WindowDeadline;
  warnings: string[];
  tabsBefore: Set<string>;
}): Promise<RegionDiff["newTabs"]> {
  const opened = capList(
    p.ctx.pages().filter((page) => !p.tabsBefore.has(page.url())),
    RESULT_MAX_NEW_TABS,
    "structure.newTabs",
    p.warnings,
  );
  const cut = textCutFor(p.ctx.secrets);
  let unread = 0;
  const tabs = await Promise.all(
    opened.map(async (page) => {
      const url = resultUrl(page.url(), p.ctx.secrets);
      const title = await p.window.read(
        page.title().catch(() => ""),
        TITLE_READ_MS,
        "tab-title",
      );
      if (title.timedOut) unread++;
      return { url, title: title.timedOut ? "" : resultText(title.value, cut) };
    }),
  );
  if (unread > 0) {
    p.warnings.push(
      `structure.newTabs: ${unread} new tab(s) did not answer a title read, so their title is empty`,
    );
  }
  return tabs;
}
