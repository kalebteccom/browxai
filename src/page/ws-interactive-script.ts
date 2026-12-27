// Browser-realm WebSocket wrapper script for interactive WS primitives.
// Kept in a sibling leaf module so `ws-interactive.ts` stays focused on the
// server-side registry and ContextBindingBudget wiring.

export interface WsBootInterceptor {
  pattern: string;
  mode: "drop" | "echo" | "replace";
  replacement?: string;
}

/** Build the keyed boot init script that seeds active interceptors on every new
 *  document so reloads and navigations preserve active `ws_intercept` rules. */
export function buildWsBootScript(specs: readonly WsBootInterceptor[]): string {
  const payload = JSON.stringify(
    specs.map((s) => ({
      pattern: s.pattern,
      mode: s.mode,
      replacement: s.replacement ?? null,
    })),
  ).replace(/[\u2028\u2029]/g, (c) => (c === "\u2028" ? "\\u2028" : "\\u2029"));
  return `(() => {
  var boot = ${payload};
  window.__browxWsBoot = boot;
  if (window.__browxWs && typeof window.__browxWs.sync === "function") {
    window.__browxWs.sync(boot);
  }
})();`;
}

// ---------------------------------------------------------------------------
// Page-side wrapper script. Wraps `window.WebSocket` exactly once. Keep the
// inline glob matcher in lockstep with `globToRegex` in `ws-interactive.ts`.
// Browser-only JS, no TS-only syntax.

