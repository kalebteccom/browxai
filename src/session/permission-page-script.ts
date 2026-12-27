// Browser-realm half of the per-session permission policy (realm 2 of 3:
// the page-script constant). This is browser-only JS that runs *inside the
// page*; it is stringified and handed to `addInitScript` / `page.evaluate` by
// the attach adapter (`permission-attach.ts`). The serialization contract
// depends on its exact text — do NOT inline, transform, or "modernise" it
// (no TS-only syntax, no template-string interpolation that the page can't
// parse). It lives in its own leaf file so the Node-side policy state and the
// attach adapter both stay free of browser-realm code.
//
// The wrappers consult `window.__browx_permission_check({permission, origin})`
// (an exposeBinding callable from page context) — it returns `"allow" |
// "deny"`. The server's binding implementation (see `permission-attach.ts`)
// records the request + (for `ask-human`) blocks on the bridge before
// answering.

/** Init script that wraps the page-side permission APIs. Stringified so it can
 *  be passed to `addInitScript` and `page.evaluate`. Keep browser-only JS — no
 *  TS-only syntax. Re-injected on `framenavigated` (idempotent: guards on
 *  `window.__browx_permission_installed`).
 *
 *  The wrappers consult `window.__browx_permission_check({permission, origin})`
 *  (an exposeBinding callable from page context) — it returns `"allow" |
 *  "deny"`. The server's binding implementation records the request + (for
 *  `ask-human`) blocks on the bridge before answering. */
