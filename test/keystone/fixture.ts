// Zero-dependency fixture for the headless-CI keystone. A Node built-in `http`
// server (no network, no extra deps) serving a small self-contained page that
// exercises the non-trivial primitives the non-Claude run covered:
//
//   - a stable test-attribute target            → find() tier-1 / stability
//   - a text input with a post-write value       → fill() ActionResult.element
//   - a *custom* combobox/listbox (not <select>) → choose_option()
//   - a repeated row grid with known text        → text_search() presence/absence
//   - a fixed-geometry box                       → inspect() box/style
//
// Plus an `/echo` route that renders whatever `Cookie` header it received into
// a `data-testid`-tagged element, so the keystone can prove two sessions have
// isolated cookie jars (set in A, absent in B).

import { createServer, type Server } from "node:http";
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import { AddressInfo } from "node:net";

const PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>browxai keystone fixture</title>
<style>
  #status-box { width: 200px; height: 80px; }
  .hidden { display: none; }
</style></head>
<body>
  <header><h1>Keystone Fixture</h1></header>
  <main>
    <form id="entry" onsubmit="return false">
      <label for="task">Task</label>
      <input data-testid="task-input" id="task" name="task" type="text" />

      <!-- custom combobox: NOT a native <select> -->
      <div class="combo">
        <button data-testid="type-select" id="typeBtn" aria-haspopup="listbox"
                aria-expanded="false" onclick="toggleList()">
          <span data-testid="type-display" id="typeDisplay">Choose type</span>
        </button>
        <ul role="listbox" id="typeList" class="hidden" aria-label="Type">
          <li role="option" data-value="alpha" onclick="pick('Alpha')">Alpha</li>
          <li role="option" data-value="beta"  onclick="pick('Beta')">Beta</li>
          <li role="option" data-value="gamma" onclick="pick('Gamma')">Gamma</li>
        </ul>
      </div>

      <button data-testid="save-btn" id="save" type="button"
              onclick="document.getElementById('saved').textContent='Saved OK'">
        Save
      </button>
      <output data-testid="saved-state" id="saved">Unsaved</output>
    </form>

    <!-- bare <a> with href, NO testid - DOM-walk emits role of the bare tag
         which is NOT a valid ARIA role token, so buildSelectorHint falls
         through to a role-locator that Playwright cannot resolve. Pre-v0.2.1
         the per-candidate probe loop would auto-wait the actionTimeout
         window on this hint. Targeted by the find wall-clock regression
         assertion. -->
    <a href="#">More info link</a>

    <!-- Same bare anchor, out of the accessibility tree: aria-hidden makes
         Chromium mark the container AND its descendants ignored, so the a11y
         tier reports nothing here and the DOM walk is the only tier that sees
         it. That keeps a DOM-only, bare-tag anchor candidate on this page now
         that an element both tiers see is reported once, under its ARIA role.
         No test attribute on purpose: the hint has to fall through the
         role=a[name="..."] tier that Playwright's role engine rejects. -->
    <div aria-hidden="true"><a href="#">Hidden info link</a></div>

    <div data-testid="status-box" id="status-box" role="status">Idle</div>

    <!-- permission_policy keystone: a click drives navigator.geolocation
         which triggers the page-side wrapper installed by attachPermissionPolicy.
         The result text is wired so the keystone assertion can distinguish
         allow (lat/lng present) from deny (error). -->
    <button data-testid="geo-btn" id="geoBtn" type="button"
            onclick="askGeo()">Ask geolocation</button>
    <output data-testid="geo-result" id="geoResult">unset</output>

    <!-- Drop-files keystone: a div that listens for HTML5 drag-drop and
         records the dropped files (names, sizes, types, plus the first
         8 bytes of the first file as base64) into a tagged output. The
         drop_files keystone reads it back to prove the in-page File +
         DataTransfer + dragenter/dragover/drop synthesis actually
         delivers the bytes. -->
    <div data-testid="drop-zone" id="dropZone"
         style="width:240px;height:120px;border:2px dashed #888;padding:8px"
         ondragenter="dzPrevent(event)"
         ondragover="dzPrevent(event)"
         ondrop="onDrop(event)">
      Drop files here
    </div>
    <output data-testid="drop-log" id="dropLog">undropped</output>
    <!-- notification_policy keystone: a click constructs new Notification(...)
         which is intercepted by attachNotificationPolicy's init-script wrapper.
         The button records whether the constructor returned (allow / ask-human)
         or threw NotAllowedError (deny / raise), so the keystone can assert
         the constructor surface tracks the policy. -->
    <button data-testid="notif-btn" id="notifBtn" type="button"
            onclick="showNotif()">Show notification</button>
    <output data-testid="notif-result" id="notifResult">unset</output>
    <!-- fs_picker_policy keystone: a click drives showSaveFilePicker (the
         common "save to disk" flow modern web editors use). The result
         text reports the picker outcome — picker-error (deny/raise),
         got-handle (allow), or wrote-N-bytes once the writable stream
         closed. The agent stages a workspace-rooted destination via
         fs_picker_respond before clicking. -->
    <button data-testid="save-btn-fs" id="saveBtnFs" type="button"
            onclick="askSavePicker()">Save via picker</button>
    <output data-testid="fs-result" id="fsResult">unset</output>

    <!-- device-emulation keystone: one button per Web platform
         device-picker API. Each calls navigator.<api>.requestDevice() and
         writes the outcome ('resolved name=…' / 'rejected name=…' /
         'empty count=…') into a tagged output so the keystone can assert
         the wrapper served the staged catalog (or the user-dismissed
         shape when no catalog is set). -->
    <button data-testid="bt-btn" id="btBtn" type="button"
            onclick="askBluetooth()">Ask Bluetooth</button>
    <output data-testid="bt-result" id="btResult">unset</output>
    <button data-testid="usb-btn" id="usbBtn" type="button"
            onclick="askUsb()">Ask USB</button>
    <output data-testid="usb-result" id="usbResult">unset</output>
    <button data-testid="hid-btn" id="hidBtn" type="button"
            onclick="askHid()">Ask HID</button>
    <output data-testid="hid-result" id="hidResult">unset</output>

    <!-- Touch keystone: a div that records touch events in a tagged
         output so the keystone can assert touchstart / touchend actually fire
         on the real headless browser via the CDP touch pipeline. -->
    <div data-testid="touch-pad" id="touchPad"
         style="width:200px;height:120px;border:1px solid #888;touch-action:none"
         ontouchstart="onTouch(event,'start')"
         ontouchmove="onTouch(event,'move')"
         ontouchend="onTouch(event,'end')">
      Touch me
    </div>
    <output data-testid="touch-log" id="touchLog">untouched</output>

    <table data-testid="record-grid">
      <thead><tr><th>Name</th><th>Type</th></tr></thead>
      <tbody>
        <tr><td data-testid="row-1-name">Persisted Row One</td><td>Alpha</td></tr>
        <tr><td data-testid="row-2-name">Persisted Row Two</td><td>Beta</td></tr>
      </tbody>
    </table>

    <!-- Shadow DOM keystone. Two custom elements with shadow
         roots (open + closed) carrying interactive content the agent
         should be able to discover via shadow_trees + via the pierce-
         aware find / snapshot. -->
    <open-widget id="open-widget"></open-widget>
    <closed-widget id="closed-widget"></closed-widget>
  </main>
  <script>
    function toggleList() {
      var l = document.getElementById('typeList');
      var b = document.getElementById('typeBtn');
      var open = l.classList.toggle('hidden') === false;
      b.setAttribute('aria-expanded', String(open));
    }
    function pick(label) {
      document.getElementById('typeDisplay').textContent = label;
      document.getElementById('typeList').classList.add('hidden');
      document.getElementById('typeBtn').setAttribute('aria-expanded', 'false');
    }
    function dzPrevent(ev) { ev.preventDefault(); ev.stopPropagation(); }
    function onDrop(ev) {
      ev.preventDefault();
      var dt = ev.dataTransfer;
      var files = (dt && dt.files) ? dt.files : [];
      var meta = [];
      var firstHead = '';
      for (var i = 0; i < files.length; i++) {
        var f = files[i];
        meta.push(f.name + ':' + f.type + ':' + f.size);
      }
      // Read first 8 bytes of file[0] as base64 so the keystone can
      // confirm the bytes themselves crossed the boundary.
      function done(b64) {
        document.getElementById('dropLog').textContent =
          'count=' + files.length +
          ' types=' + ((dt && dt.types) ? Array.prototype.slice.call(dt.types).join(',') : '') +
          ' files=' + meta.join('|') +
          ' head8=' + b64;
      }
      if (files.length > 0 && typeof files[0].slice === 'function') {
        var slice = files[0].slice(0, 8);
        var fr = new FileReader();
        fr.onload = function() {
          // FileReader.readAsDataURL → "data:<mime>;base64,<payload>"
          var s = String(fr.result || '');
          var idx = s.indexOf('base64,');
          done(idx >= 0 ? s.slice(idx + 7) : '');
        };
        fr.onerror = function() { done(''); };
        fr.readAsDataURL(slice);
      } else {
        done('');
      }
    }
    var _touchCounts = { start: 0, move: 0, end: 0 };
    var _touchIds = [];
    function onTouch(ev, phase) {
      ev.preventDefault();
      _touchCounts[phase]++;
      // Capture identifiers from changedTouches for the multi-touch keystone.
      for (var i = 0; i < ev.changedTouches.length; i++) {
        var id = ev.changedTouches[i].identifier;
        if (_touchIds.indexOf(id) === -1) _touchIds.push(id);
      }
      document.getElementById('touchLog').textContent =
        'start=' + _touchCounts.start +
        ' move=' + _touchCounts.move +
        ' end=' + _touchCounts.end +
        ' ids=' + _touchIds.join(',');
    }
    function askGeo() {
      var out = document.getElementById('geoResult');
      out.textContent = 'pending';
      if (!navigator.geolocation) { out.textContent = 'no-geo-api'; return; }
      navigator.geolocation.getCurrentPosition(
        function (pos) { out.textContent = 'allowed lat=' + pos.coords.latitude + ' lng=' + pos.coords.longitude; },
        function (err) { out.textContent = 'denied code=' + err.code; }
      );
    }
    function showNotif() {
      var out = document.getElementById('notifResult');
      if (typeof Notification === 'undefined') { out.textContent = 'no-notif-api'; return; }
      try {
        var n = new Notification('hello', { body: 'world', icon: 'i.png', tag: 'kt' });
        out.textContent = 'constructed title=' + n.title;
      } catch (e) {
        out.textContent = 'threw name=' + e.name;
      }
    }
    async function askSavePicker() {
      var out = document.getElementById('fsResult');
      out.textContent = 'pending';
      if (typeof window.showSaveFilePicker !== 'function') {
        out.textContent = 'no-fs-api';
        return;
      }
      try {
        var handle = await window.showSaveFilePicker({ suggestedName: 'keystone.txt' });
        out.textContent = 'got-handle name=' + handle.name;
        var writable = await handle.createWritable();
        var payload = 'keystone-payload-' + Date.now();
        await writable.write(payload);
        await writable.close();
        out.textContent = 'wrote name=' + handle.name + ' bytes=' + payload.length;
      } catch (err) {
        out.textContent = 'picker-error name=' + (err && err.name) + ' msg=' + (err && err.message);
      }
    }
    // Cache API + IndexedDB keystone seeding.
    // Populate one cache storage with a text entry + a binary entry, and
    // one IDB database with a kv store carrying two records. Both run in
    // an IIFE that flips a tagged <output> to "ready" so the keystone can
    // poll until the seeds are in place before exercising the tools.
    (async function seedStorageState() {
      var ready = document.createElement('output');
      ready.setAttribute('data-testid', 'storage-seed-state');
      ready.id = 'storageSeedState';
      ready.textContent = 'pending';
      document.body.appendChild(ready);
      try {
        // -- Cache API: open "v1", put one text entry + one binary entry.
        if (typeof caches !== 'undefined') {
          var c = await caches.open('v1');
          await c.put(
            new Request('/cached/hello.json'),
            new Response('{"hi":"world"}', { status: 200, headers: { 'content-type': 'application/json' } }),
          );
          // 4 bytes of binary (0x89 0x50 0x4e 0x47 = PNG magic).
          var bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
          await c.put(
            new Request('/cached/img.png'),
            new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } }),
          );
        }
        // -- IndexedDB: db "app" with store "kv" (out-of-line key), two records.
        await new Promise(function (resolve, reject) {
          var req = indexedDB.open('app', 1);
          req.onupgradeneeded = function () {
            var db = req.result;
            if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
          };
          req.onsuccess = function () {
            var db = req.result;
            var tx = db.transaction('kv', 'readwrite');
            var s = tx.objectStore('kv');
            s.put({ name: 'Ada' }, 'u1');
            s.put({ name: 'Linus' }, 'u2');
            tx.oncomplete = function () { db.close(); resolve(); };
            tx.onerror = function () { db.close(); reject(tx.error); };
          };
          req.onerror = function () { reject(req.error); };
        });
        ready.textContent = 'ready';
      } catch (e) {
        ready.textContent = 'error msg=' + (e && e.message || e);
      }
    })();

    async function askBluetooth() {
      var out = document.getElementById('btResult');
      out.textContent = 'pending';
      if (!navigator.bluetooth || typeof navigator.bluetooth.requestDevice !== 'function') {
        out.textContent = 'no-bt-api';
        return;
      }
      try {
        var device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true });
        out.textContent = 'resolved name=' + (device && device.name) + ' id=' + (device && device.id);
      } catch (err) {
        out.textContent = 'rejected name=' + (err && err.name);
      }
    }
    async function askUsb() {
      var out = document.getElementById('usbResult');
      out.textContent = 'pending';
      if (!navigator.usb || typeof navigator.usb.requestDevice !== 'function') {
        out.textContent = 'no-usb-api';
        return;
      }
      try {
        var device = await navigator.usb.requestDevice({ filters: [] });
        out.textContent = 'resolved vendorId=' + device.vendorId + ' productName=' + device.productName;
      } catch (err) {
        out.textContent = 'rejected name=' + (err && err.name);
      }
    }
    async function askHid() {
      var out = document.getElementById('hidResult');
      out.textContent = 'pending';
      if (!navigator.hid || typeof navigator.hid.requestDevice !== 'function') {
        out.textContent = 'no-hid-api';
        return;
      }
      try {
        var devices = await navigator.hid.requestDevice({ filters: [] });
        if (!devices.length) {
          out.textContent = 'empty count=0';
        } else {
          out.textContent = 'resolved count=' + devices.length + ' first=' + devices[0].productName;
        }
      } catch (err) {
        out.textContent = 'rejected name=' + (err && err.name);
      }
    }
    // Shadow DOM keystone fixtures.
    // open-widget: attachShadow({mode:"open"}) — Element.shadowRoot returns
    // the root, so Playwright / page-side JS / dom-walk can all pierce it.
    customElements.define('open-widget', class extends HTMLElement {
      connectedCallback() {
        var root = this.attachShadow({ mode: 'open' });
        root.innerHTML = '<button data-testid="open-widget-cta">Open Shadow CTA</button>';
      }
    });
    // closed-widget: attachShadow({mode:"closed"}) — Element.shadowRoot
    // returns null. The CDP DOM.getDocument({pierce:true}) path is the
    // only way to introspect the subtree.
    customElements.define('closed-widget', class extends HTMLElement {
      connectedCallback() {
        var root = this.attachShadow({ mode: 'closed' });
        root.innerHTML = '<button data-testid="closed-widget-cta">Closed Shadow CTA</button>';
      }
    });
  </script>