export const WS_PAGE_SCRIPT = `(() => {
  if (window.__browxWs) return;
  var NativeWebSocket = window.WebSocket;
  if (!NativeWebSocket) return;
  var nativeSend = NativeWebSocket.prototype.send;
  var sockets = new Map(); // wsId -> WebSocket
  var nextId = 1;
  var interceptors = []; // { pattern, regex, mode, replacement }

  function globToRegex(pat) {
    if (typeof pat !== "string" || pat.length > 2048) {
      throw new RangeError("ws_intercept: pattern exceeds 2048 characters");
    }
    var out = "^";
    var wildcards = 0;
    for (var i = 0; i < pat.length; i++) {
      var c = pat[i];
      if (c === "*") {
        var runEnd = i + 1;
        while (runEnd < pat.length && pat[runEnd] === "*") runEnd++;
        var isDouble = runEnd - i >= 2;
        i = runEnd - 1;
        wildcards++;
        if (wildcards > 16) {
          throw new RangeError("ws_intercept: pattern exceeds 16 wildcard segments");
        }
        out += isDouble ? ".*" : "[^/]*";
      } else if ("\\\\^$.+?()[]{}|".indexOf(c) >= 0) {
        out += "\\\\" + c;
      } else { out += c; }
    }
    out += "$";
    return new RegExp(out);
  }

  function syncInterceptors(list) {
    interceptors.length = 0;
    if (!Array.isArray(list)) return;
    for (var i = 0; i < list.length; i++) {
      var item = list[i];
      if (!item || typeof item.pattern !== "string") continue;
      try {
        interceptors.push({
          pattern: item.pattern,
          regex: globToRegex(item.pattern),
          mode: item.mode,
          replacement: item.replacement == null ? null : item.replacement,
        });
      } catch (_) {}
    }
  }

  if (Array.isArray(window.__browxWsBoot)) {
    syncInterceptors(window.__browxWsBoot);
  }

  function matchOne(url) {
    for (var i = 0; i < interceptors.length; i++) {
      if (interceptors[i].regex.test(url)) return interceptors[i];
    }
    return null;
  }

  function reportErrorAsync(err) {
    if (typeof queueMicrotask === "function") {
      queueMicrotask(function () { throw err; });
    } else {
      Promise.resolve().then(function () { throw err; });
    }
  }

  function isEventListener(listener) {
    return (
      typeof listener === "function" ||
      (typeof listener === "object" && listener !== null && typeof listener.handleEvent === "function")
    );
  }

  function isCaptureOpt(opts) {
    if (typeof opts === "boolean") return opts;
    return Boolean(opts && opts.capture);
  }

  function Wrapped(url, protocols) {
    // Like the native constructor: refuse a call without new, and give a
    // subclass instance the subclass prototype.
    if (!new.target) {
      throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
    }
    var args = arguments.length > 1 ? [url, protocols] : [url];
    var sock = Reflect.construct(NativeWebSocket, args, new.target === Wrapped ? NativeWebSocket : new.target);
    var id = "ws-" + (nextId++);
    sockets.set(id, sock);
    sock.__browxId = id;
    // Wrap message dispatch. We replace addEventListener("message", ...) AND
    // onmessage so both registration paths route through the interceptor.
    var liveListeners = [];
    var origAdd = sock.addEventListener.bind(sock);
    var origRemove = sock.removeEventListener.bind(sock);

    function removeEntry(entry) {
      if (entry.removed) return;
      entry.removed = true;
      var idx = liveListeners.indexOf(entry);
      if (idx >= 0) liveListeners.splice(idx, 1);
      if (entry.signal && entry.onAbort) {
        try { entry.signal.removeEventListener("abort", entry.onAbort); } catch (_) {}
      }
    }

    sock.addEventListener = function (type, listener, opts) {
      if (type === "message" && isEventListener(listener)) {
        var capture = isCaptureOpt(opts);
        var once = Boolean(opts && typeof opts === "object" && opts.once);
        var signal = opts && typeof opts === "object" && opts.signal ? opts.signal : null;
        if (signal && signal.aborted) return;
        for (var i = 0; i < liveListeners.length; i++) {
          if (liveListeners[i].listener === listener && liveListeners[i].capture === capture) {
            return;
          }
        }
        var entry = {
          listener: listener,
          capture: capture,
          once: once,
          signal: signal,
          onAbort: null,
          removed: false,
        };
        if (signal && typeof signal.addEventListener === "function") {
          entry.onAbort = function () { removeEntry(entry); };
          signal.addEventListener("abort", entry.onAbort, { once: true });
        }
        liveListeners.push(entry);
        return;
      }
      return origAdd(type, listener, opts);
    };

    sock.removeEventListener = function (type, listener, opts) {
      if (type === "message" && isEventListener(listener)) {
        var capture = isCaptureOpt(opts);
        for (var i = 0; i < liveListeners.length; i++) {
          if (liveListeners[i].listener === listener && liveListeners[i].capture === capture) {
            removeEntry(liveListeners[i]);
            return;
          }
        }
        return;
      }
      return origRemove(type, listener, opts);
    };

    var onmessageFn = null;
    Object.defineProperty(sock, "onmessage", {
      configurable: true,
      get: function () { return onmessageFn; },
      set: function (v) { onmessageFn = typeof v === "function" ? v : null; },
    });

    function makeReplacedEvent(origEv, payload) {
      var init = {
        data: payload,
        origin: origEv && typeof origEv.origin === "string" ? origEv.origin : "",
        lastEventId: origEv && typeof origEv.lastEventId === "string" ? origEv.lastEventId : "",
        source: origEv && origEv.source ? origEv.source : null,
        ports: origEv && origEv.ports ? Array.prototype.slice.call(origEv.ports) : [],
      };
      var ev = new MessageEvent("message", init);
      try {
        Object.defineProperty(ev, "target", { configurable: true, value: sock });
        Object.defineProperty(ev, "currentTarget", { configurable: true, value: sock });
      } catch (_) {}
      return ev;
    }

    function invokeListener(listener, ev) {
      try {
        if (typeof listener === "function") listener.call(sock, ev);
        else listener.handleEvent(ev);
      } catch (e) {
        reportErrorAsync(e);
      }
    }

    function dispatch(ev) {
      var snapshot = liveListeners.slice();
      for (var i = 0; i < snapshot.length; i++) {
        var entry = snapshot[i];
        if (entry.removed) continue;
        if (entry.once) removeEntry(entry);
        invokeListener(entry.listener, ev);
      }
      if (onmessageFn) {
        invokeListener(onmessageFn, ev);
      }
    }

    origAdd("message", function (ev) {
      var hit = matchOne(sock.url || "");
      if (!hit) { dispatch(ev); return; }
      if (hit.mode === "drop") return;
      if (hit.mode === "echo") {
        try { nativeSend.call(sock, ev.data); } catch (_) {}
        dispatch(ev);
        return;
      }
      // replace
      dispatch(makeReplacedEvent(ev, hit.replacement == null ? "" : hit.replacement));
    });
    // Expose the id post-construction; the agent reads it via __browxWs.list().
    return sock;
  }
  // Preserve constants + name so feature-detection ('OPEN' in WebSocket) keeps working.
  Wrapped.CONNECTING = NativeWebSocket.CONNECTING;
  Wrapped.OPEN = NativeWebSocket.OPEN;
  Wrapped.CLOSING = NativeWebSocket.CLOSING;
  Wrapped.CLOSED = NativeWebSocket.CLOSED;
  Wrapped.prototype = NativeWebSocket.prototype;
  try { Object.defineProperty(Wrapped, "name", { value: "WebSocket" }); } catch (_) {}
  window.WebSocket = Wrapped;

  window.__browxWs = {
    send: function (id, msg) {
      var sock = sockets.get(id);
      if (!sock) return { ok: false, error: "no socket with id " + id };
      if (sock.readyState !== 1) return { ok: false, error: "socket " + id + " is not OPEN (readyState=" + sock.readyState + ")" };
      try {
        nativeSend.call(sock, msg);
        return { ok: true, url: sock.url || "", bytes: typeof msg === "string" ? msg.length : 0 };
      } catch (e) {
        return { ok: false, error: e && e.message ? e.message : String(e) };
      }
    },
    intercept: function (pattern, mode, replacement) {
      // Replace any prior interceptor on the same pattern (server-side
      // mirror does the same).
      for (var i = interceptors.length - 1; i >= 0; i--) {
        if (interceptors[i].pattern === pattern) interceptors.splice(i, 1);
      }
      interceptors.push({
        pattern: pattern,
        regex: globToRegex(pattern),
        mode: mode,
        replacement: replacement == null ? null : replacement,
      });
    },
    unintercept: function (pattern) {
      if (pattern === undefined || pattern === null) {
        interceptors.length = 0;
        return;
      }
      for (var i = interceptors.length - 1; i >= 0; i--) {
        if (interceptors[i].pattern === pattern) interceptors.splice(i, 1);
      }
    },
    sync: syncInterceptors,
    list: function () {
      var out = [];
      sockets.forEach(function (sock, id) {
        out.push({ wsId: id, url: sock.url || "", readyState: sock.readyState });
      });
      return out;
    },
  };
})();`;
