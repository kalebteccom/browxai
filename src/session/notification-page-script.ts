// Per-session notification policy — browser-realm page script. Realm (2) of the
// notification policy: the init-script string that runs *in the page* to wrap
// the global `Notification` constructor. This is browser-only JS (no TS
// syntax) and its exact text is the serialization contract passed to
// `addInitScript` / `page.evaluate` — do not inline or transform it.
//
// Leaf file: imports nothing from the barrel so the attach adapter and the
// barrel can both depend on it without an import cycle.
//
// Init-script wraps the global `Notification` constructor (and preserves the
// static `requestPermission` / `permission` getters so the `permission_policy`
// wrappers — already injected by `session/permission.ts` — keep working
// untouched). The two policies compose; coordination is by-construction:
// `permission_policy` only touches `Notification.requestPermission`, this
// module only touches `new Notification(...)`.

/** Init script that wraps the page-side `Notification` constructor. Stringified
 *  so it can be passed to `addInitScript` and `page.evaluate`. Browser-only JS
 *  — no TS syntax. Re-injected on `framenavigated` (idempotent: guards on
 *  `window.__browx_notification_installed`).
 *
 *  The wrapper consults `window.__browx_notification_check({title, body, …})`
 *  (an exposeBinding callable from page context) — it returns `"allow" |
 *  "deny"`. The server's binding implementation records the construction +
 *  (for `ask-human`) blocks on the bridge before answering.
 *
 *  IMPORTANT: this script does NOT touch `Notification.requestPermission` or
 *  the `Notification.permission` static getter — those are owned by
 *  `session/permission.ts` (permission_policy). Coordination is by-
 *  construction: each script owns disjoint surface area. */