</body>
</html>`;

// Page hosting two iframes: one same-origin (served from this server's
// /child route) and one cross-origin-ish (a `data:` URL — opaque origin,
// hits the same OOPIF code path on Chromium). Exercises
// frame-scoped snapshot/find/action through the keystone.
const IFRAME_HOST = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>iframe host</title></head>
<body>
  <main>
    <h1 data-testid="host-title">Host</h1>
    <button data-testid="host-btn">Top-level Save</button>
    <iframe data-testid="same-origin-iframe" name="same" src="/child"></iframe>
    <iframe data-testid="data-iframe" name="data"
      srcdoc="<button data-testid='inside-data'>Inside Data</button>"></iframe>
  </main>
</body>
</html>`;

// Challenge-detection fixtures. Each reproduces the PUBLIC markers of one gate
// shape so the keystone drives the real page-side marker function against real
// Chromium. No vendor code, no solving path — these are static stand-ins for
// what the gate serves.
const CLOUDFLARE_INTERSTITIAL = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Just a moment...</title>
<script src="/cdn-cgi/challenge-platform/h/b/jsd"></script></head>
<body>
  <h1>Verifying you are human. This may take a few seconds.</h1>
  <p>example.test needs to review the security of your connection before proceeding.</p>
</body>
</html>`;

const TURNSTILE_LOGIN = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Sign in</title></head>
<body>
  <form id="login" onsubmit="return false">
    <label for="email">Email</label>
    <input data-testid="login-email" id="email" name="email" type="text" />
    <div class="cf-turnstile" data-sitekey="1x00000000000000000000AA">Verify you are human</div>
    <button data-testid="login-submit" type="submit">Sign in</button>
  </form>
</body>
</html>`;

