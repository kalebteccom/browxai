// Egress guard, browser realm. Init scripts for the two worker kinds the guard
// cannot hold before they run (see docs/threat-model.md, "Egress guard"). Plain
// browser JS strings, the serialization contract passed to `addInitScript`.
//
// Both are best effort: they run in each document of the guarded pages before
// page script, and page script can still reach a constructor from a realm the
// init script did not run in. Each wrapper is installed once per realm and is
// not writable or configurable after that.

/** Refuses `new SharedWorker(url)` for any URL whose protocol is not strictly
 *  `http:` or `https:` (blocks `blob:`, `data:`, `filesystem:`, invalid URLs,
 *  and coercion failures). Such a script is never fetched through the network,
 *  so nothing holds the worker until the guard has attached to it, and its
 *  first request could beat the guard. URL is coerced once and resolved via
 *  captured intrinsics to prevent `toString()` TOCTOU and prototype tampering. */
export const SHARED_WORKER_SCRIPT = `(() => {
  const Original = globalThis.SharedWorker;
  if (typeof Original !== "function" || Original.__browxEgress) return;
  const OrigURL = globalThis.URL;
  const OrigDOMException = globalThis.DOMException;
  const OrigTypeError = globalThis.TypeError;
  const OrigString = globalThis.String;
  const getOwnDesc = Object.getOwnPropertyDescriptor;
  const getProto = Object.getPrototypeOf;
  const defineProp = Object.defineProperty;
  const reflectApply = Reflect.apply;
  const urlProtoGet = getOwnDesc(OrigURL.prototype, "protocol")?.get;
  const urlHrefGet = getOwnDesc(OrigURL.prototype, "href")?.get;
  const loc = globalThis.location;
  const locProto = loc ? getProto(loc) : null;
  const locHrefGet =
    (loc && getOwnDesc(loc, "href")?.get) ||
    (locProto && getOwnDesc(locProto, "href")?.get);
  const Guarded = function SharedWorker(url, options) {
    if (!new.target) {
      throw new OrigTypeError("Failed to construct 'SharedWorker': Please use the 'new' operator.");
    }
    let coerced;
    try {
      coerced = OrigString(url);
    } catch (e) {
      throw new OrigDOMException(
        "egress-guard: shared worker URL could not be coerced",
        "SecurityError",
      );
    }
    let baseHref;
    try {
      baseHref =
        typeof locHrefGet === "function"
          ? reflectApply(locHrefGet, globalThis.location, [])
          : OrigString(globalThis.location.href);
    } catch (e) {
      throw new OrigDOMException("egress-guard: shared worker base URL unavailable", "SecurityError");
    }
    let parsed;
    let protocol;
    let resolvedHref;
    try {
      parsed = new OrigURL(coerced, baseHref);
      protocol = typeof urlProtoGet === "function" ? reflectApply(urlProtoGet, parsed, []) : "";
      resolvedHref = typeof urlHrefGet === "function" ? reflectApply(urlHrefGet, parsed, []) : "";
    } catch (e) {
      throw new OrigDOMException("egress-guard: shared worker URL is invalid", "SecurityError");
    }
    if (protocol !== "http:" && protocol !== "https:") {
      throw new OrigDOMException(
        "egress-guard: a shared worker from a " + protocol + " URL is refused",
        "SecurityError",
      );
    }
    if (typeof resolvedHref !== "string" || resolvedHref.length === 0) {
      throw new OrigDOMException("egress-guard: shared worker URL could not be resolved", "SecurityError");
    }
    return new Original(resolvedHref, options);
  };
  Guarded.prototype = Original.prototype;
  // The prototype's constructor would hand the original back.
  defineProp(Original.prototype, "constructor", {
    value: Guarded,
    writable: false,
    configurable: false,
  });
  defineProp(Guarded, "__browxEgress", { value: true });
  defineProp(globalThis, "SharedWorker", { value: Guarded, writable: false, configurable: false });
})();`;

/** Refuses `navigator.serviceWorker.register` while the private network is
 *  denied. Chromium starts a new service worker before the guard's hold on it
 *  is reliable (Playwright releases it first), so under deny-private none is
 *  registered. A worker an earlier run already registered in a reused profile
 *  is not affected. */
export const SERVICE_WORKER_BLOCK_SCRIPT = `(() => {
  const container = globalThis.navigator && navigator.serviceWorker;
  if (!container || container.__browxEgress) return;
  const refuse = () => Promise.reject(new DOMException(
    "egress-guard: service workers are not registered while BROWX_DENY_PRIVATE_NETWORK is on", "SecurityError"));
  // On the prototype too, so register.call on another reference is refused.
  const proto = Object.getPrototypeOf(container);
  Object.defineProperty(proto, "register", { value: refuse, writable: false, configurable: false });
  Object.defineProperty(container, "register", { value: refuse, writable: false, configurable: false });
  Object.defineProperty(container, "__browxEgress", { value: true });
})();`;
