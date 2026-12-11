/// <reference lib="dom" />
// The script that runs INSIDE a sandboxed panel frame (RFC 0007 phase 4).
//
// It is the only code that shares a document with a third-party panel script,
// and it is the whole of the surface the panel sees: a global `registerPanel`
// and, once the host answers, an `api` with the events the manifest declared.
// The host (`./sandbox-panel.ts`) never executes panel code and the panel never
// holds a reference to the host, so this file talks to the parent over
// `postMessage` and nothing else.
//
// `panelRuntime` is a real function so it type-checks and unit-tests like any
// other code, and `./panel-sandbox.ts` embeds its source text into the frame
// document with `Function.prototype.toString`. That only works for a function
// with no free variables, so everything it needs is a parameter, a global of
// the frame, or declared inside it. Do not reference a module-level binding
// from here: the bundler renames them and the embedded copy would not find them.

export interface PanelRuntimeConfig {
  /** The message envelope version the host speaks. A message without it is
   *  ignored. */
  channel: number;
  /** The manifest declared `seek-on-select`: a click on `[data-t]` and
   *  `api.seekTo` move the playhead. */
  seek: boolean;
  /** The manifest declared `playhead-marker`: `api.onSeek` is delivered. */
  marker: boolean;
}

export function panelRuntime(config: PanelRuntimeConfig): void {
  const channel = config.channel;
  const parentWindow = window.parent;
  const post = (message: Record<string, unknown>): void => {
    // The frame has an opaque origin and so does a file:// parent, which leaves
    // no origin to name. The message carries a request to the host, never data
    // the host does not already hold.
    parentWindow.postMessage({ browxPanel: channel, ...message }, "*");
  };
  const describe = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  const fail = (what: string, err: unknown): void => {
    post({ kind: "error", what, message: describe(err) });
  };

  // Hardening that runs before any panel code. The policy on this document
  // cannot cover every route out of a page (WebRTC ICE and STUN traffic, and
  // DNS or TCP preconnect from a `<link>`, need no user action and no CSP
  // directive governs them), so the runtime takes away what a panel would reach
  // for: the constructors and the beacon, and the elements that start a hint or
  // a nested realm. This slows a hostile panel down. It does not stop one: a
  // script that finds a route nobody listed, or a browser bug, gets past it.
  // The control that holds is the reviewer's consent before the panel runs.
  const unavailable = (name: string) =>
    function (): never {
      throw new TypeError(`${name} is not available to a replay panel`);
    };
  const ownerOf = (start: object | null, key: string): object | null => {
    let node = start;
    while (node !== null && !Object.prototype.hasOwnProperty.call(node, key)) {
      node = Object.getPrototypeOf(node) as object | null;
    }
    return node;
  };
  const replace = (target: object | null, key: string, value: unknown): void => {
    if (target === null) return;
    try {
      Object.defineProperty(target, key, { configurable: false, writable: false, value });
    } catch {
      /* already non-configurable: the original stays */
    }
  };
  for (const name of [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "RTCDataChannel",
    "WebTransport",
    "EventSource",
    "WebSocket",
    "Worker",
    "SharedWorker",
  ]) {
    try {
      delete (window as unknown as Record<string, unknown>)[name];
    } catch {
      /* not configurable here */
    }
    replace(window, name, unavailable(name));
  }
  const nav: object | null = typeof navigator === "object" ? navigator : null;
  const noBeacon = (): boolean => false;
  replace(nav, "sendBeacon", noBeacon);
  replace(ownerOf(nav, "sendBeacon"), "sendBeacon", noBeacon);
  const blockedTags = new Set(["link", "iframe", "frame", "frameset", "object", "embed", "base"]);
  for (const key of ["createElement", "createElementNS"]) {
    const owner = ownerOf(typeof document === "object" ? document : null, key);
    const original = owner === null ? undefined : (owner as Record<string, unknown>)[key];
    if (typeof original !== "function") continue;
    replace(owner, key, function (this: unknown, ...args: unknown[]): unknown {
      const tag = String(args[args.length - 1]).toLowerCase();
      if (blockedTags.has(tag)) throw new TypeError(`<${tag}> is not available to a replay panel`);
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    });
  }
  if (typeof MutationObserver === "function") {
    // Markup assigned through innerHTML or insertAdjacentHTML skips
    // createElement, so added nodes are checked too. This runs after the
    // insertion, so it is a second line.
    const unwanted = "link,iframe,frame,frameset,object,embed,base,meta[http-equiv]";
    new MutationObserver((records) => {
      for (const record of records) {
        for (const added of Array.from(record.addedNodes)) {
          if (!(added instanceof Element)) continue;
          if (added.matches(unwanted)) added.remove();
          for (const inner of Array.from(added.querySelectorAll(unwanted))) inner.remove();
        }
      }
    }).observe(document, { childList: true, subtree: true });
  }

  interface PanelDefinition {
    mount?: (root: HTMLElement, api: Record<string, unknown>) => void;
  }
  let definition: PanelDefinition | undefined;
  let registered = false;
  let mounted = false;
  let playhead = 0;
  const listeners: Array<(t: number) => void> = [];

  Object.defineProperty(window, "registerPanel", {
    configurable: false,
    writable: false,
    value: (def: PanelDefinition): void => {
      // The first call wins. A script that registers twice is a bug, and the
      // second call must not be able to replace what the host already mounted.
      if (registered) return;
      registered = true;
      definition = def;
    },
  });

  window.addEventListener("error", (ev: ErrorEvent) => {
    fail("run", ev.error ?? ev.message);
  });
  window.addEventListener("unhandledrejection", (ev: PromiseRejectionEvent) => {
    fail("run", ev.reason);
  });

  const refuse = (extensionPoint: string) => (): never => {
    throw new Error(`this panel did not declare the ${extensionPoint} extension point`);
  };

  const mountPanel = (data: {
    events: Record<string, unknown[]>;
    duration: number;
    tier?: string;
  }): void => {
    const root = document.getElementById("root");
    if (!root) {
      fail("open", "the frame has no root element");
      return;
    }
    if (typeof definition?.mount !== "function") {
      fail("open", "the script did not call registerPanel with a mount function");
      return;
    }
    const api: Record<string, unknown> = {
      duration: data.duration,
      tier: data.tier,
      playhead: (): number => playhead,
      events: (type: string, range?: { from?: number; to?: number }): unknown[] => {
        const bucket = data.events[type] ?? [];
        if (!range) return bucket.slice();
        const from = range.from ?? Number.NEGATIVE_INFINITY;
        const to = range.to ?? Number.POSITIVE_INFINITY;
        return bucket.filter((e) => {
          const t = (e as { t?: unknown }).t;
          return typeof t === "number" && t >= from && t <= to;
        });
      },
      onSeek: config.marker
        ? (handler: (t: number) => void): void => {
            if (typeof handler === "function") listeners.push(handler);
          }
        : refuse("playhead-marker"),
      seekTo: config.seek
        ? (t: number): void => {
            if (Number.isFinite(t)) post({ kind: "seek-to", t });
          }
        : refuse("seek-on-select"),
    };
    try {
      definition.mount(root, Object.freeze(api));
      mounted = true;
    } catch (err) {
      fail("open", err);
    }
  };

  if (config.seek) {
    document.addEventListener("click", (ev: MouseEvent) => {
      const target = ev.target;
      const node = target instanceof Element ? target.closest<HTMLElement>("[data-t]") : null;
      const t = Number(node?.dataset.t);
      if (node && Number.isFinite(t)) post({ kind: "seek-to", t });
    });
  }

  window.addEventListener("message", (ev: MessageEvent) => {
    if (ev.source !== parentWindow) return;
    const data = ev.data as { browxPanel?: unknown; kind?: unknown } & Record<string, unknown>;
    if (typeof data !== "object" || data === null || data.browxPanel !== channel) return;
    if (data.kind === "init" && !mounted) {
      playhead = typeof data.playhead === "number" ? data.playhead : 0;
      mountPanel({
        events: (data.events as Record<string, unknown[]>) ?? {},
        duration: typeof data.duration === "number" ? data.duration : 0,
        ...(typeof data.tier === "string" ? { tier: data.tier } : {}),
      });
    } else if (data.kind === "seek" && typeof data.t === "number") {
      playhead = data.t;
      if (!mounted) return;
      for (const handler of listeners) {
        try {
          handler(playhead);
        } catch (err) {
          fail("render", err);
          return;
        }
      }
    }
  });

  const announce = (): void => post({ kind: "ready" });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", announce);
  else announce();
}
