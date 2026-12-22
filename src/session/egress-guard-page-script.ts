// Egress guard, browser realm. Init scripts for the two worker kinds the guard
// cannot hold before they run (see docs/threat-model.md, "Egress guard"). Plain
// browser JS strings, the serialization contract passed to `addInitScript`.
//
// Both are best effort: they run in each document of the guarded pages before
// page script, and page script can still reach a constructor from a realm the
// init script did not run in. Each wrapper is installed once per realm and is
// not writable or configurable after that.

/** Refuses `new SharedWorker(url)` for a `blob:` or `data:` URL. Such a script
 *  is never fetched through the network, so nothing holds the worker until
 *  the guard has attached to it, and its first request could beat the guard.
 *  A shared worker from an http(s) URL is unaffected: its script fetch is held
 *  until the guard has the worker. */
export const SHARED_WORKER_SCRIPT = `(() => {
  const Original = globalThis.SharedWorker;
  if (typeof Original !== "function" || Original.__browxEgress) return;
  const Guarded = function SharedWorker(url, options) {
    if (!new.target) throw new TypeError("Failed to construct 'SharedWorker': Please use the 'new' operator.");
    let protocol = "";
    try { protocol = new URL(String(url), location.href).protocol; } catch (e) {}
    if (protocol === "blob:" || protocol === "data:") {
      throw new DOMException("egress-guard: a shared worker from a " + protocol + " URL is refused", "SecurityError");
    }
    return new Original(url, options);
  };
  Guarded.prototype = Original.prototype;
  // The prototype's constructor would hand the original back.
  Object.defineProperty(Original.prototype, "constructor", { value: Guarded, writable: false, configurable: false });
  Object.defineProperty(Guarded, "__browxEgress", { value: true });
  Object.defineProperty(globalThis, "SharedWorker", { value: Guarded, writable: false, configurable: false });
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
