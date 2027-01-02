// Session-scoped desktop accessibility tree and window capture reader (RFC 0016).
//
// Mirrors `NativeScreen`: reads use a short TTL so back-to-back reads inside one
// tool call share one helper round-trip, while element resolution always passes
// `DESKTOP_ACTION_MAX_AGE_MS` (0) so every ref re-resolves against a fresh tree.

import {
  DesktopError,
  DESKTOP_EXTRA_CODES,
  effectiveTreeBudget,
  lockableWindowId,
  treeCeilingFrom,
  type DesktopCapture,
  type DesktopNode,
  type DesktopPlatform,
  type DesktopSessionHandle,
  type DesktopToggleGapSample,
  type DesktopTree,
  type DesktopTreeBudget,
  type DesktopWindow,
  type DesktopWindowLock,
} from "../engine/index.js";
import { log } from "../util/logging.js";
import { pngDimensions } from "../util/png-dimensions.js";
import type { A11yNode } from "./a11y-types.js";
import { composeDesktopTree } from "./desktop-hierarchy.js";
import type { NativeRefRecipe } from "./native-hierarchy.js";
import type { RefRegistry } from "./refs.js";

/** Re-resolution reads always skip the cache. */
export const DESKTOP_ACTION_MAX_AGE_MS = 0;

/** Short read-side cache to avoid duplicate helper walks within one tool call. */
export const DESKTOP_READ_MAX_AGE_MS = 250;

/** Screenshot pixels per screen coordinate, per axis. */
export interface PixelScale {
  x: number;
  y: number;
}

export const UNSCALED: PixelScale = { x: 1, y: 1 };

export interface DesktopScreenView {
  root: A11yNode;
  recipes: Map<string, NativeRefRecipe>;
  rawNodes: Map<string, DesktopNode>;
  indexPaths: Map<string, number[]>;
  tree: DesktopTree;
  window: DesktopWindow;
  at: number;
}

/** Pick the active window of the target app: focused first, then on-screen, then first. */
export function pickTargetWindow(
  windows: readonly DesktopWindow[],
  identity: string,
): DesktopWindow {
  const chosen =
    windows.find((w) => w.focused && !w.minimized) ??
    windows.find((w) => w.onScreen && !w.minimized) ??
    windows[0];
  if (!chosen) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowNotFound,
      `the helper read the window list of "${identity}" and it is empty: the app has no open ` +
        "window. Open a window in the target app and retry. A window list the helper cannot " +
        `read refuses with ${DESKTOP_EXTRA_CODES.axError} instead, naming the Accessibility error.`,
    );
  }
  return chosen;
}

/**
 * The session's own window (RFC 0016 G5 window lock). With no grant yet, the
 * first pick (`pickTargetWindow`) becomes the grant when its id names exactly
 * one OS window. With a grant, only that
 * window answers: the session never follows the focus to another window of the
 * app, so input cannot drift into a window the person is using. A granted
 * window that has closed refuses until `desktop_window_focus` grants another.
 */
export function lockedTargetWindow(
  windows: readonly DesktopWindow[],
  lock: DesktopWindowLock,
  identity: string,
  platform: DesktopPlatform,
): DesktopWindow {
  const granted = lock.windowId;
  if (granted === undefined) {
    const chosen = pickTargetWindow(windows, identity);
    // A window that cannot be confirmed is read but never granted; input to it
    // refuses in the action guard.
    if (lockableWindowId(platform, chosen.windowId)) lock.grant(chosen.windowId);
    return chosen;
  }
  const win = windows.find((w) => w.windowId === granted);
  if (!win) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.windowNotFound,
      `this session's window (${granted}) of "${identity}" is no longer open. Call ` +
        "`desktop_window_list`, then `desktop_window_focus` to grant the session another window.",
    );
  }
  return win;
}

export class DesktopScreen {
  private last: DesktopScreenView | undefined;
  private lastPruned: boolean | undefined;
  private inFlight: Promise<DesktopScreenView> | undefined;
  /** The toggle gap count last logged, so an unchanged count is logged once. */
  private loggedToggleGaps = 0;
  /** Pixels per point of each window's last capture, by window id. */
  private readonly scales = new Map<string, PixelScale>();

  constructor(
    private readonly handle: DesktopSessionHandle,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly now: () => number = () => Date.now(),
  ) {}

  get platform(): DesktopPlatform {
    return this.handle.platform;
  }

  /** Effective tree budget using internal defaults (scope: "window", includeHidden: false). */
  budget(): DesktopTreeBudget {
    return effectiveTreeBudget(treeCeilingFrom(this.env));
  }

  /** Resolve the session's locked window (granted on first use). */
  async targetWindow(): Promise<DesktopWindow> {
    const windows = await this.handle.driver.windows(this.handle.target.pid);
    return lockedTargetWindow(
      windows,
      this.handle.windowLock,
      this.handle.target.identity,
      this.handle.platform,
    );
  }

  /** Return the most recently read view without issuing a helper call. */
  peek(): DesktopScreenView | undefined {
    return this.last;
  }