export const PERMISSION_PAGE_SCRIPT = `(() => {
  if (window.__browx_permission_installed) return;
  window.__browx_permission_installed = true;
  var OrigPromise = Promise;
  var OrigError = Error;
  var reflectApply = Reflect.apply;
  var origPromiseThen = OrigPromise.prototype.then;
  function pResolve(v) {
    return new OrigPromise(function (resolve) { resolve(v); });
  }
  function handleErr(err, e, resolve, reject) {
    if (!err) { reject(e); return; }
    try { resolve(err(e)); } catch (e2) { reject(e2); }
  }
  function pThen(p, ok, err) {
    return new OrigPromise(function (resolve, reject) {
      try {
        reflectApply(origPromiseThen, p, [
          function (v) { try { resolve(ok ? ok(v) : v); } catch (e) { reject(e); } },
          function (e) { handleErr(err, e, resolve, reject); },
        ]);
      } catch (e) { handleErr(err, e, resolve, reject); }
    });
  }
  function pChain(p, ok, err) {
    return new OrigPromise(function (resolve, reject) {
      try {
        reflectApply(origPromiseThen, p, [
          function (v) {
            var next;
            try { next = ok(v); } catch (e) { reject(e); return; }
            if (next && typeof next === "object") {
              try { reflectApply(origPromiseThen, next, [resolve, reject]); return; } catch (_) {}
            }
            resolve(next);
          },
          function (e) { handleErr(err, e, resolve, reject); },
        ]);
      } catch (e) { handleErr(err, e, resolve, reject); }
    });
  }
  function pChainInternal(p, ok, err) {
    return new OrigPromise(function (resolve, reject) {
      try {
        reflectApply(origPromiseThen, p, [
          function (v) {
            var next;
            try { next = ok(v); } catch (e) { handleErr(err, e, resolve, reject); return; }
            if (next && typeof next === "object") {
              try {
                reflectApply(origPromiseThen, next, [resolve, reject]);
                return;
              } catch (e) {
                handleErr(err, e, resolve, reject);
                return;
              }
            }
            resolve(next);
          },
          function (e) { handleErr(err, e, resolve, reject); },
        ]);
      } catch (e) { handleErr(err, e, resolve, reject); }
    });
  }
  var defineProp = Object.defineProperty;
  var getProto = Object.getPrototypeOf;
  var getOwnDesc = Object.getOwnPropertyDescriptor;
  var objProto = Object.prototype;
  var fnProto = Function.prototype;
  var origCreate = Object.create;
  var origObjectKeys = Object.keys;
  var origJsonStringify = JSON.stringify;
  var origCheck = typeof window.__browx_permission_check === "function"
    ? window.__browx_permission_check
    : null;
  var origObserve = typeof window.__browx_permission_observe === "function"
    ? window.__browx_permission_observe
    : null;

  function dataDesc(value, writable, configurable, enumerable) {
    var d = origCreate(null);
    d.value = value; d.writable = writable; d.configurable = configurable; d.enumerable = enumerable;
    return d;
  }
  function getterDesc(get, configurable, enumerable) {
    var d = origCreate(null);
    d.get = get; d.configurable = configurable; d.enumerable = enumerable;
    return d;
  }
  function callError(cb, err) {
    if (typeof cb === "function") { try { cb(err); } catch (_) {} }
  }
  function geoDenied() {
    return { code: 1, message: "User denied geolocation", PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 };
  }
  function safeProto(target) {
    if (!target) return null;
    try {
      var p = getProto(target);
      return p && p !== objProto && p !== fnProto ? p : null;
    } catch (_) {
      return null;
    }
  }
  function captureMethod(target, name) {
    if (!target) return null;
    var proto = safeProto(target);
    if (proto) {
      try {
        var pd = getOwnDesc(proto, name);
        if (pd && typeof pd.value === "function") return pd.value;
      } catch (_) {}
    }
    try {
      var od = getOwnDesc(target, name);
      if (od && typeof od.value === "function") return od.value;
    } catch (_) {}
    try {
      if (typeof target[name] === "function") return target[name];
    } catch (_) {}
    return null;
  }
  function lockOnProtoAndInstance(target, name, fn) {
    if (!target) return;
    var proto = safeProto(target);
    if (proto) {
      try { defineProp(proto, name, dataDesc(fn, false, false, true)); } catch (_) {}
    }
    try { defineProp(target, name, dataDesc(fn, false, false, true)); } catch (_) {}
  }

  // Fail closed ("deny") if the binding was missing at init, deleted or overwritten,
  // throws synchronously, returns a non-Promise, or rejects asynchronously.
  function check(permission) {
    if (typeof origCheck !== "function") return pResolve("deny");
    var payload = origCreate(null);
    payload.permission = permission;
    payload.origin = location.origin;
    try {
      var res = origCheck(origJsonStringify(payload));
      if (typeof res === "string") return pResolve(res === "allow" ? "allow" : "deny");
      return pThen(
        res,
        function (v) { return v === "allow" ? "allow" : "deny"; },
        function () { return "deny"; }
      );
    } catch (_) {}
    return pResolve("deny");
  }
  function notAllowed(msg) {
    var e = new OrigError(msg || "permission denied by browxai permissionPolicy");
    try { e.name = "NotAllowedError"; } catch (_) {}
    return e;
  }
  function isWebIdlDict(v) {
    return (
      v !== null &&
      v !== undefined &&
      (typeof v === "object" || typeof v === "function" || v == null)
    );
  }
  function snapshotMediaConstraints(constraints) {
    var videoVal;
    var audioVal;
    var snap = null;
    if (isWebIdlDict(constraints)) {
      videoVal = constraints.video;
      audioVal = constraints.audio;
      snap = origCreate(null);
      var keys = origObjectKeys(constraints);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k === "video" || k === "audio") continue;
        defineProp(snap, k, dataDesc(constraints[k], true, true, true));
      }
      // Explicitly coerce falsy values (including document.all, where
      // \`document.all !== undefined\` is true yet Boolean(document.all) is false)
      // to \`false\` so native WebIDL cannot treat them as truthy dictionaries.
      defineProp(snap, "video", dataDesc(videoVal ? videoVal : false, true, true, true));
      defineProp(snap, "audio", dataDesc(audioVal ? audioVal : false, true, true, true));
    }
    var wantsVideo = !!videoVal;
    var wantsAudio = !!audioVal;
    var needCamera = wantsVideo || !wantsAudio;
    return { snap: snap, wantsVideo: wantsVideo, wantsAudio: wantsAudio, needCamera: needCamera };
  }
  function checkMediaPermissions(info) {
    if (!info.needCamera) return check("microphone");
    return pChainInternal(
      check("camera"),
      function (d) {
        if (d !== "allow") return "deny";
        return info.wantsAudio ? check("microphone") : "allow";
      },
      function () { return "deny"; },
    );
  }

  // --- navigator.mediaDevices.getUserMedia (camera + microphone) ---
  try {
    var md = navigator.mediaDevices;
    var origGUM = captureMethod(md, "getUserMedia");
    if (md && typeof origGUM === "function") {
      var wrappedGUM = function (constraints) {
        var self = this === undefined || this === null ? md : this;
        var info = snapshotMediaConstraints(constraints);
        var passArg = info.snap !== null ? info.snap : constraints;
        return pChain(
          checkMediaPermissions(info),
          function (d) {
            if (d !== "allow") throw notAllowed("Permission denied");
            return reflectApply(origGUM, self, [passArg]);
          },
          function () { throw notAllowed("Permission denied"); },
        );
      };
      lockOnProtoAndInstance(md, "getUserMedia", wrappedGUM);
    }
  } catch (_) {}

  // --- legacy Navigator.prototype.{getUserMedia,webkitGetUserMedia} ---
  try {
    var wrapLegacyGUM = function (name) {
      var origLegacy = captureMethod(navigator, name);
      if (typeof origLegacy !== "function") return;
      var wrappedLegacy = function (constraints, success, error) {
        var self = this === undefined || this === null ? navigator : this;
        var info = snapshotMediaConstraints(constraints);
        var passArg = info.snap !== null ? info.snap : constraints;
        pThen(
          checkMediaPermissions(info),
          function (d) {
            if (d !== "allow") { callError(error, notAllowed("Permission denied")); return; }
            try { reflectApply(origLegacy, self, [passArg, success, error]); } catch (e) { callError(error, e); }
          },
          function () { callError(error, notAllowed("Permission denied")); },
        );
      };
      lockOnProtoAndInstance(navigator, name, wrappedLegacy);
    };
    wrapLegacyGUM("getUserMedia");
    wrapLegacyGUM("webkitGetUserMedia");
  } catch (_) {}

  // --- navigator.geolocation (getCurrentPosition + watchPosition + clearWatch) ---
  // watchPosition is long-lived (the callback may fire many times) — we gate
  // the *initial* permission check at watch-installation time, then if allowed
  // pass through to the native API which itself manages the callback stream.
  try {
    var geo = navigator.geolocation;
    var origGet = captureMethod(geo, "getCurrentPosition");
    if (geo && typeof origGet === "function") {
      var wrappedGet = function (success, error, options) {
        var self = this === undefined || this === null ? geo : this;
        pThen(
          check("geolocation"),
          function (decision) {
            if (decision === "deny") { callError(error, geoDenied()); return; }
            try { reflectApply(origGet, self, [success, error, options]); } catch (e) { callError(error, e); }
          },
          function () { callError(error, geoDenied()); },
        );
      };
      lockOnProtoAndInstance(geo, "getCurrentPosition", wrappedGet);
    }
    var origWatch = captureMethod(geo, "watchPosition");
    if (geo && typeof origWatch === "function") {
      // Return a synthetic negative watch id when denied so clearWatch(id)
      // still sees a valid integer that cannot collide with native ids.
      var synthCounter = 0;
      var watchMap = origCreate(null);
      var wrappedWatch = function (success, error, options) {
        var self = this === undefined || this === null ? geo : this;
        var synthId = --synthCounter;
        pThen(
          check("geolocation"),
          function (decision) {
            if (decision === "deny") { callError(error, geoDenied()); return; }
            try { watchMap[synthId] = reflectApply(origWatch, self, [success, error, options]); } catch (e) { callError(error, e); }
          },
          function () { callError(error, geoDenied()); },
        );
        return synthId;
      };
      lockOnProtoAndInstance(geo, "watchPosition", wrappedWatch);
      var origClear = captureMethod(geo, "clearWatch");
      if (typeof origClear === "function") {
        var wrappedClear = function (id) {
          var self = this === undefined || this === null ? geo : this;
          if (id in watchMap) {
            try { reflectApply(origClear, self, [watchMap[id]]); } catch (_) {}
            delete watchMap[id];
            return;
          }
          try { reflectApply(origClear, self, [id]); } catch (_) {}
        };
        lockOnProtoAndInstance(geo, "clearWatch", wrappedClear);
      }
    }
  } catch (_) {}

  // --- Notification.requestPermission ---
  try {
    var origReq = typeof Notification !== "undefined" ? captureMethod(Notification, "requestPermission") : null;
    if (typeof origReq === "function") {
      var wrappedReq = function (cb) {
        var self = this === undefined || this === null ? Notification : this;
        return pChain(
          check("notifications"),
          function (decision) {
            var result = decision === "deny" ? "denied" : "granted";
            if (decision === "deny") {
              try { defineProp(Notification, "permission", getterDesc(function () { return "denied"; }, true, true)); } catch (_) {}
              callError(cb, result);
              return result;
            }
            try {
              var r = reflectApply(origReq, self, [cb]);
              return r && typeof r.then === "function" ? r : pResolve(result);
            } catch (_) {
              return result;
            }
          },
          function () { callError(cb, "denied"); return "denied"; },
        );
      };
      try { defineProp(Notification, "requestPermission", dataDesc(wrappedReq, false, false, true)); } catch (_) {
        try { Notification.requestPermission = wrappedReq; } catch (__) {}
      }
    }
  } catch (_) {}

  // --- navigator.clipboard (read / write / readText / writeText) ---
  try {
    var clip = navigator.clipboard;
    if (clip) {
      var wrap = function (name, perm) {
        var orig = captureMethod(clip, name);
        if (typeof orig !== "function") return;
        var wrappedClip = function () {
          var self = this === undefined || this === null ? clip : this;
          var args = arguments;
          return pChain(
            check(perm),
            function (decision) {
              if (decision === "deny") throw notAllowed("Clipboard " + name + " denied");
              return reflectApply(orig, self, args);
            },
            function () { throw notAllowed("Clipboard " + name + " denied"); },
          );
        };
        lockOnProtoAndInstance(clip, name, wrappedClip);
      };
      wrap("read", "clipboard-read");
      wrap("readText", "clipboard-read");
      wrap("write", "clipboard-write");
      wrap("writeText", "clipboard-write");
    }
  } catch (_) {}

  // --- navigator.permissions.query — read-side. Force the wrapper's view of
  // state through us so a query() honoured a "raise" policy returns "denied"
  // (matching the wrapper rejection) and a "ask-human" returns "prompt" (the
  // native query would otherwise see the CDP "prompt" setting and skip our
  // recording). Falls back to native when the queried name isn't one we govern.
  try {
    var permsApi = navigator.permissions;
    var origQuery = captureMethod(permsApi, "query");
    if (permsApi && typeof origQuery === "function") {
      var wrappedQuery = function (desc) {
        var self = this === undefined || this === null ? permsApi : this;
        var name = desc && desc.name;
        if (typeof origObserve === "function") {
          try {
            var obsPayload = origCreate(null);
            obsPayload.permission = name;
            obsPayload.origin = location.origin;
            origObserve(origJsonStringify(obsPayload));
          } catch (_) {}
        }
        return reflectApply(origQuery, self, [desc]);
      };
      lockOnProtoAndInstance(permsApi, "query", wrappedQuery);
    }
  } catch (_) {}
})();`;
