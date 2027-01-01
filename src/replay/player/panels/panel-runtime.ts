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
  // cannot cover every route out of a page, so the runtime takes away what a
  // panel would reach for. Two channels leave a page with no user action and no
  // CSP directive governing them: WebRTC ICE and STUN requests, DNS or TCP
  // preconnect from a `<link>`, and the DNS lookup and TCP connect that a
  // refused frame navigation (`location.href`) still starts to its host name. Hash sources in `script-src` and `style-src`
  // have a third route: with no nonce, CSP3 lets a script or stylesheet with a
  // matching `integrity` load from any URL, and the request leaves before the
  // integrity check fails. A panel can read its own hashes out of the policy
  // meta, so the runtime removes every way a script has to set `integrity`, to
  // set a script's `src`, and to turn a string into markup. The policy adds
  // Trusted Types for scripts, which makes Chromium refuse the same sinks.
  //
  // This slows a hostile panel down and does not stop one: a route nobody
  // listed, an engine that does not enforce Trusted Types, or a browser bug,
  // gets past it. The control that holds is the reviewer's consent before the
  // panel runs. If any step here throws, the frame is stopped and the panel
  // script never runs.
  const deny = (what: string): never => {
    throw new TypeError(`${what} is not available to a replay panel`);
  };
  const unavailable = (what: string) =>
    function (): never {
      return deny(what);
    };
  const ownerOf = (start: object | null, key: string): object | null => {
    let node = start;
    while (node !== null && !Object.prototype.hasOwnProperty.call(node, key)) {
      node = Object.getPrototypeOf(node) as object | null;
    }
    return node;
  };
  const read = (target: object | null, key: string): unknown =>
    target === null ? undefined : (target as Record<string, unknown>)[key];
  /** Define a value and check it took. A property that cannot be replaced is a
   *  failure of the hardening, not something to skip. */
  const lock = (target: object | null, key: string, value: unknown): void => {
    if (target === null) return;
    Object.defineProperty(target, key, { configurable: false, writable: false, value });
    if (read(target, key) !== value) throw new Error(`could not replace ${key}`);
  };
  /** Replace a setter with one that throws, keeping the getter. */
  const lockSetter = (proto: object | null, key: string): void => {
    if (proto === null) return;
    const found = Object.getOwnPropertyDescriptor(proto, key);
    if (found === undefined || found.set === undefined) return;
    const getter = read(found, "get");
    Object.defineProperty(proto, key, {
      configurable: false,
      enumerable: found.enumerable === true,
      // The getter is kept as the browser defined it and is called on its own object.
      ...(typeof getter === "function" ? { get: getter as () => unknown } : {}),
      set: unavailable(`setting ${key}`),
    });
  };
  const lockMethod = (proto: object | null, key: string): void => {
    if (proto !== null && typeof read(proto, key) === "function")
      lock(proto, key, unavailable(key));
  };
  /** Wrap a method so `check` sees the call before it runs and `after` sees what
   *  it returned. Either may throw. */
  const wrap = (
    proto: object | null,
    key: string,
    check: (self: unknown, args: unknown[]) => void,
    after?: (result: unknown) => unknown,
  ): void => {
    const original = read(proto, key);
    if (proto === null || typeof original !== "function") return;
    lock(proto, key, function (this: unknown, ...args: unknown[]): unknown {
      check(this, args);
      const result = (original as (...a: unknown[]) => unknown).apply(this, args);
      return after === undefined ? result : after(result);
    });
  };
  const globals = window as unknown as Record<string, { prototype?: object } | undefined>;
  const protoOf = (name: string): object | null => globals[name]?.prototype ?? null;

  const hardenFrame = (): void => {
    // Constructors that open a connection.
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
        /* not configurable here: lock() decides whether it can be replaced */
      }
      lock(window, name, unavailable(name));
    }
    const nav: object | null = typeof navigator === "object" ? navigator : null;
    const noBeacon = (): boolean => false;
    lock(nav, "sendBeacon", noBeacon);
    lock(ownerOf(nav, "sendBeacon"), "sendBeacon", noBeacon);

    // Elements that start a hint, load a document, open a realm or carry script
    // in from a parsed copy. They are checked on the node a call returned, so a
    // prefix, an options argument or a different namespace cannot hide the name,
    // and on its whole subtree, so a script cloned or imported out of parsed
    // markup is refused wherever it sits.
    const blockedTags = new Set([
      "link",
      "iframe",
      "frame",
      "frameset",
      "object",
      "embed",
      "base",
      "meta",
    ]);
    const blockedSelector = "link,iframe,frame,frameset,object,embed,base,meta";
    const isElement = (node: unknown): node is Element =>
      typeof Element === "function" && node instanceof Element;
    /** An element a panel has no business holding: one that loads or connects,
     *  a script with a `src` or any `integrity`, an inline event handler, or a
     *  `srcdoc`. */
    const isUnwanted = (el: Element): boolean => {
      const tag = el.localName.toLowerCase();
      if (blockedTags.has(tag)) return true;
      for (const attr of Array.from(el.attributes ?? [])) {
        const name = attr.name.toLowerCase();
        if (name === "integrity" || name === "srcdoc" || name.startsWith("on")) return true;
        if (name === "src" && tag === "script") return true;
      }
      return false;
    };
    const elementsIn = (node: unknown): Element[] => {
      const found: Element[] = isElement(node) ? [node] : [];
      const all = read(node as object | null, "querySelectorAll");
      if (typeof all === "function") {
        found.push(...Array.from((all as (s: string) => ArrayLike<Element>).call(node, "*")));
      }
      return found;
    };
    const scrub = (node: unknown): unknown => {
      for (const el of elementsIn(node)) if (isUnwanted(el)) deny(`<${el.localName}>`);
      return node;
    };
    const documentProto = typeof document === "object" ? ownerOf(document, "createElement") : null;
    for (const key of ["createElement", "createElementNS", "importNode", "adoptNode"]) {
      wrap(documentProto, key, () => undefined, scrub);
    }
    wrap(typeof Node === "function" ? Node.prototype : null, "cloneNode", () => undefined, scrub);
    // Range-based copies hand back a fragment of existing nodes.
    wrap(protoOf("Range"), "cloneContents", () => undefined, scrub);
    wrap(protoOf("Range"), "extractContents", () => undefined, scrub);
    // Markup already inside a template is removed from the fragment on read.
    const templateProto = protoOf("HTMLTemplateElement");
    const content =
      templateProto === null
        ? undefined
        : Object.getOwnPropertyDescriptor(templateProto, "content");
    const rawGetContent = content === undefined ? undefined : read(content, "get");
    if (templateProto !== null && content !== undefined && typeof rawGetContent === "function") {
      const getContent = rawGetContent as (this: unknown) => unknown;
      Object.defineProperty(templateProto, "content", {
        configurable: false,
        enumerable: content.enumerable === true,
        get(this: unknown): unknown {
          const fragment = getContent.call(this);
          for (const el of elementsIn(fragment)) if (isUnwanted(el)) el.remove();
          return fragment;
        },
      });
    }

    // `integrity` is what lets a hash source authorize an external file, and
    // nothing a panel does needs it. `src` on a script is the other half.
    // Attributes that make a navigation or a request when set: a link target, a
    // form action, a hyperlink ping. A fragment (`#row`) goes nowhere, so it is
    // allowed in `href`.
    const navigates = new Set(["href", "action", "formaction", "ping"]);
    const checkAttribute = (self: unknown, name: unknown, value?: unknown): void => {
      const attribute = String(name).toLowerCase().split(":").pop() ?? "";
      if (attribute === "integrity") deny("the integrity attribute");
      if (attribute === "src" && isElement(self) && self.localName.toLowerCase() === "script") {
        deny("a script src");
      }
      if (navigates.has(attribute) && !(attribute === "href" && String(value).startsWith("#"))) {
        deny(`the ${attribute} attribute`);
      }
    };
    /** An attribute node made on its own has no owner to look at, so `src`,
     *  `integrity` and the navigating attributes are refused outright: it could
     *  be put on a script, a link or a form later. */
    const checkDetached = (name: unknown): void => {
      const attribute = String(name).toLowerCase().split(":").pop() ?? "";
      if (attribute === "integrity" || attribute === "src" || navigates.has(attribute)) {
        deny(`an attribute node for ${attribute}`);
      }
    };
    const elementProto = protoOf("Element");
    wrap(elementProto, "setAttribute", (self, args) => checkAttribute(self, args[0], args[1]));
    wrap(elementProto, "setAttributeNS", (self, args) => checkAttribute(self, args[1], args[2]));
    wrap(elementProto, "toggleAttribute", (self, args) => checkAttribute(self, args[0]));
    const nodeName = (args: unknown[]): unknown =>
      (args[0] as { name?: unknown } | undefined)?.name;
    wrap(elementProto, "setAttributeNode", (self, args) => checkAttribute(self, nodeName(args)));
    wrap(elementProto, "setAttributeNodeNS", (self, args) => checkAttribute(self, nodeName(args)));
    wrap(protoOf("NamedNodeMap"), "setNamedItem", (_self, args) => checkDetached(nodeName(args)));
    wrap(protoOf("NamedNodeMap"), "setNamedItemNS", (_self, args) => checkDetached(nodeName(args)));
    wrap(documentProto, "createAttribute", (_self, args) => checkDetached(args[0]));
    wrap(documentProto, "createAttributeNS", (_self, args) => checkDetached(args[1]));
    lockSetter(protoOf("HTMLScriptElement"), "src");
    lockSetter(protoOf("HTMLScriptElement"), "integrity");
    lockSetter(protoOf("HTMLLinkElement"), "integrity");

    // Navigation. A frame cannot lock `location`, which is unforgeable, so a
    // panel that assigns it is held by the player page's `frame-src` and by the
    // tripwire on a second load. Everything else that moves a frame or a window
    // is shut here: window.open, the Navigation API, form submission, and the
    // href, action and formaction setters on anchors, areas, forms and buttons.
    lock(window, "open", unavailable("window.open"));
    for (const key of ["navigate", "reload", "traverseTo", "back", "forward"]) {
      lockMethod(protoOf("Navigation"), key);
    }
    for (const key of ["submit", "requestSubmit"]) lockMethod(protoOf("HTMLFormElement"), key);
    lockSetter(protoOf("HTMLAnchorElement"), "href");
    lockSetter(protoOf("HTMLAreaElement"), "href");
    lockSetter(protoOf("HTMLFormElement"), "action");
    lockSetter(protoOf("HTMLButtonElement"), "formAction");
    lockSetter(protoOf("HTMLInputElement"), "formAction");

    // Every way to turn a string into markup or a document: the HTML setters,
    // insertAdjacentHTML, setHTMLUnsafe and setHTML on an element and a shadow
    // root, Document.parseHTMLUnsafe, createContextualFragment, DOMParser,
    // XSLTProcessor output, document.write, writeln and open, and execCommand
    // (insertHTML and insertText write into the document). A panel builds its
    // view with DOM calls. Chromium enforces the same for the script sinks
    // through Trusted Types, which is the primary control there. These guards
    // are the fallback for an engine that does not.
    lockSetter(elementProto, "innerHTML");
    lockSetter(elementProto, "outerHTML");
    lockSetter(protoOf("ShadowRoot"), "innerHTML");
    const ctorOf = (name: string): object | null => globals[name] ?? null;
    const sinks: Array<[object | null, string[]]> = [
      [elementProto, ["insertAdjacentHTML", "setHTMLUnsafe", "setHTML"]],
      [protoOf("ShadowRoot"), ["setHTMLUnsafe", "setHTML"]],
      [protoOf("Range"), ["createContextualFragment"]],
      [protoOf("DOMParser"), ["parseFromString"]],
      [protoOf("XSLTProcessor"), ["transformToFragment", "transformToDocument"]],
      [documentProto, ["write", "writeln", "open", "execCommand"]],
      [ctorOf("Document"), ["parseHTMLUnsafe"]],
    ];
    for (const [owner, keys] of sinks) for (const key of keys) lockMethod(owner, key);

    // Anything that still arrives, from an engine path nobody listed, is removed
    // after insertion, in the document and in every shadow root.
    if (typeof MutationObserver === "function") {
      const unwanted = `${blockedSelector},script[src],[integrity],meta[http-equiv]`;
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const added of Array.from(record.addedNodes)) {
            if (!isElement(added)) continue;
            if (added.matches(unwanted)) added.remove();
            for (const inner of Array.from(added.querySelectorAll(unwanted))) inner.remove();
          }
        }
      });
      observer.observe(document, { childList: true, subtree: true });
      wrap(
        elementProto,
        "attachShadow",
        () => undefined,
        (root) => {
          observer.observe(root as Node, { childList: true, subtree: true });
          return root;
        },
      );
    }
  };

  try {
    hardenFrame();
  } catch (err) {
    // A frame that could not be locked down does not run the panel. Stopping the
    // document keeps the parser from reaching the panel script, and clearing it
    // leaves nothing for a script that is already queued to attach to.
    post({
      kind: "error",
      what: "open",
      message: `the frame could not be locked down, so the panel was not run (${describe(err)})`,
    });
    try {
      window.stop();
    } catch {
      /* no stop on this engine */
    }
    try {
      document.documentElement.replaceChildren();
    } catch {
      /* nothing to clear */
    }
    return;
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
