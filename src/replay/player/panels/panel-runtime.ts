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
        const raw = Object.prototype.hasOwnProperty.call(data.events, type)
          ? data.events[type]
          : undefined;
        const bucket = Array.isArray(raw) ? raw : [];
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
