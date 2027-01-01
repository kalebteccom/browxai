/// <reference lib="dom" />
// Mounts a manifest panel (RFC 0007 phase 4) as a `PanelDef` the panel host
// already knows how to run. The panel's script never executes in the player's
// own document: it runs in a sandboxed frame under the policy built in
// `./panel-sandbox.ts`, and this file is the player-side end of the message
// channel to it.
//
// What crosses the channel, and nothing else:
//   - to the frame: the events of the types the manifest declared, the
//     duration, the capture tier and the playhead. All of it is the masked log
//     the player already holds. It is sent once, when the frame first says it
//     is ready.
//   - from the frame: `ready`, a request to seek (only honoured when the
//     manifest declared `seek-on-select`, and at a bounded rate) and an error to
//     show in the tab.
// A message is accepted only from this panel's own frame window.
//
// Whether the reviewer agreed to run the panel is decided before this module is
// called (`./panel-consent.ts`). Nothing here starts a frame for a panel nobody
// approved.

import type { PanelManifest } from "../../panel-manifest.js";
import type { ReplayEvent } from "../../schema.js";
import { el } from "../dom.js";
import { emptyState } from "./panel-ui.js";
import {
  buildPanelDocument,
  PANEL_CHANNEL,
  PANEL_SANDBOX,
  tierSatisfies,
} from "./panel-sandbox.js";
import type { PanelApi, PanelDef } from "./panel-host.js";

/** An error line from a panel can be long and is its own text. */
const MAX_ERROR_CHARS = 300;

/** The verbs the host puts in "This panel could not ...". A panel chooses the
 *  value it sends, so anything else reads as the generic one. */
const ERROR_VERBS: ReadonlySet<string> = new Set(["open", "render", "run"]);

/** More seek requests than this in a window are dropped. A person scrubbing a
 *  timeline does not come near it, and a loop in a hostile script would
 *  otherwise drive the replay and every other panel flat out. */
export const SEEK_LIMIT = { perWindow: 20, windowMs: 1000 } as const;

export interface SandboxedPanelOptions {
  /** Milliseconds on a monotonic clock. A test passes its own. */
  now?: () => number;
}

interface FrameMessage {
  browxPanel: number;
  kind: string;
  t?: unknown;
  what?: unknown;
  message?: unknown;
}

function asFrameMessage(data: unknown): FrameMessage | undefined {
  if (typeof data !== "object" || data === null) return undefined;
  const msg = data as Partial<FrameMessage>;
  if (msg.browxPanel !== PANEL_CHANNEL || typeof msg.kind !== "string") return undefined;
  return msg as FrameMessage;
}

function trimmed(text: unknown): string {
  const s = typeof text === "string" ? text : "the panel reported an error";
  return s.length > MAX_ERROR_CHARS ? `${s.slice(0, MAX_ERROR_CHARS)}…` : s;
}

function collect(api: PanelApi, types: readonly string[]): Record<string, readonly ReplayEvent[]> {
  const out: Record<string, readonly ReplayEvent[]> = {};
  for (const type of types) out[type] = api.events(type);
  return out;
}

/** The panel is replaced by a message in its own tab. */
function stop(container: HTMLElement, text: string, detail?: string): void {
  container.replaceChildren(emptyState(text, detail));
  container.dataset.failed = "run";
}

/** Mount the frame and return what undoes it: the message listener and the
 *  frame itself. */
function mountFrame(
  manifest: PanelManifest,
  container: HTMLElement,
  api: PanelApi,
  now: () => number,
): () => void {
  const points = new Set<string>(manifest.extensionPoints);
  const frame = el("iframe", "panel-sandbox") as HTMLIFrameElement;
  frame.title = manifest.title;
  frame.setAttribute("sandbox", PANEL_SANDBOX);
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.setAttribute("allow", "");
  frame.dataset.panelFrame = manifest.id;
  frame.srcdoc = buildPanelDocument({ manifest });

  const send = (message: Record<string, unknown>): void => {
    frame.contentWindow?.postMessage({ browxPanel: PANEL_CHANNEL, ...message }, "*");
  };

  let loads = 0;
  let failed = false;
  let initialised = false;
  let windowStart = Number.NEGATIVE_INFINITY;
  let seeks = 0;
  const allowSeek = (): boolean => {
    const t = now();
    if (t - windowStart >= SEEK_LIMIT.windowMs) {
      windowStart = t;
      seeks = 0;
    }
    seeks += 1;
    return seeks <= SEEK_LIMIT.perWindow;
  };

  const onMessage = (ev: MessageEvent): void => {
    if (
      failed ||
      frame.contentWindow === null ||
      ev.source !== frame.contentWindow ||
      ev.origin !== "null"
    ) {
      return;
    }
    const msg = asFrameMessage(ev.data);
    if (!msg) return;
    if (msg.kind === "ready") {
      // The log is copied into the frame once. A panel that announces itself
      // again would otherwise make the player clone every declared event each
      // time.
      if (initialised) return;
      initialised = true;
      send({
        kind: "init",
        events: collect(api, manifest.data.eventTypes),
        duration: api.duration,
        ...(api.tier !== undefined ? { tier: api.tier } : {}),
        playhead: api.playhead(),
      });
      send({ kind: "seek", t: api.playhead() });
    } else if (msg.kind === "seek-to") {
      if (
        points.has("seek-on-select") &&
        typeof msg.t === "number" &&
        Number.isFinite(msg.t) &&
        allowSeek()
      ) {
        api.seekTo(msg.t);
      }
    } else if (msg.kind === "error") {
      const what = typeof msg.what === "string" && ERROR_VERBS.has(msg.what) ? msg.what : "run";
      fail(`This panel could not ${what}.`, trimmed(msg.message));
    }
  };

  const fail = (text: string, detail?: string): void => {
    failed = true;
    window.removeEventListener("message", onMessage);
    stop(container, text, detail);
  };

  frame.addEventListener("load", () => {
    loads += 1;
    // The only load a panel gets is the one this file started. A second one is
    // the frame navigating itself, which the player policy already refuses for
    // a remote URL, though the browser can still look up the host name.
    // Treat any attempt as the panel misbehaving.
    if (loads > 1 && !failed) fail("This panel moved its frame and was stopped.");
  });

  window.addEventListener("message", onMessage);
  if (points.has("playhead-marker")) api.onSeek((t) => send({ kind: "seek", t }));
  container.replaceChildren(frame);
  return () => {
    window.removeEventListener("message", onMessage);
    frame.remove();
  };
}

/** A manifest panel as a `PanelDef`. A panel whose manifest needs a higher
 *  capture tier than the artifact has never starts: its script does not run
 *  over a log that cannot hold what it reads. */
export function sandboxedPanel(
  manifest: PanelManifest,
  options: SandboxedPanelOptions = {},
): PanelDef {
  const now = options.now ?? ((): number => performance.now());
  let undo: (() => void) | undefined;
  return {
    id: manifest.id,
    title: manifest.title,
    eventTypes: manifest.data.eventTypes,
    mount(container, api) {
      container.dataset.sandboxed = "true";
      container.classList.add("panel-sandboxed");
      if (!tierSatisfies(api.tier, manifest.data.minTier)) {
        container.replaceChildren(
          emptyState(
            `Not captured at this tier. This panel reads from the ${manifest.data.minTier} tier up.`,
            `This artifact was captured at the ${api.tier ?? "unknown"} tier.`,
          ),
        );
        return;
      }
      undo = mountFrame(manifest, container, api, now);
    },
    dispose() {
      undo?.();
      undo = undefined;
    },
  };
}