const ANUBIS_INTERSTITIAL = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Making sure you're not a bot!</title>
<script src="/.within.website/x/cmd/anubis/static/js/main.mjs"></script></head>
<body>
  <h1>Making sure you're not a bot!</h1>
  <p>Calculating...</p>
</body>
</html>`;

const CHILD_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>child</title></head>
<body>
  <button data-testid="child-save">Child Save</button>
  <input data-testid="child-input" type="text" />
  <output data-testid="child-state">child-idle</output>
  <script>
    var btn = document.querySelector('[data-testid="child-save"]');
    btn.addEventListener('click', function() {
      document.querySelector('[data-testid="child-state"]').textContent = 'child-saved';
    });
  </script>
</body>
</html>`;

//  interactive-WS keystone — page opens a WebSocket against the
// fixture's `/ws` echo endpoint, then writes:
//   - every received message into `#ws-log` (newline-joined)
//   - the open/closed state into `#ws-state`
// The page does NOT call `.send()` on its own past the initial "hello" —
// the keystone drives `ws_send` from the server side and asserts the echo
// arrives. For `ws_intercept`, the page emits its own message after a
// short delay so the server can intercept it before the page handler runs.
const WS_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>ws keystone</title></head>
<body>
<output data-testid="ws-state" id="ws-state">idle</output>
<pre data-testid="ws-log" id="ws-log"></pre>
<button data-testid="ws-trigger" id="ws-trigger" onclick="trigger()">trigger</button>
<script>
  var sock = new WebSocket("ws://" + location.host + "/ws");
  var log = document.getElementById("ws-log");
  sock.addEventListener("open", function () {
    document.getElementById("ws-state").textContent = "open";
    sock.send("hello");
  });
  sock.addEventListener("message", function (ev) {
    log.textContent += ev.data + "\\n";
  });
  sock.addEventListener("close", function () {
    document.getElementById("ws-state").textContent = "closed";
  });
  function trigger() { sock.send("INTERCEPT_ME"); }
</script>
</body>
</html>`;

//  workers keystone — the page constructs a real Web Worker (built
// from a `Blob` so we don't need a separate served script), wires `onmessage`
// to write every received frame into `#worker-log` (newline-joined), and
// exposes a button that posts an "INTERCEPT_ME" string into the worker. The
// worker simply echoes back any message it receives prefixed with `echo:`.
// This is enough to prove `workers_list` sees `ww-N`, `worker_message_send`
// drives the worker's `onmessage`, and `worker_messages_read` drains the
// page-side ring of FROM-worker frames.
const WORKERS_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>workers keystone</title></head>
<body>
<output data-testid="worker-state" id="worker-state">idle</output>
<pre data-testid="worker-log" id="worker-log"></pre>
<button data-testid="worker-trigger" id="worker-trigger" onclick="trigger()">trigger</button>
<script>
  // Build the worker from a Blob so the fixture stays self-contained.
  var workerSrc = [
    "self.addEventListener('message', function (ev) {",
    "  self.postMessage('echo:' + ev.data);",
    "});",
    "self.postMessage('worker-ready');",
  ].join("\\n");
  var blob = new Blob([workerSrc], { type: "application/javascript" });
  var url = URL.createObjectURL(blob);
  var w = new Worker(url);
  var log = document.getElementById("worker-log");
  w.addEventListener("message", function (ev) {
    log.textContent += ev.data + "\\n";
    if (ev.data === "worker-ready") {
      document.getElementById("worker-state").textContent = "ready";
    }
  });
  function trigger() { w.postMessage("page-said-hi"); }
</script>
</body>
</html>`;

// Secret-cut keystone — page text longer than its caps. `#tok` is a plain text
// input (no placeholder, no aria-label), so the DOM walk names it by its value;
// `#hidden-tok` sits under aria-hidden, so only the DOM walk sees it. `#post`
// sends the worker a message with `#tok`'s value at offset 3,990, and the
// worker posts it straight back into the page-side ring.
const SECRET_CUT_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>secret cut</title>
<style>
  #tok { position: absolute; left: 10px; top: 10px; width: 300px; height: 30px; }
  #hidden-wrap { position: absolute; left: 10px; top: 60px; }
  #post { position: absolute; left: 10px; top: 110px; }
</style></head>
<body>
<input id="tok" type="text" />
<div id="hidden-wrap" aria-hidden="true"><input id="hidden-tok" type="text" /></div>
<button id="post" type="button" onclick="post()">post</button>
<output id="worker-state">idle</output>
<script>
  var src = "self.addEventListener('message', function (ev) { self.postMessage(ev.data); });";
  var w = new Worker(URL.createObjectURL(new Blob([src], { type: "application/javascript" })));
  w.addEventListener("message", function () {
    document.getElementById("worker-state").textContent = "echoed";
  });
  function post() {
    var v = document.getElementById("tok").value;
    w.postMessage(new Array(3991).join("x") + v + new Array(101).join("y"));
  }