  /** Read and compose the target window's accessibility tree. */
  async read(
    refs: RefRegistry,
    opts: { maxAgeMs?: number; prune?: boolean } = {},
  ): Promise<DesktopScreenView> {
    const maxAge = opts.maxAgeMs ?? DESKTOP_READ_MAX_AGE_MS;
    const prune = opts.prune ?? false;
    const cached = this.last;
    if (cached && maxAge > 0 && this.lastPruned === prune && this.now() - cached.at <= maxAge) {
      return cached;
    }
    if (this.inFlight && this.lastPruned === prune) return this.inFlight;
    this.lastPruned = prune;
    this.inFlight = this.fetchAndCompose(refs, prune).finally(() => {
      this.inFlight = undefined;
    });
    return this.inFlight;
  }

  private async fetchAndCompose(refs: RefRegistry, prune: boolean): Promise<DesktopScreenView> {
    const window = await this.targetWindow();
    const tree = await this.handle.driver.tree(
      this.handle.target.pid,
      window.windowId,
      this.budget(),
    );
    this.logToggleGaps(tree);
    const composed = composeDesktopTree(this.handle.platform, tree.root, refs, {
      frameId: window.windowId,
      prune,
      truncated: tree.truncated !== undefined,
    });
    const view: DesktopScreenView = {
      root: composed.root,
      recipes: composed.recipes,
      rawNodes: composed.rawNodes,
      indexPaths: composed.indexPaths,
      tree,
      window,
      at: this.now(),
    };
    this.last = view;
    return view;
  }

  /** The helper's own stderr is not kept when LaunchServices starts it, so the
   *  daemon writes the toggles that gave no checked state to its log: the
   *  count and, for the first few, each read's AXError name and value type,
   *  then whether the toggle has a role description, its attribute names and
   *  its number or boolean attributes. The helper sends no title and no string
   *  value here, and `toggleGapLogSamples` keeps it that way. */
  private logToggleGaps(tree: DesktopTree): void {
    const count = tree.toggleGaps?.count ?? 0;
    if (count === this.loggedToggleGaps) return;
    this.loggedToggleGaps = count;
    if (count === 0) return;
    log.info("desktop: check boxes or toggles without a checked state", {
      app: this.handle.target.identity,
      count,
      samples: toggleGapLogSamples(tree.toggleGaps?.samples ?? []),
    });
  }

  /** Capture the target window as PNG along with its window metadata. */
  async captureWindow(): Promise<{ capture: DesktopCapture; window: DesktopWindow }> {
    const window = await this.targetWindow();
    const capture = await this.handle.driver.captureWindow(window.windowId);
    this.scales.set(window.windowId, captureScale(capture.png, window));
    return { capture, window };
  }

  /** Pixels per screen coordinate for `window`: element boxes are reported, and
   *  `coords` read, in the pixels of its screenshot. Only macOS measures in points.
   *  The last capture answers, so a pixel read off it stays right after the window
   *  moves to another display. With none yet, one is taken and dropped. When that
   *  fails there is no screenshot to match, and 1:1 holds until one succeeds. */
  async pixelScale(window: DesktopWindow): Promise<PixelScale> {
    if (this.handle.platform !== "macos") return UNSCALED;
    const known = this.scales.get(window.windowId);
    if (known) return known;
    let scale = UNSCALED;
    try {
      const capture = await this.handle.driver.captureWindow(window.windowId);
      scale = captureScale(capture.png, window);
    } catch (err) {
      log.info("desktop: no window capture to measure the pixel scale, using 1:1", {
        app: this.handle.target.identity,
        reason: err instanceof DesktopError ? err.code : "capture-failed",
      });
    }
    this.scales.set(window.windowId, scale);
    return scale;
  }
}

function captureScale(png: Buffer, window: DesktopWindow): PixelScale {
  const { width, height } = window.frame;
  const size = pngDimensions(png);
  if (!size || !(width > 0) || !(height > 0)) return UNSCALED;
  return { x: size.width / width, y: size.height / height };
}

/** The toggle gap samples as the daemon logs them: the known fields only, and
 *  a scalar's value only when it is a boolean or a finite number. */
export function toggleGapLogSamples(samples: DesktopToggleGapSample[]): DesktopToggleGapSample[] {
  return samples.map((sample) => {
    const out: DesktopToggleGapSample = {
      role: sample.role,
      ...(sample.subrole !== undefined ? { subrole: sample.subrole } : {}),
      reads: sample.reads.map(({ attribute, call, error, valueType }) => ({
        attribute,
        call,
        error,
        valueType,
      })),
    };
    if (typeof sample.hasRoleDescription === "boolean") {
      out.hasRoleDescription = sample.hasRoleDescription;
    }
    if (sample.attributes) out.attributes = sample.attributes.map(String);
    if (sample.scalars) {
      out.scalars = sample.scalars.map(({ attribute, type, value }) =>
        typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))
          ? { attribute, type, value }
          : { attribute, type },
      );
    }
    return out;
  });
}