export const NOTIFICATION_PAGE_SCRIPT = `(() => {
  if (window.__browx_notification_installed) return;
  if (typeof Notification === "undefined") return;
  window.__browx_notification_installed = true;

  var OrigNotification = Notification;
  var OrigPromise = Promise;
  var OrigError = Error;
  var origTypeError = TypeError;
  var reflectApply = Reflect.apply;
  var origPromiseThen = OrigPromise.prototype.then;
  function pResolve(v) {
    return new OrigPromise(function (resolve) { resolve(v); });
  }
  function pThen(p, ok, err) {
    return new OrigPromise(function (resolve, reject) {
      try {
        reflectApply(origPromiseThen, p, [
          function (v) {
            try { resolve(ok ? ok(v) : v); } catch (e) { reject(e); }
          },
          function (e) {
            if (!err) { reject(e); return; }
            try { resolve(err(e)); } catch (e2) { reject(e2); }
          },
        ]);
      } catch (e) {
        if (err) {
          try { resolve(err(e)); } catch (e2) { reject(e2); }
        } else {
          reject(e);
        }
      }
    });
  }
  var OrigString = String;
  var defineProp = Object.defineProperty;
  var origCreate = Object.create;
  var origObjectKeys = Object.keys;
  var origJsonStringify = JSON.stringify;
  var origReqPerm = typeof OrigNotification.requestPermission === "function"
    ? OrigNotification.requestPermission
    : null;
  var origCheck = typeof window.__browx_notification_check === "function"
    ? window.__browx_notification_check
    : null;

  function dataDesc(value, writable, configurable, enumerable) {
    var d = origCreate(null);
    d.value = value;
    d.writable = writable;
    d.configurable = configurable;
    d.enumerable = enumerable;
    return d;
  }
  function getterDesc(get, configurable, enumerable) {
    var d = origCreate(null);
    d.get = get;
    d.configurable = configurable;
    d.enumerable = enumerable;
    return d;
  }

  // Closure-protected sync decision (defaults to "deny" — fail closed). The
  // single non-writable, non-configurable updater seals the per-state token on
  // first call from notification-attach.ts and authenticates every later call.
  // Page JS cannot flip window.__browx_notification_sync_decision = "allow"
  // to skip policy handling.
  var syncDecision = "deny";
  var syncToken = null;
  var syncSealed = false;
  function normalizeDecision(d) {
    return d === "allow" || d === "deny" || d === "raise" ? d : "deny";
  }
  try {
    defineProp(
      window,
      "__browx_notification_sync_decision",
      getterDesc(function () { return syncDecision; }, false, false),
    );
  } catch (_) {}
  try {
    defineProp(
      window,
      "__browx_notif_update",
      dataDesc(
        function (t, d) {
          if (typeof t !== "string" || t.length === 0) return false;
          if (!syncSealed) {
            syncSealed = true;
            syncToken = t;
            syncDecision = normalizeDecision(d);
            return true;
          }
          if (t === syncToken) {
            syncDecision = normalizeDecision(d);
            return true;
          }
          return false;
        },
        false,
        false,
        false,
      ),
    );
  } catch (_) {}

  function check(payload) {
    if (typeof origCheck !== "function") return pResolve("deny");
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
    var e = new OrigError(msg || "notification denied by browxai notificationPolicy");
    try { e.name = "NotAllowedError"; } catch (_) {}
    return e;
  }
  function snapshotOptions(options) {
    var snap = origCreate(null);
    if (!options || (typeof options !== "object" && typeof options !== "function")) return snap;
    var rawBody = options.body;
    if (rawBody !== undefined) snap.body = OrigString(rawBody);
    var rawIcon = options.icon;
    if (rawIcon !== undefined) snap.icon = OrigString(rawIcon);
    var rawTag = options.tag;
    if (rawTag !== undefined) snap.tag = OrigString(rawTag);
    var rawData = options.data;
    if (rawData !== undefined) snap.data = rawData;
    var rawDir = options.dir;
    if (rawDir !== undefined) snap.dir = OrigString(rawDir);
    var rawLang = options.lang;
    if (rawLang !== undefined) snap.lang = OrigString(rawLang);
    var rawBadge = options.badge;
    if (rawBadge !== undefined) snap.badge = OrigString(rawBadge);
    var rawImage = options.image;
    if (rawImage !== undefined) snap.image = OrigString(rawImage);
    var rawSilent = options.silent;
    if (rawSilent !== undefined) snap.silent = !!rawSilent;
    var rawReqInt = options.requireInteraction;
    if (rawReqInt !== undefined) snap.requireInteraction = !!rawReqInt;
    var rawRenotify = options.renotify;
    if (rawRenotify !== undefined) snap.renotify = !!rawRenotify;
    var rawTs = options.timestamp;
    if (typeof rawTs === "number") snap.timestamp = rawTs;
    var rawVibrate = options.vibrate;
    if (rawVibrate !== undefined) snap.vibrate = rawVibrate;
    var rawActions = options.actions;
    if (rawActions !== undefined) snap.actions = rawActions;
    return snap;
  }

  // The constructed instance is a plain object whose prototype is set to
  // \`OrigNotification.prototype\` AFTER own-property assignment, so
  // accessor-only props on the platform prototype (\`title\`, \`body\`, etc.)
  // don't intercept our \`this.title = ...\` writes. (Setting them via
  // assignment with the prototype already in place throws TypeError in
  // headless Chromium — \`Notification.prototype.title\` is getter-only.)
  function ProxyNotification(title, options) {
    if (!new.target) {
      throw new origTypeError(
        "Failed to construct 'Notification': Please use the 'new' operator",
      );
    }
    var safeTitle = OrigString(title);
    var snap = snapshotOptions(options);
    var bodyVal = snap.body !== undefined ? snap.body : "";
    var iconVal = snap.icon !== undefined ? snap.icon : "";
    var tagVal = snap.tag !== undefined ? snap.tag : "";
    var dataVal = snap.data !== undefined ? snap.data : null;
    var payload = origCreate(null);
    payload.title = safeTitle;
    if (bodyVal) payload.body = bodyVal;
    if (iconVal) payload.icon = iconVal;
    if (tagVal) payload.tag = tagVal;
    payload.origin = location.origin;

    // SYNC throw timing — read the closure-protected decision hint. Spec
    // requires \`new Notification(...)\` to throw synchronously on failure.
    // The async \`check()\` below still records the call (and does the
    // ask-human dance); the sync hint is purely for the throw timing.
    if (syncDecision === "deny" || syncDecision === "raise") {
      // Still record the attempt before throwing.
      try { check(payload); } catch (_) {}
      throw notAllowed(syncDecision === "raise"
        ? "notification raised: set notificationPolicy"
        : "Notification denied by browxai notificationPolicy");
    }

    // Build the stub-as-this. Own data properties first; THEN set the
    // prototype so getter-only inherited accessors don't intercept writes.
    var listeners = origCreate(null);
    var realRef = null;
    var pendingClose = false;
    defineProp(this, "title", dataDesc(safeTitle, true, true, true));
    defineProp(this, "body", dataDesc(bodyVal, true, true, true));
    defineProp(this, "icon", dataDesc(iconVal, true, true, true));
    defineProp(this, "tag", dataDesc(tagVal, true, true, true));
    defineProp(this, "data", dataDesc(dataVal, true, true, true));
    var self = this;
    defineProp(this, "close", dataDesc(function () {
      if (realRef) { try { realRef.close(); } catch (_) {} return; }
      pendingClose = true;
    }, true, true, false));
    defineProp(this, "addEventListener", dataDesc(function (ev, cb) {
      (listeners[ev] = listeners[ev] || []).push(cb);
      if (realRef && realRef.addEventListener) { try { realRef.addEventListener(ev, cb); } catch (_) {} }
    }, true, true, false));
    defineProp(this, "removeEventListener", dataDesc(function (ev, cb) {
      var arr = listeners[ev]; if (!arr) return;
      var i = arr.indexOf(cb); if (i >= 0) arr.splice(i, 1);
      if (realRef && realRef.removeEventListener) { try { realRef.removeEventListener(ev, cb); } catch (_) {} }
    }, true, true, false));

    // ask-human / allow: dispatch the policy check + (if allowed) construct
    // the real native Notification and route the page's listeners to it.
    pThen(check(payload), function (decision) {
      if (decision !== "allow") return;
      try {
        var real = new OrigNotification(safeTitle, snap);
        realRef = real;
        var evNames = origObjectKeys(listeners);
        for (var j = 0; j < evNames.length; j++) {
          var ev = evNames[j];
          var list = listeners[ev];
          for (var i = 0; i < list.length; i++) {
            try { real.addEventListener(ev, list[i]); } catch (_) {}
          }
        }
        if (pendingClose) { try { real.close(); } catch (_) {} }
      } catch (_) {
        // Browser refused (e.g. \`Notification.permission === "denied"\`
        // because permission_policy denied). The stub remains a no-op,
        // matching the deny branch.
      }
    }, function () {});

    void self; // referenced via closure above
  }
  // Use a fresh prototype object — NOT \`OrigNotification.prototype\`, whose
  // accessor-only properties (\`title\`, \`body\`, \`tag\`, etc.) would intercept
  // our writes on \`this\` via the prototype chain (\`TypeError: Cannot set
  // property title of #<Notification> which has only a getter\` in headless
  // Chromium). Trade-off: \`instanceof Notification\` returns false for our
  // stub; apps rarely runtime-check that, and the alternative (overriding
  // the platform prototype's accessors) is messier + version-fragile.
  ProxyNotification.prototype = {};
  try {
    if (OrigNotification.prototype) {
      defineProp(
        OrigNotification.prototype,
        "constructor",
        dataDesc(ProxyNotification, false, false, false),
      );
    }
  } catch (_) {}
  // Preserve the static surface — permission_policy owns these. Forward
  // every static read/write to the original constructor so the existing
  // \`permission_policy\` wrapper script still wraps \`requestPermission\` /
  // observes \`permission\` unchanged.
  try {
    defineProp(
      ProxyNotification,
      "permission",
      getterDesc(function () { return OrigNotification.permission; }, true, true),
    );
  } catch (_) {}
  ProxyNotification.requestPermission = function () {
    if (typeof origReqPerm !== "function") return pResolve("denied");
    return reflectApply(origReqPerm, OrigNotification, arguments);
  };
  try { ProxyNotification.maxActions = OrigNotification.maxActions; } catch (_) {}

  try {
    // Replace and lock the global non-writable and non-configurable where the
    // platform allows it so page scripts cannot restore or shadow Notification.
    defineProp(window, "Notification", dataDesc(ProxyNotification, false, false, false));
  } catch (_) {
    try { window.Notification = ProxyNotification; } catch (__) {}
  }
})();`;