</script>
</body>
</html>`;

// Service-worker keystone — the page registers `/sw.js` (scope `/`), and once
// the worker is active posts it "ping". The worker answers the sender with
// "pong:ping" through `client.postMessage`; the page's own `message` listener
// writes the reply into `#sw-state`, and `worker_messages_read` returns it from
// the page-side service-worker ring. A message `worker_message_send` dispatches
// into the worker has no `source`, so the worker answers every window client it
// can see instead (the page is not controlled by the worker it just registered,
// hence `includeUncontrolled`). `/sw.js` is served from the same loopback
// origin (a secure context), as the registration requires.
const SW_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>service worker keystone</title></head>
<body>
<output data-testid="sw-state" id="sw-state">idle</output>
<script>
  navigator.serviceWorker.addEventListener("message", function (ev) {
    document.getElementById("sw-state").textContent = String(ev.data);
  });
  navigator.serviceWorker.register("/sw.js").then(function () {
    return navigator.serviceWorker.ready;
  }).then(function (reg) {
    document.getElementById("sw-state").textContent = "active";
    reg.active.postMessage("ping");
  });
</script>
</body>
</html>`;

const SW_SCRIPT = `self.addEventListener("message", function (ev) {
  var reply = "pong:" + ev.data;
  if (ev.source) {
    ev.source.postMessage(reply);
    return;
  }
  self.clients.matchAll({ includeUncontrolled: true, type: "window" }).then(function (list) {
    list.forEach(function (client) { client.postMessage(reply); });
  });
});
`;

// sw_intercept_fetch keystone. `/sw-fetch.js` answers `/sw-answer` from its own
// request for `/sw-upstream`, and leaves every other request alone. The page says
// "controlled" once that worker controls it.
const SW_FETCH_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>service worker fetch keystone</title></head>
<body>
<output data-testid="sw-state" id="sw-state">idle</output>
<script>
  function show() {
    if (navigator.serviceWorker.controller)
      document.getElementById("sw-state").textContent = "controlled";
  }
  navigator.serviceWorker.addEventListener("controllerchange", show);
  navigator.serviceWorker.register("/sw-fetch.js").then(show);
</script>
</body>
</html>`;

const SW_FETCH_SCRIPT = `self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (ev) { ev.waitUntil(self.clients.claim()); });
self.addEventListener("fetch", function (ev) {
  if (new URL(ev.request.url).pathname !== "/sw-answer") return;
  ev.respondWith(fetch("/sw-upstream").then(function (r) { return r.json(); }).then(function (upstream) {
    return Response.json({ fromServiceWorker: true, upstream: upstream });
  }));
});
`;

//  overflow_detect keystone — a page deliberately constructed to
// trip each of the four overflow detectors exactly once:
//
//   - `layout`              → #ks-layout: overflow:auto, content larger than box
//   - `clipped`             → #ks-clipped: overflow:hidden, content overruns
//   - `text-ellipsis`       → #ks-ellipsis: text-overflow:ellipsis, content longer than width
//   - `viewport-horizontal` → #ks-wide: 200vw element on the body
//
// Also: a fully off-screen `clipped` element (#ks-offscreen) the
// `scope:"viewport"` test asserts gets skipped. The page sets `width:100vw`
// on body so the viewport-horizontal check fires reliably.
// Table-shaped, semantically thin markup — the Hacker News shape. The layout is
// `<table>`/`<td>` with a `<nav>`-less top bar of bare `<a href>` links, so the
// CDP a11y tree carries almost no interactive nodes and `find` candidates arrive
// from the DOM-walk fallback with the bare HTML tag in `role`. That is the only
// configuration in which the tag-vs-ARIA-role resolution is observable; a mocked
// a11y tree cannot reproduce it.
const THIN_A11Y_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>thin a11y keystone</title></head>
<body>
<center>
<table id="hnmain" width="85%">
  <tbody>
    <tr>
      <td>
        <nav id="topbar" data-testid="top-navigation-bar">
          <table><tbody><tr><td>
            <a href="/news">Hacker News</a>
            <a href="/newest">new</a> |
            <a href="/front" data-testid="past">past</a> |
            <a href="/newcomments">comments</a> |
            <a href="/ask">ask</a> |
            <a href="/show">show</a> |
            <a href="/jobs">jobs</a> |
            <a href="/submit">submit</a>
          </td></tr></tbody></table>
        </nav>
        <!-- A DOM-only element: the a11y tier exposes it as a nameless
             generic, which the serialiser emits no line for, so the tier merge
             refuses to fold the DOM walk's entry into it and the entry keeps
             its own [from-dom] line. It is the fixture's bare-tag candidate —
             every other element here is reported once, by the a11y tier, under
             its ARIA role. -->
        <div id="dom-only" data-testid="dom-only-widget" tabindex="0"
             style="width:40px;height:20px"></div>
      </td>
    </tr>
    <tr>
      <td>
        <table><tbody>
          <tr><td>1.</td><td><a href="/item?id=1">A story about the past</a></td></tr>
          <tr><td>2.</td><td><a href="/item?id=2">Another story</a></td></tr>
        </tbody></table>
      </td>
    </tr>
  </tbody>
