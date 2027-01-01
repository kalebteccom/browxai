/// <reference lib="dom" />
// Hardening script that runs inside a sandboxed panel frame before any panel
// code executes (RFC 0007 phase 4). `./panel-sandbox.ts` embeds its source
// text into the frame document with `Function.prototype.toString`, so
// `hardenPanelFrame` must have zero free variables: everything it references
// is a parameter, a frame global, or declared inside the function body.

/** Lock down network constructors, markup sinks, navigation surfaces, and
 *  attribute setters inside the panel frame. Returns `true` if every step
 *  succeeded. If any step throws, posts an error to the host, stops parsing,
 *  clears the document, and returns `false` so the panel runtime never runs. */
export function hardenPanelFrame(channel: number): boolean {
  try {
    type U = unknown;
    type S = string;
    type O = object;
    type Fn = (...a: U[]) => U;
    type Get = (this: U) => U;
    type SetFn = (this: U, v: U) => void;
    type List = ArrayLike<U>;
    type Mode = "fragment" | "deny";
    const Str = String;
    const TE = TypeError;
    const Err = Error;
    const SetC = Set;
    const WMC = WeakMap;

    // Capture built-ins before panel code runs so prototype poisoning fails.
    /* eslint-disable @typescript-eslint/unbound-method */
    const defProp = Object.defineProperty;
    const getDesc = Object.getOwnPropertyDescriptor;
    const getProto = Object.getPrototypeOf;
    const objCreate = Object.create;
    const rc = Function.prototype.call;
    const ra = Function.prototype.apply;
    const fnCall = rc.bind(rc) as (fn: (...a: never[]) => U, self: U, ...args: U[]) => U;
    const fnApply = rc.bind(ra) as (fn: Fn, self: U, args: U[]) => U;
    const toLower = rc.bind(String.prototype.toLowerCase) as (s: S) => S;
    const strTrim = rc.bind(String.prototype.trim) as (s: S) => S;
    const strIdx = rc.bind(String.prototype.indexOf) as (s: S, q: S, i?: number) => number;
    const strLastIdx = rc.bind(String.prototype.lastIndexOf) as (s: S, q: S) => number;
    const strSlice = rc.bind(String.prototype.slice) as (s: S, i?: number, e?: number) => S;
    const startsWith = rc.bind(String.prototype.startsWith) as (s: S, p: S) => boolean;
    const setHas = rc.bind(Set.prototype.has) as (s: Set<S>, v: S) => boolean;
    const setAdd = rc.bind(Set.prototype.add) as (s: Set<S>, v: S) => Set<S>;
    const wmGet = rc.bind(WeakMap.prototype.get) as (m: WeakMap<O, Mode>, k: O) => Mode | undefined;
    const wmSet = rc.bind(WeakMap.prototype.set) as (m: WeakMap<O, Mode>, k: O, v: Mode) => U;
    const hasOwn = rc.bind(Object.prototype.hasOwnProperty) as (o: O, k: PropertyKey) => boolean;
    const isProtoOf = rc.bind(Object.prototype.isPrototypeOf) as (p: O, v: U) => boolean;
    /* eslint-enable @typescript-eslint/unbound-method */

    const isObj = (v: U): v is O =>
      (typeof v === "object" && v !== null) || typeof v === "function";
    const globals = window as unknown as Record<S, { prototype?: O } | undefined>;
    const protoOf = (n: S): O | null => globals[n]?.prototype ?? null;
    const read = (t: O | null, k: S): U => (t === null ? undefined : (t as Record<S, U>)[k]);
    const opt = (a: U[], i: number): U => (a.length > i ? a[i] : undefined);
    const noop = (): undefined => undefined;
    const eachWord = (s: S, fn: (w: S) => void): void => {
      for (let i = 0; i < s.length;) {
        const j = strIdx(s, " ", i);
        fn(j === -1 ? strSlice(s, i) : strSlice(s, i, j));
        if (j === -1) break;
        i = j + 1;
      }
    };
    const descOf = (p: O | null, k: S) => (p === null ? undefined : getDesc(p, k));
    const getterOf = (p: O | null, k: S): Get | null => {
      const d = descOf(p, k);
      // eslint-disable-next-line @typescript-eslint/unbound-method
      return d !== undefined && typeof d.get === "function" ? d.get : null;
    };
    const methodOf = (p: O | null, k: S): Fn | null => {
      const d = descOf(p, k);
      return d !== undefined && typeof d.value === "function" ? (d.value as Fn) : null;
    };
    const protoCheck = (p: O | null) =>
      p !== null ? (v: U): boolean => isObj(v) && isProtoOf(p, v) : (): boolean => false;

    const elProto = typeof Element === "function" ? Element.prototype : protoOf("Element");
    const attrProto = typeof Attr === "function" ? Attr.prototype : protoOf("Attr");
    const nodeProto = typeof Node === "function" ? Node.prototype : protoOf("Node");
    const mapProto = protoOf("NamedNodeMap");
    const fragProto = protoOf("DocumentFragment");
    const listProto = protoOf("NodeList");

    const isEl = protoCheck(elProto) as (v: U) => v is Element;
    const isAttr = protoCheck(attrProto) as (v: U) => v is Attr;
    const isNode = protoCheck(nodeProto) as (v: U) => v is Node;
    const isMap = protoCheck(mapProto);
    const isFrag = protoCheck(fragProto);
    const isList = protoCheck(listProto);

    const nLocalName = getterOf(elProto, "localName");
    const nAttrs = getterOf(elProto, "attributes");
    const nAttrName = getterOf(attrProto, "name");
    const nAttrVal = getterOf(attrProto, "value");
    const nAttrOwner = getterOf(attrProto, "ownerElement");
    const nParent = getterOf(nodeProto, "parentNode");
    const nNodeType = getterOf(nodeProto, "nodeType");
    const nAdded = getterOf(protoOf("MutationRecord"), "addedNodes");
    const nMapLen = getterOf(mapProto, "length");
    const nListLen = getterOf(listProto, "length");
    const nMatches = methodOf(elProto, "matches");
    const nRemove = methodOf(elProto, "remove");
    const nElQSA = methodOf(elProto, "querySelectorAll");
    const nFragQSA = methodOf(fragProto, "querySelectorAll");
    const nDocQSA = methodOf(protoOf("Document"), "querySelectorAll");
    const nRemoveChild = methodOf(nodeProto, "removeChild");
    const nMapItem = methodOf(mapProto, "item");
    const nListItem = methodOf(listProto, "item");

    const deny = (what: S): never => {
      throw new TE(`${what} is not available to a replay panel`);
    };
    const unavailable = (what: S) => (): never => deny(what);
    const ownerOf = (start: O | null, k: S): O | null => {
      let cur = start;
      while (cur !== null && !hasOwn(cur, k)) cur = getProto(cur) as O | null;
      return cur;
    };
    const lock = (t: O | null, k: S, value: U): void => {
      if (t === null) return;
      defProp(t, k, { configurable: false, writable: false, value });
      if (read(t, k) !== value) throw new Err(`could not replace ${k}`);
    };
    const lockMethod = (p: O | null, k: S): void => {
      if (p !== null && typeof read(p, k) === "function") lock(p, k, unavailable(k));
    };
    const defAcc = (p: O, k: S, d: PropertyDescriptor, get?: Get, set?: SetFn) =>
      defProp(p, k, { configurable: false, enumerable: d.enumerable === true, get, set });
    const lockSetter = (p: O | null, k: S): void => {
      const d = descOf(p, k);
      if (p === null || d === undefined || d.set === undefined) return;
      // eslint-disable-next-line @typescript-eslint/unbound-method
      defAcc(p, k, d, d.get, unavailable(`setting ${k}`));
    };
    const wrapSetter = (p: O | null, k: S, fn: (self: U, val: U) => U): void => {
      const d = descOf(p, k);
      if (p === null || d === undefined || typeof d.set !== "function") return;
      /* eslint-disable @typescript-eslint/unbound-method */
      const get = d.get;
      const nativeSet = d.set;
      /* eslint-enable @typescript-eslint/unbound-method */
      defAcc(p, k, d, get, function (this: U, v: U): void {
        fnCall(nativeSet, this, fn(this, v));
      });
    };
    // Rest parameters create a fresh dense Array without consulting
    // Array[Symbol.species] or Array.prototype setters. Callbacks return fresh
    // array literals of coerced primitives so strings are converted once.
    const wrap = (
      p: O | null,
      k: S,
      check: (self: U, args: U[]) => U[] | void,
      after?: (result: U) => U,
    ): void => {
      const orig = read(p, k);
      if (p === null || typeof orig !== "function") return;
      lock(p, k, function (this: U, ...args: U[]): U {
        const next = check(this, args);
        const res = fnApply(orig as Fn, this, next !== undefined ? next : args);
        return after === undefined ? res : after(res);
      });
    };

    const getLocalName = (el: O): S => {
      const raw = nLocalName !== null && isEl(el) ? fnCall(nLocalName, el) : read(el, "localName");
      return toLower(Str(raw));
    };
    const getAttrField = (a: U, g: Get | null, k: S): U =>
      g !== null ? (isAttr(a) ? fnCall(g, a) : undefined) : isObj(a) ? read(a, k) : undefined;
    const getAttrs = (el: O): List | null => {
      if (nAttrs !== null && isEl(el)) return fnCall(nAttrs, el) as List | null;
      return (read(el, "attributes") as List | null | undefined) ?? null;
    };
    const getNodeType = (n: U): number => {
      if (nNodeType !== null && isNode(n)) return fnCall(nNodeType, n) as number;
      return isObj(n) ? ((read(n, "nodeType") as number | undefined) ?? 0) : 0;
    };
    // lastIndexOf and slice on primitive strings never consult Symbol.split.
    const localAttrName = (raw: S): S => {
      const s = toLower(strTrim(raw));
      const c = strLastIdx(s, ":");
      return c === -1 ? s : strSlice(s, c + 1);
    };
    const listLen = (l: List): number =>
      nListLen !== null && isList(l) ? (fnCall(nListLen, l) as number) : l.length;
    const listAt = (l: List, i: number): U =>
      nListItem !== null && isList(l) ? fnCall(nListItem, l, i) : l[i];
    const eachIn = (l: List, fn: (item: U) => void): void => {
      const len = listLen(l);
      for (let i = 0; i < len; i++) fn(listAt(l, i));
    };
    const queryAll = (node: U, sel: S): List | null => {
      if (!isObj(node)) return null;
      if (isEl(node) && nElQSA !== null) return fnCall(nElQSA, node, sel) as List;
      if (isFrag(node) && nFragQSA !== null) return fnCall(nFragQSA, node, sel) as List;
      if (nDocQSA !== null && getNodeType(node) === 9) return fnCall(nDocQSA, node, sel) as List;
      if (fragProto === null) {
        const all = read(node, "querySelectorAll");
        if (typeof all === "function") return fnCall(all as Fn, node, sel) as List;
      }
      return null;
    };
    const removeEl = (el: O): void => {
      if (nRemove !== null && isEl(el)) return void fnCall(nRemove, el);
      if (nRemoveChild !== null && nParent !== null && isNode(el)) {
        const parent = fnCall(nParent, el);
        if (isObj(parent)) return void fnCall(nRemoveChild, parent, el);
      }
      const rm = read(el, "remove");
      if (typeof rm === "function") fnCall(rm as () => U, el);
    };

    // Network constructors and beacon.
    const netNames =
      "RTCPeerConnection webkitRTCPeerConnection RTCDataChannel WebTransport " +
      "EventSource WebSocket Worker SharedWorker";
    eachWord(netNames, (name) => {
      try {
        delete (window as unknown as Record<S, U>)[name];
      } catch {
        /* non-configurable: lock() verifies replacement */
      }
      lock(window, name, unavailable(name));
    });
    const nav: O | null = typeof navigator === "object" ? navigator : null;
    const noBeacon = (): boolean => false;
    const navProto = ownerOf(nav, "sendBeacon");
    lock(navProto, "sendBeacon", noBeacon);
    if (navProto !== nav) lock(nav, "sendBeacon", noBeacon);

    // Blocked elements, inline handlers, integrity, srcdoc, and script src.
    const blockedSel = "script,link,iframe,frame,frameset,object,embed,base,meta";
    const blocked = new SetC<S>();
    eachWord("script link iframe frame frameset object embed base meta", (t) => setAdd(blocked, t));
    const attrLen = (attrs: List | null): number => {
      if (attrs === null || attrs === undefined) return 0;
      return isMap(attrs) && nMapLen !== null ? (fnCall(nMapLen, attrs) as number) : attrs.length;
    };
    const isUnwanted = (el: O): boolean => {
      const tag = getLocalName(el);
      if (setHas(blocked, tag)) return true;
      const attrs = getAttrs(el);
      const len = attrLen(attrs);
      if (attrs === null || len === 0) return false;
      for (let i = 0; i < len; i++) {
        const a = isMap(attrs) && nMapItem !== null ? fnCall(nMapItem, attrs, i) : attrs[i];
        const raw = getAttrField(a, nAttrName, "name");
        if (raw === undefined) continue;
        const n = toLower(Str(raw));
        if (n === "integrity" || n === "srcdoc" || startsWith(n, "on")) return true;
        if (n === "src" && tag === "script") return true;
      }
      return false;
    };
    // Zero-array visitor avoids Array.prototype[0] setter poisoning.
    const forEachElementIn = (node: U, visit: (el: O) => void): void => {
      if (isEl(node)) visit(node);
      const list = queryAll(node, "*");
      if (list !== null) eachIn(list, (item) => (isObj(item) ? visit(item) : undefined));
    };
    const scrub = (node: U): U => {
      forEachElementIn(node, (el) => {
        if (isUnwanted(el)) deny(`<${getLocalName(el)}>`);
      });
      return node;
    };
    const docProto = typeof document === "object" ? ownerOf(document, "createElement") : null;
    eachWord("createElement createElementNS importNode adoptNode", (k) =>
      wrap(docProto, k, noop, scrub),
    );
    wrap(nodeProto, "cloneNode", noop, scrub);
    eachWord("cloneContents extractContents", (k) => wrap(protoOf("Range"), k, noop, scrub));
    const tplProto = protoOf("HTMLTemplateElement");
    const tplContent = descOf(tplProto, "content");
    if (tplProto !== null && tplContent?.get !== undefined) {
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const getContent = tplContent.get;
      defAcc(tplProto, "content", tplContent, function (this: U): U {
        const frag = fnCall(getContent, this);
        forEachElementIn(frag, (el) => {
          if (isUnwanted(el)) removeEl(el);
        });
        return frag;
      });
    }

    // Attribute guards (integrity, script src, navigating attrs except #fragment href).
    const navigates = new SetC(["href", "action", "formaction", "ping"]);
    const checkAttr = (self: U, name: U, val?: U): { name: S; value: S | undefined } => {
      const rawName = Str(name);
      const attr = localAttrName(rawName);
      if (attr === "integrity") deny("the integrity attribute");
      if (attr === "src" && isEl(self) && getLocalName(self) === "script") deny("a script src");
      const rawVal = val !== undefined ? Str(val) : undefined;
      const isFragHref = attr === "href" && rawVal !== undefined && startsWith(rawVal, "#");
      if (setHas(navigates, attr) && !isFragHref) deny(`the ${attr} attribute`);
      return { name: rawName, value: rawVal };
    };
    const checkDetached = (name: U): S => {
      const rawName = Str(name);
      const attr = localAttrName(rawName);
      if (attr === "integrity" || attr === "src" || setHas(navigates, attr)) {
        deny(`an attribute node for ${attr}`);
      }
      return rawName;
    };
    const checkMutation = (self: U, value: U): S => {
      const val = Str(value);
      const name = getAttrField(self, nAttrName, "name");
      if (name === undefined) return val;
      const owner = getAttrField(self, nAttrOwner, "ownerElement");
      if (isEl(owner)) return checkAttr(owner, name, val).value ?? val;
      checkDetached(name);
      return val;
    };
    const attrArgCheck =
      (det: boolean) =>
      (self: U, args: U[]): void => {
        const arg = opt(args, 0);
        const name = getAttrField(arg, nAttrName, "name");
        if (name === undefined) return;
        if (det) checkDetached(name);
        else checkAttr(self, name, getAttrField(arg, nAttrVal, "value"));
      };
    const normNs = (v: U): U => (v !== null && v !== undefined ? Str(v) : v);
    const sliceArgs = (nsArg: boolean, args: U[], a: U, b?: U): U[] => {
      const len = args.length;
      if (!nsArg) return len >= 2 ? [a, b] : len === 1 ? [a] : [];
      const ns = normNs(opt(args, 0));
      return len >= 3 ? [ns, a, b] : len === 2 ? [ns, a] : len === 1 ? [ns] : [];
    };
    wrap(elProto, "setAttribute", (self, args) => {
      const c = checkAttr(self, opt(args, 0), opt(args, 1));
      return sliceArgs(false, args, c.name, c.value);
    });
    wrap(elProto, "setAttributeNS", (self, args) => {
      const c = checkAttr(self, opt(args, 1), opt(args, 2));
      return sliceArgs(true, args, c.name, c.value);
    });
    wrap(elProto, "toggleAttribute", (self, args) => {
      const c = checkAttr(self, opt(args, 0));
      return sliceArgs(false, args, c.name, opt(args, 1));
    });
    eachWord("setAttributeNode setAttributeNodeNS", (k) => wrap(elProto, k, attrArgCheck(false)));
    eachWord("setNamedItem setNamedItemNS", (k) => wrap(mapProto, k, attrArgCheck(true)));
    wrap(docProto, "createAttribute", (_s, a) => {
      const n = checkDetached(opt(a, 0));
      return a.length >= 1 ? [n] : [];
    });
    wrap(docProto, "createAttributeNS", (_s, a) => {
      const n = checkDetached(opt(a, 1));
      return a.length >= 2 ? [normNs(opt(a, 0)), n] : a.length === 1 ? [normNs(opt(a, 0))] : [];
    });
    wrapSetter(attrProto, "value", checkMutation);
    eachWord("nodeValue textContent", (k) =>
      wrapSetter(nodeProto, k, (s, v) => (isAttr(s) ? checkMutation(s, v) : v)),
    );
    lockSetter(protoOf("HTMLScriptElement"), "src");
    lockSetter(protoOf("HTMLScriptElement"), "integrity");
    lockSetter(protoOf("HTMLLinkElement"), "integrity");

    // SVG href AnimatedString values guarded via captured WeakMap.
    const svgMode = new WMC<O, Mode>();
    const trackSvg = (protoName: S, mode: Mode): void => {
      const p = protoOf(protoName);
      const d = descOf(p, "href");
      if (p === null || d === undefined || typeof d.get !== "function") return;
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const get = d.get;
      const getHref = function (this: U): U {
        const anim = fnCall(get, this);
        if (isObj(anim)) wmSet(svgMode, anim, mode);
        return anim;
      };
      defAcc(p, "href", d, getHref, unavailable("setting href"));
    };
    trackSvg("SVGAElement", "fragment");
    const svgDeny =
      "SVGScriptElement SVGImageElement SVGFEImageElement SVGUseElement " +
      "SVGFilterElement SVGGradientElement SVGPatternElement SVGMPathElement SVGTextPathElement";
    eachWord(svgDeny, (name) => trackSvg(name, "deny"));
    wrapSetter(protoOf("SVGAnimatedString"), "baseVal", (self, value) => {
      const val = Str(value);
      const mode = isObj(self) ? wmGet(svgMode, self) : undefined;
      if (mode === "deny" || (mode === "fragment" && !startsWith(val, "#"))) deny("an SVG href");
      return val;
    });

    // Navigation surfaces and string-to-markup sinks.
    lock(window, "open", unavailable("window.open"));
    const lockMethods = (p: O | null, keys: S): void => eachWord(keys, (k) => lockMethod(p, k));
    lockMethods(protoOf("Navigation"), "navigate reload traverseTo back forward");
    lockMethods(protoOf("HTMLFormElement"), "submit requestSubmit");
    const urlProps = "href ping protocol host hostname port pathname search username password";
    eachWord("HTMLAnchorElement HTMLAreaElement", (n) =>
      eachWord(urlProps, (prop) => lockSetter(protoOf(n), prop)),
    );
    lockSetter(protoOf("HTMLFormElement"), "action");
    lockSetter(protoOf("HTMLButtonElement"), "formAction");
    lockSetter(protoOf("HTMLInputElement"), "formAction");
    lockSetter(elProto, "innerHTML");
    lockSetter(elProto, "outerHTML");
    lockSetter(protoOf("ShadowRoot"), "innerHTML");
    lockMethods(elProto, "insertAdjacentHTML setHTMLUnsafe setHTML");
    lockMethods(protoOf("ShadowRoot"), "setHTMLUnsafe setHTML");
    lockMethods(protoOf("Range"), "createContextualFragment");
    lockMethods(protoOf("DOMParser"), "parseFromString");
    lockMethods(protoOf("XSLTProcessor"), "transformToFragment transformToDocument");
    lockMethods(docProto, "write writeln open execCommand");
    lockMethods(globals["Document"] ?? null, "parseHTMLUnsafe");

    // Post-insertion cleanup for document and attached shadow roots.
    if (typeof MutationObserver === "function") {
      const nObserve = methodOf(protoOf("MutationObserver"), "observe");
      const unwanted = `${blockedSel},[integrity],meta[http-equiv]`;
      const obsOpts = objCreate(null) as MutationObserverInit;
      obsOpts.childList = true;
      obsOpts.subtree = true;
      const nReady = getterOf(ownerOf(document, "readyState"), "readyState");
      const nBody = getterOf(ownerOf(document, "body"), "body");
      const initBody = read(document, "body");
      const isLoading = (): boolean =>
        (nReady !== null ? fnCall(nReady, document) : read(document, "readyState")) === "loading";
      let allowInitialPanelScript = isLoading();
      if (allowInitialPanelScript) {
        const onReady = (): void => {
          allowInitialPanelScript = false;
        };
        const opts = objCreate(null) as AddEventListenerOptions;
        opts.once = true;
        opts.capture = true;
        for (let i = 0; i < 2; i++) {
          const t: O = i === 0 ? window : document;
          const fn = read(t, "addEventListener");
          if (typeof fn === "function") fnCall(fn as Fn, t, "DOMContentLoaded", onReady, opts);
        }
      }
      const observer = new MutationObserver((records) => {
        for (let r = 0; r < records.length; r++) {
          const rec = records[r];
          if (!isObj(rec)) continue;
          const added = (nAdded !== null ? fnCall(nAdded, rec) : read(rec, "addedNodes")) as
            List | undefined;
          if (!added) continue;
          eachIn(added, (el) => {
            if (!isEl(el)) return;
            if (allowInitialPanelScript && !isLoading()) allowInitialPanelScript = false;
            if (allowInitialPanelScript && getLocalName(el) === "script") {
              const par =
                nParent !== null && isNode(el) ? fnCall(nParent, el) : read(el, "parentNode");
              const curBody = nBody !== null ? fnCall(nBody, document) : initBody;
              if (attrLen(getAttrs(el)) === 0 && isObj(par) && par === curBody) {
                allowInitialPanelScript = false;
                return;
              }
            }
            const m = nMatches !== null ? nMatches : read(el, "matches");
            const hit = typeof m === "function" && (fnCall(m as Fn, el, unwanted) as boolean);
            if (hit || isUnwanted(el)) removeEl(el);
            const inners = queryAll(el, unwanted);
            if (inners !== null) eachIn(inners, (x) => (isObj(x) ? removeEl(x) : undefined));
          });
        }
      });
      const observeRoot = (t: Node): void => {
        if (nObserve !== null) fnCall(nObserve, observer, t, obsOpts);
        else observer.observe(t, obsOpts);
      };
      observeRoot(document);
      wrap(elProto, "attachShadow", noop, (root) => {
        observeRoot(root as Node);
        return root;
      });
    }
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const message = `the frame could not be locked down, so the panel was not run (${msg})`;
    window.parent.postMessage({ browxPanel: channel, kind: "error", what: "open", message }, "*");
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
    return false;
  }
}