</table>
</center>
</body></html>`;

// example.com's markup: no landmarks, no test attributes, one link inside a
// paragraph inside a bare `<div>`. The page a first-time user snapshots, so the
// snapshot-interactive keystone pins that its link reaches the a11y tier.
const EXAMPLE_DOMAIN_PAGE = `<!doctype html>
<html>
<head>
    <title>Example Domain</title>
    <meta charset="utf-8" />
    <meta http-equiv="Content-type" content="text/html; charset=utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style type="text/css">
    body { background-color: #f0f0f2; margin: 0; padding: 0;
        font-family: -apple-system, system-ui, BlinkMacSystemFont, "Segoe UI", "Open Sans", "Helvetica Neue", Helvetica, Arial, sans-serif; }
    div { width: 600px; margin: 5em auto; padding: 2em; background-color: #fdfdff; border-radius: 0.5em; }
    a:link, a:visited { color: #38488f; text-decoration: none; }
    @media (max-width: 700px) { div { margin: 0 auto; width: auto; } }
    </style>
</head>
<body>
<div>
    <h1>Example Domain</h1>
    <p>This domain is for use in illustrative examples in documents. You may use this
    domain in literature without prior coordination or asking for permission.</p>
    <p><a href="https://www.iana.org/domains/example">More information...</a></p>
</div>
</body>
</html>`;

// A portal home page of the Wikipedia / GitHub / browxai.com kind: a banner with
// a logo link, a nav, a search form and a sign-in link, a main region with a
// heading, a content list, and a footer of links. Landmarks and links only, no
// test attributes, so the a11y tier is the one that has to carry it.
const PORTAL_HOME_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Portal home</title></head>
<body>
  <header>
    <a href="/" aria-label="Home"><span>Portal</span></a>
    <nav aria-label="Primary">
      <ul>
        <li><a href="/docs">Docs</a></li>
        <li><a href="/pricing">Pricing</a></li>
        <li><a href="/blog">Blog</a></li>
      </ul>
    </nav>
    <form role="search" action="/search">
      <label for="q">Search</label>
      <input id="q" name="q" type="search" placeholder="Search the portal" />
      <button type="submit">Go</button>
    </form>
    <a href="/login">Sign in</a>
  </header>
  <main>
    <h1>Welcome to the portal</h1>
    <p>Pick a topic to get started.</p>
    <ul>
      <li><a href="/topics/one">First topic</a></li>
      <li><a href="/topics/two">Second topic</a></li>
    </ul>
  </main>
  <footer>
    <a href="/about">About</a>
    <a href="/privacy">Privacy</a>
  </footer>
</body></html>`;

// Interactive content parked under wrappers Chromium marks `ignored` in the CDP
// accessibility tree. Three shapes, all real:
//   - `role="presentation"` div          → ignored `<none>`, button exposed
//   - layout `<table role="presentation">` → ignored table/row/cell chain, button exposed
//   - `aria-hidden="true"` container     → container AND descendants ignored
// `<html>` / `<body>` are ignored (`uninteresting`) on every page, so the whole
// page already sits under an ignored node. Pinned by the a11y-ignored-subtree
// keystone: the exposed buttons must reach the snapshot through the a11y tier,
// the aria-hidden one must not.
const IGNORED_WRAPPER_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>ignored wrapper keystone</title></head>
<body>
  <div role="presentation">
    <button data-testid="presentational-btn" type="button"
            onclick="document.getElementById('log').textContent='presentational-clicked'">
      Presentational Child
    </button>
  </div>
  <table role="presentation"><tbody><tr><td>
    <button data-testid="layout-table-btn" type="button">Layout Table Child</button>
  </td></tr></tbody></table>
  <ul role="presentation">
    <li role="presentation"><a href="#deep">Presentational List Link</a></li>
  </ul>
  <div aria-hidden="true">
    <button data-testid="aria-hidden-btn" type="button">Aria Hidden Child</button>
  </div>
  <output id="log" data-testid="wrapper-log">unclicked</output>
</body></html>`;

// The two snapshot tiers seeing the same page. Every element here is reached by
// BOTH the CDP accessibility tree and the page-side DOM walk, so before the
// backend-node-id join each one appeared twice with two unrelated refs.
//
// Three shapes, all load-bearing for the tier-dedup keystone:
//   - one anchor — must yield exactly one ref, and that ref must click
//   - two buttons with the SAME role, the SAME accessible name and the SAME
//     test attribute, differing only in position and in state. Merging them
//     would hand an agent one ref for two buttons, so they must stay two — and
//     the `disabled` on the second is how the keystone tells the two lines
//     apart without trusting the ref numbering.
//   - a `tabindex` div with a test attribute and no accessible name. The a11y
//     tier exposes it as a nameless `generic` the serialiser emits no line for,
//     so the DOM walk's own `[from-dom]` line is the only one the agent gets
//     and the merge must leave it alone.
const TIER_DEDUP_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>tier dedup keystone</title></head>
<body>
  <nav>
    <a href="#dedup-target" id="dedup-anchor"
       onclick="document.getElementById('dedup-log').textContent='anchor-clicked'">Only Once</a>
  </nav>
  <section id="first-panel">
    <button type="button" data-testid="save-btn"
            onclick="document.getElementById('dedup-log').textContent='first-save'">Save</button>
  </section>
  <section id="second-panel">
    <button type="button" data-testid="save-btn" disabled>Save</button>
  </section>
  <div tabindex="0" data-testid="opaque-widget" style="width:40px;height:20px"></div>
  <output id="dedup-log" data-testid="dedup-log">unclicked</output>
  <p id="dedup-target">target</p>
</body></html>`;

// Ten markable elements for the screenshot_marks keystone, all inside the
// default viewport. Six named buttons come from the accessibility tier. Four
// nameless `tabindex` tiles with a test attribute come from the DOM walk alone
// (`[from-dom]`), so their refs resolve through the ref table's locator record
// with no accessible role/name to fall back on. The tiles are a fixed 60x24 so
// the keystone can check the box size against a known value.
const MARKS_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>marks keystone</title>
<style>
  body { margin: 16px; font: 14px sans-serif; }
  .row { display: flex; gap: 12px; margin-bottom: 16px; }
  .tile { width: 60px; height: 24px; background: #ddd; }
</style>
</head>
<body>
  <div class="row">
    <button type="button" id="mark-btn-alpha">Alpha</button>
    <button type="button" id="mark-btn-bravo">Bravo</button>
    <button type="button" id="mark-btn-charlie">Charlie</button>
    <button type="button" id="mark-btn-delta">Delta</button>
    <button type="button" id="mark-btn-echo">Echo</button>
    <button type="button" id="mark-btn-foxtrot">Foxtrot</button>
  </div>
  <div class="row">
    <div class="tile" tabindex="0" id="mark-tile-1" data-testid="mark-tile-1"></div>
    <div class="tile" tabindex="0" id="mark-tile-2" data-testid="mark-tile-2"></div>
    <div class="tile" tabindex="0" id="mark-tile-3" data-testid="mark-tile-3"></div>
    <div class="tile" tabindex="0" id="mark-tile-4" data-testid="mark-tile-4"></div>
  </div>
</body></html>`;

// A documentation page shaped like the one that broke `find`: one real search
// button whose accessible name does not contain the query's words in order, and
// prose that says "button" and "search" over and over. Chromium emits a
// `StaticText` node per text run, each scoring a phrase match on the bare word,
// so before the role filter the five candidate slots went to `StaticText` and
// the button was not in the result at all.
const FIND_STATICTEXT_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>find statictext keystone</title></head>
<body>
  <nav>
    <button type="button" id="site-search"
            onclick="document.getElementById('find-log').textContent='search-clicked'">
      Search (Command+K)
    </button>
  </nav>
  <main>
    <h2>Buttons</h2>
    <p>button</p>
    <p>button</p>
    <p>search</p>
    <p>search button</p>
    <ul><li>button</li><li>button</li><li>search button</li></ul>
    <p><code>button</code></p>
  </main>
  <output id="find-log" data-testid="find-log">unclicked</output>
</body></html>`;

// Words that sit in a plain paragraph, a heading, and an image known by its alt text.
const PLAIN_TEXT_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>plain text keystone</title></head>
<body>
  <h1>Harbour notes</h1>
  <p>The ferry leaves at nine.</p>
  <img alt="Lighthouse at dusk" width="40" height="40"
       src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"
       onclick="document.getElementById('image-log').textContent='image-clicked'">
  <output id="image-log" data-testid="image-log">unclicked</output>
</body></html>`;

const OVERFLOW_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>overflow keystone</title>
<style>
  html, body { margin: 0; padding: 0; }
  body { font: 14px sans-serif; }
  #ks-layout {
    overflow: auto;
    height: 50px;
    width: 200px;
    border: 1px solid #888;
  }
  #ks-layout-inner { width: 100%; height: 200px; background: linear-gradient(#eef, #cce); }
  #ks-clipped {
    overflow: hidden;
    width: 100px;
    height: 30px;
    border: 1px solid #888;
    white-space: nowrap;
  }
  #ks-clipped-inner { display: inline-block; width: 300px; background: #fcc; }
  #ks-ellipsis {
    display: inline-block;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    width: 80px;
    border: 1px solid #888;
    vertical-align: top;
  }
  #ks-wide {
    width: 200vw;
    height: 4px;
    background: #f00;
  }
  /* Off-screen clipped element — used to validate scope:viewport skips it. */
  #ks-offscreen {
    position: absolute;
    top: 5000px;
    left: 0;
    width: 100px;
    height: 30px;
    overflow: hidden;
  }
  #ks-offscreen-inner { width: 400px; height: 60px; display: inline-block; }
</style></head>
<body>
  <h1 data-testid="ks-title">Overflow Keystone</h1>

  <div data-testid="ks-layout" id="ks-layout">
    <div id="ks-layout-inner">tall content inside an auto-scroll box</div>
  </div>

  <div data-testid="ks-clipped" id="ks-clipped">
    <span data-testid="ks-clipped-inner" id="ks-clipped-inner">this content is wider than the box and clipped</span>
  </div>

  <span data-testid="ks-ellipsis" id="ks-ellipsis">this is a very long sentence that will definitely truncate</span>

  <div data-testid="ks-wide" id="ks-wide"></div>

  <div data-testid="ks-offscreen" id="ks-offscreen">
    <span data-testid="ks-offscreen-inner" id="ks-offscreen-inner">off-screen content also overflows</span>
  </div>
</body>
</html>`;

//  canvas keystone — a fixture page with a real `<canvas>` painted
// with a recognizable pattern (red square top-left, blue square bottom-
// right) so `canvas_capture` round-trips through Chromium with predictable
// bytes. Also wires mousedown/mousemove/mouseup listeners on the canvas
// that record an event log into a tagged output so the `gesture_chain`
// keystone can assert the page-side events fire.
const CANVAS_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>canvas keystone</title>
<style>
  html, body { margin: 0; padding: 0; }
  #canvas-target { display: block; border: 1px solid #888; }
</style></head>
<body>
  <h1 data-testid="kc-title">Canvas Keystone</h1>
  <canvas data-testid="kc-canvas" id="canvas-target" width="64" height="64"></canvas>
  <output data-testid="kc-event-log" id="event-log">none</output>
  <script>
    var c = document.getElementById('canvas-target');
    var ctx = c.getContext('2d');
    // Background — opaque white so getImageData has predictable RGBA.
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 64, 64);
    // Red square top-left 8x8 — exact channel values, easy to assert.
    ctx.fillStyle = 'rgb(255,0,0)';
    ctx.fillRect(0, 0, 8, 8);
    // Blue square bottom-right 8x8.
    ctx.fillStyle = 'rgb(0,0,255)';
    ctx.fillRect(56, 56, 8, 8);
    // Event log — record mousedown / mousemove / mouseup counts so the
    // gesture_chain keystone can confirm the page-side listeners fired.
    var counts = { down: 0, move: 0, up: 0 };
    function bump(k) {
      counts[k]++;
      document.getElementById('event-log').textContent =
        'down=' + counts.down + ' move=' + counts.move + ' up=' + counts.up;
    }
    c.addEventListener('mousedown', function() { bump('down'); });
    c.addEventListener('mousemove', function() { bump('move'); });
    c.addEventListener('mouseup', function() { bump('up'); });
    // Stage a synthetic app-side viewport global so the canvas_world_to_screen
    // discovery probe has a deterministic shape to match. The keystone's
    // explicit-mode test asserts math on a known transform; this global
    // lets a future discovery-mode keystone (or an adopter walking the
    // BYO-vision example) confirm the probe sees what's documented.
    window.app = window.app || {};
    window.app.viewport = { zoom: 2.0, center: { x: -50, y: -30 } };
  </script>
</body>
</html>`;

// --  perf fixtures ---------------------------------------------------
//
// Three pages + two static asset routes that together exercise:
//   - perf_audit: a page with intentionally dead CSS (90% unused selectors),
//     a known long task in inline JS, and an oversize image-ish data URL.
//   - coverage_*: a page that loads a separate small JS file whose half of
//     the code is dead, and a CSS file with unused selectors.
//   - layout_thrash_trace: a page with a rAF loop that thrashes layout by
//     alternating writes/reads of offsetHeight.

const PERF_DEAD_CSS = `
/* used: only .used appears in markup */
.used { color: blue; padding: 4px; border: 1px solid #888; }
/* dead bulk — purgeable */
.dead-1 { color: red; }
.dead-2 { color: green; }
.dead-3 { color: orange; }
.dead-4 { display: flex; flex-direction: column; }
.dead-5 { background: #ddd; padding: 10px; margin: 4px; }
.dead-6 { transform: rotate(15deg) translateX(20px); }
.dead-7 { font-family: "Helvetica Neue", Arial, sans-serif; }
.dead-8 { box-shadow: 0 4px 8px rgba(0,0,0,0.2); }
.dead-9 { grid-template-columns: repeat(3, 1fr); }
.dead-10 { background: linear-gradient(45deg, red, blue, green); }
.dead-11 { animation: fade 2s ease-in-out infinite; }
.dead-12 { backdrop-filter: blur(8px); }
.dead-13 { clip-path: polygon(0 0, 100% 0, 100% 100%, 0 100%); }
.dead-14 { mask-image: linear-gradient(black, transparent); }
.dead-15 { will-change: transform, opacity; }
@keyframes fade { 0% { opacity: 0 } 50% { opacity: 1 } 100% { opacity: 0 } }
`;

const PERF_DEAD_JS = `
// used: the page calls usedFn() on load
function usedFn() {
  document.title = "loaded";
  return 42;
}
// dead bulk — never called
function deadFn1(a, b) { return a + b * 2; }
function deadFn2(s) { return s.split("").reverse().join(""); }
function deadFn3(arr) { return arr.filter((x) => x > 0).map((x) => x * 2); }
function deadFn4(o) { return Object.keys(o).sort(); }
function deadFn5(n) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(i * i);
  return out;
}
function deadFn6(s, sep) { return s.split(sep).join("|"); }
function deadFn7(a, b) { return [...a, ...b].sort(); }
usedFn();
`;

// Forces ten layouts on load, then asks for a font 400 ms later.
const LATE_FONT_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>late-font keystone</title></head>
<body>
  <p id="p">loading</p>
  <script>
    const p = document.getElementById("p");
    for (let i = 0; i < 10; i++) {
      p.style.padding = i + "px";
      void p.offsetHeight;
    }
    setTimeout(() => {
      new FontFace("Late", "url(/late.woff2)").load().catch(() => undefined).then(() => {
        p.textContent = "font asked for";
      });
    }, 400);
  </script>
</body>
</html>`;

const PERF_AUDIT_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>perf-audit keystone</title>
<link rel="stylesheet" href="/perf-dead.css">
<script src="/perf-dead.js"></script>
</head>
<body>
  <h1 data-testid="perf-title" class="used">perf audit fixture</h1>
  <p>This page deliberately ships dead CSS + dead JS + a long task.</p>
  <script>
    // Long task: synchronous loop ~120ms to trip long-tasks.
    (function longTask() {
      const start = performance.now();
      let acc = 0;
      while (performance.now() - start < 120) {
        for (let i = 0; i < 10000; i++) acc += Math.sqrt(i);
      }
      window._longTaskAcc = acc;
    })();
  </script>
</body>
</html>`;

// Direct-dispatch keystone — a view whose target subtree is torn down and
// rebuilt on a timer while a rAF loop saturates the main thread with forced
// layout. That combination is what defeats Playwright's locator path AND its
// `force: true` recovery: every resolution through the locator engine lands on
// a node that has already been replaced. `?churn=0` freezes it so the same page
// serves the static posture checks (an overlay-covered target and a disabled
// target, neither of which direct dispatch may activate).
const UNSETTLED_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>unsettled layout keystone</title>
<style>
  html, body { margin: 0; padding: 0; font: 14px sans-serif; }
  #churn-host { position: relative; height: 120px; }
  #churn-target { position: absolute; top: 40px; left: 40px; width: 180px; height: 44px; }
  #covered-host { position: relative; height: 120px; }
  #covered-target { position: absolute; top: 40px; left: 40px; width: 180px; height: 44px; }
  #cover { position: absolute; top: 0; left: 0; width: 360px; height: 120px; background: #cfd8ff; }
  #filler div { padding: 2px; }
</style>
</head>
<body>
  <h1 data-testid="unsettled-title">Unsettled layout fixture</h1>
  <div id="churn-host"></div>
  <div data-testid="dispatch-log" id="dispatch-log">clicks=0 trusted=none seq=</div>

  <div id="covered-host">
    <button data-testid="covered-target" id="covered-target">Covered</button>
    <div data-testid="cover" id="cover"></div>
  </div>
  <div data-testid="covered-log" id="covered-log">covered=0</div>

  <button data-testid="disabled-target" id="disabled-target" disabled>Disabled</button>
  <div data-testid="disabled-log" id="disabled-log">disabled=0</div>

  <div id="filler"></div>
  <script>
    const params = new URLSearchParams(location.search);
    const churnOn = params.get("churn") !== "0";
    // Wall-clock spin per frame, so the starvation does not depend on CPU speed:
    // a slow box makes each frame cost more, never less. 40 ms leaves only a few
    // ms of main-thread time between frames. The target is replaced on every
    // frame (everyMs 0), far inside the 5 s click budget.
    const burnMs = Number(params.get("burn") || 40);
    const everyMs = Number(params.get("every") || 0);

    const state = { clicks: 0, trusted: null, seq: [] };
    window.__ksDispatch = state;
    const host = document.getElementById("churn-host");
    const log = document.getElementById("dispatch-log");

    function render() {
      log.textContent =
        "clicks=" + state.clicks + " trusted=" + state.trusted + " seq=" + state.seq.join(",");
    }

    // Delegated on the host so the readout survives the subtree rebuild, and
    // records the whole pointer sequence so the keystone can prove the full
    // pointerdown -> mousedown -> pointerup -> mouseup -> click chain fired.
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      host.addEventListener(type, function (e) {
        if (state.seq.indexOf(type) === -1) state.seq.push(type);
        if (type === "click") {
          state.clicks++;
          state.trusted = e.isTrusted;
        }
        render();
      });
    }

    document.getElementById("covered-target").addEventListener("click", function () {
      const el = document.getElementById("covered-log");
      el.textContent = "covered=" + (Number(el.textContent.split("=")[1]) + 1);
    });
    document.getElementById("disabled-target").addEventListener("click", function () {
      const el = document.getElementById("disabled-log");
      el.textContent = "disabled=" + (Number(el.textContent.split("=")[1]) + 1);
    });

    function mkTarget() {
      const b = document.createElement("button");
      b.id = "churn-target";
      b.setAttribute("data-testid", "churn-target");
      b.textContent = "Send";
      host.appendChild(b);
      return b;
    }
    mkTarget();

    const filler = document.getElementById("filler");
    for (let i = 0; i < 400; i++) {
      const d = document.createElement("div");
      d.textContent = "row " + i;
      filler.appendChild(d);
    }

    let lastSwap = 0;
    function frame(t) {
      if (t - lastSwap >= everyMs) {
        lastSwap = t;
        const old = document.getElementById("churn-target");
        if (old) old.remove();
        mkTarget();
      }
      // Box never settles, so Playwright's stability check never converges.
      document.getElementById("churn-target").style.transform =
        "translateX(" + ((t / 7) % 9).toFixed(2) + "px)";
      // Saturate the main thread with forced synchronous layout so the injected
      // locator-engine script is starved between its resolve and its measure.
      const end = performance.now() + burnMs;
      let n = 0;
      while (performance.now() < end) {
        filler.style.paddingTop = (n % 3) + "px";
        n += filler.offsetHeight ? 1 : 1;
      }
      requestAnimationFrame(frame);
    }
    if (churnOn) requestAnimationFrame(frame);
  </script>
</body>
</html>`;

// Row-evidence page — a table and a labelled listbox, so a click on a cell or a
// list item has a repeated container (<tr>, <li>) and an owning control
// (role=listbox) among its ancestors. The probe walk starts at the target's
// parent, so the list targets are spans inside each <li>. Clicking a cell
// marks it, which changes the row text between the pre- and post-action probes.
const ROW_EVIDENCE_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>row evidence</title></head>
<body>
  <table>
    <tbody>
      <tr><td id="cell-alice" onclick="this.textContent = 'Alice (picked)'">Alice</td><td>Admin</td></tr>
      <tr><td id="cell-bob">Bob</td><td>Viewer</td></tr>
    </tbody>
  </table>
  <ul role="listbox" aria-label="Fruit">
    <li><span id="item-apple">Apple</span> <small>ripe</small></li>
    <li><span id="item-pear">Pear</span> <small>hard</small></li>
  </ul>
</body>
</html>`;

const LAYOUT_THRASH_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>layout-thrash keystone</title>
<style>
  .row { display: block; padding: 4px; border-bottom: 1px solid #ccc; }
</style>
</head>
<body>
  <h1 data-testid="thrash-title">Layout thrash fixture</h1>
  <div id="container"></div>
  <script>
    // Build N rows + an rAF loop that forces synchronous layout by
    // alternating writes/reads of offsetHeight.
    const container = document.getElementById("container");
    for (let i = 0; i < 30; i++) {
      const d = document.createElement("div");
      d.className = "row";
      d.textContent = "row " + i;
      container.appendChild(d);
    }
    let cycles = 0;
    function thrashOnce() {
      const rows = container.children;
      for (let i = 0; i < rows.length; i++) {
        // Write...
        rows[i].style.padding = (4 + (cycles % 3)) + "px";
        // ...then read — forces sync layout.
        const _ = rows[i].offsetHeight;
        rows[i].setAttribute("data-h", String(_));
      }
      cycles++;
      window._thrashCycles = cycles;
      // Keep cycling long enough that a downstream trace started AFTER
      // navigation still catches forced-layout events inside its window.
      if (cycles < 1000) requestAnimationFrame(thrashOnce);
    }
    requestAnimationFrame(thrashOnce);
  </script>
</body>
</html>`;

function echoPage(cookie: string): string {
  // Render the received Cookie header verbatim into a tagged element. No
  // template injection risk for the keystone's own controlled values; still
  // escape the basics defensively.
  const safe = cookie.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>echo</title></head><body>
<span data-testid="cookie-echo">COOKIE=${safe || "NONE"}</span>
</body></html>`;
}

/**
 * Poll `predicate` until it returns true, then resolve. Throws once `timeoutMs`
 * passes. Use it instead of a fixed sleep when a test waits for something to
 * happen: the bound is only paid on failure, so it can be generous.
 */
export async function waitFor(
  predicate: () => boolean | Promise<boolean>,
  opts: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<void> {
  const { timeoutMs = 10_000, intervalMs = 50, what = "condition" } = opts;
  const end = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() > end) throw new Error(`${what} not met within ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export interface Fixture {
  url: string;
  /** Requests served so far, keyed `METHOD /path` (query string dropped). */
  hits: Record<string, number>;
  close: () => Promise<void>;
}

// Minimal RFC 6455 echo server — text frames only. We don't take on a
// `ws` runtime dep just for the keystone; the protocol surface we need
// (single-frame text in, single-frame text out, masked client→server,
// unmasked server→client) is small and self-contained.
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function wsHandshake(key: string): string {
  const accept = createHash("sha1")
    .update(key + WS_GUID)
    .digest("base64");
  return [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${accept}`,
    "\r\n",
  ].join("\r\n");
}

/** Parse one client→server text frame from a buffer. Returns null if the
 *  buffer doesn't yet contain a full frame. Only text (opcode 0x1) +
 *  control-frame close (0x8) are handled — enough for the echo path. */
function parseFrame(buf: Buffer): { opcode: number; payload: string; consumed: number } | null {
  if (buf.length < 2) return null;
  const b0 = buf[0]!;
  const b1 = buf[1]!;
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < off + 2) return null;
    len = buf.readUInt16BE(off);
    off += 2;
  } else if (len === 127) {
    if (buf.length < off + 8) return null;
    // 64-bit length — for the keystone path we cap at 32-bit
    len = Number(buf.readBigUInt64BE(off));
    off += 8;
  }
  let mask: Buffer | undefined;
  if (masked) {
    if (buf.length < off + 4) return null;
    mask = buf.subarray(off, off + 4);
    off += 4;
  }
  if (buf.length < off + len) return null;
  const data = buf.subarray(off, off + len);
  const unmasked = mask ? Buffer.from(data.map((b, i) => b ^ mask[i % 4]!)) : Buffer.from(data);
  return { opcode, payload: unmasked.toString("utf-8"), consumed: off + len };
}

/** Build a server→client text frame (unmasked, single-fragment). */
function buildTextFrame(payload: string): Buffer {
  const data = Buffer.from(payload, "utf-8");
  const len = data.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x81, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, data]);
}

function handleUpgrade(
  req: { headers: Record<string, string | string[] | undefined> },
  socket: Duplex,
): void {
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string") {
    socket.end();
    return;
  }
  socket.write(wsHandshake(key));
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    // Drain any complete frames.
    for (;;) {
      const f = parseFrame(buf);
      if (!f) return;
      buf = buf.subarray(f.consumed);
      if (f.opcode === 0x8) {
        // close — reply with a close frame and end.
        socket.end(Buffer.from([0x88, 0x00]));
        return;
      }
      if (f.opcode === 0x1) {
        // text — echo it back (prefixed so the keystone can tell direction).
        socket.write(buildTextFrame(`echo:${f.payload}`));
      }
    }
  });
  socket.on("error", () => undefined);
}

/** Start the fixture on an ephemeral loopback port. Routes:
 *   GET /                 → the primitives page; `?setcookie=1` also sets `ks`
 *   GET /echo             → renders the request's Cookie header (isolation)
 *   GET /challenge-*      → the three challenge-marker pages (detection keystone)
 *   GET /ws-page          → page that opens a WebSocket against /ws
 *   GET /sw-page          → page that registers /sw.js and pings it
 *   GET /sw.js            → service worker that answers a message with "pong:<data>"
 *   GET /sw-fetch-page    → page controlled by /sw-fetch.js
 *   GET /sw-fetch.js      → service worker that answers /sw-answer from /sw-upstream
 *   GET /sw-upstream      → `{"source":"network"}`
 *   GET /thin-a11y-page   → table-shaped markup with a thin a11y tree
 *   GET /ignored-wrapper-page → interactive content under CDP-ignored wrappers
 *   GET /example-domain-page → example.com's markup, one link in a paragraph
 *   GET /portal-home-page → banner, nav, search form, main list and footer links
 *   GET /find-statictext-page → one real button buried in prose that repeats its words
 *   GET /plain-text-page  → a heading, a paragraph and an image with alt text
 *   GET /tier-dedup-page  → elements both snapshot tiers see, for the tier join
 *   GET /marks-page       → ten markable elements, six a11y buttons and four DOM-only tiles
 *   WS  /ws               → RFC 6455 echo (text frames only)
 */
export async function startFixture(): Promise<Fixture> {
  const hits: Record<string, number> = {};
  const server: Server = createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://localhost");
    const hitKey = `${req.method ?? "GET"} ${u.pathname}`;
    hits[hitKey] = (hits[hitKey] ?? 0) + 1;
    if (u.pathname === "/echo") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(echoPage(req.headers.cookie ?? ""));
      return;
    }
    if (u.pathname === "/challenge-cloudflare") {
      res.writeHead(503, {
        "content-type": "text/html; charset=utf-8",
        "cf-mitigated": "challenge",
      });
      res.end(CLOUDFLARE_INTERSTITIAL);
      return;
    }
    if (u.pathname === "/challenge-turnstile") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(TURNSTILE_LOGIN);
      return;
    }
    if (u.pathname === "/challenge-anubis") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(ANUBIS_INTERSTITIAL);
      return;
    }
    if (
      u.pathname.startsWith("/cdn-cgi/challenge-platform/") ||
      u.pathname.startsWith("/.within.website/")
    ) {
      // The gates' own scripts: served empty so the fixture pages load cleanly.
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end("");
      return;
    }
    if (u.pathname === "/with-iframe") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(IFRAME_HOST);
      return;
    }
    if (u.pathname === "/child") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(CHILD_PAGE);
      return;
    }
    if (u.pathname === "/ws-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(WS_PAGE);
      return;
    }
    if (u.pathname === "/workers-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(WORKERS_PAGE);
      return;
    }
    if (u.pathname === "/secret-cut-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(SECRET_CUT_PAGE);
      return;
    }
    if (u.pathname === "/sw-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(SW_PAGE);
      return;
    }
    if (u.pathname === "/sw.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(SW_SCRIPT);
      return;
    }
    if (u.pathname === "/sw-fetch-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(SW_FETCH_PAGE);
      return;
    }
    if (u.pathname === "/sw-fetch.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(SW_FETCH_SCRIPT);
      return;
    }
    if (u.pathname === "/sw-upstream") {
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
      res.end(JSON.stringify({ source: "network" }));
      return;
    }
    if (u.pathname === "/thin-a11y-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(THIN_A11Y_PAGE);
      return;
    }
    if (u.pathname === "/ignored-wrapper-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(IGNORED_WRAPPER_PAGE);
      return;
    }
    if (u.pathname === "/example-domain-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(EXAMPLE_DOMAIN_PAGE);
      return;
    }
    if (u.pathname === "/portal-home-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PORTAL_HOME_PAGE);
      return;
    }
    if (u.pathname === "/plain-text-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PLAIN_TEXT_PAGE);
      return;
    }
    if (u.pathname === "/tier-dedup-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(TIER_DEDUP_PAGE);
      return;
    }
    if (u.pathname === "/marks-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(MARKS_PAGE);
      return;
    }
    if (u.pathname === "/find-statictext-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(FIND_STATICTEXT_PAGE);
      return;
    }
    if (u.pathname === "/overflow-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(OVERFLOW_PAGE);
      return;
    }
    if (u.pathname === "/canvas-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(CANVAS_PAGE);
      return;
    }
    if (u.pathname === "/perf-audit-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PERF_AUDIT_PAGE);
      return;
    }
    if (u.pathname === "/late-font-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(LATE_FONT_PAGE);
      return;
    }
    if (u.pathname === "/late.woff2") {
      // Not a usable font: the audit reads the request, not the glyphs.
      res.writeHead(200, { "content-type": "font/woff2", "cache-control": "no-store" });
      res.end("late");
      return;
    }
    if (u.pathname === "/perf-dead.css") {
      // No Cache-Control header — exercises the cache-opportunities analyser.
      res.writeHead(200, { "content-type": "text/css; charset=utf-8" });
      res.end(PERF_DEAD_CSS);
      return;
    }
    if (u.pathname === "/perf-dead.js") {
      res.writeHead(200, { "content-type": "application/javascript; charset=utf-8" });
      res.end(PERF_DEAD_JS);
      return;
    }
    if (u.pathname === "/unsettled-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(UNSETTLED_PAGE);
      return;
    }
    if (u.pathname === "/row-evidence-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(ROW_EVIDENCE_PAGE);
      return;
    }
    if (u.pathname === "/layout-thrash-page") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(LAYOUT_THRASH_PAGE);
      return;
    }
    const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
    if (u.pathname === "/" && u.searchParams.get("setcookie") === "1") {
      // session-scoped cookie (no Expires) — lives in that context's jar only
      headers["set-cookie"] = "ks=present; Path=/; SameSite=Lax";
    }
    res.writeHead(u.pathname === "/" ? 200 : 404, headers);
    res.end(u.pathname === "/" ? PAGE : "<!doctype html><title>404</title>not found");
  });

  server.on("upgrade", (req, socket) => {
    const u = new URL(req.url ?? "/", "http://localhost");
    if (u.pathname === "/ws") handleUpgrade(req, socket);
    else socket.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    hits,
    close: () =>
      new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  };
}
