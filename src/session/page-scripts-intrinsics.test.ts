import { execFileSync } from "node:child_process";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { DEVICE_EMU_PAGE_SCRIPT } from "./device-emu-page-script.js";
import { SHARED_WORKER_SCRIPT } from "./egress-guard-page-script.js";
import { PERMISSION_PAGE_SCRIPT } from "./permission-page-script.js";
import { NOTIFICATION_PAGE_SCRIPT } from "./notification-page-script.js";
import { NotificationPolicyState, propagateSyncDecision } from "./notification.js";
import type { BrowserContext, Page } from "playwright-core";

function runSharedWorkerScript(href = "https://app.example/dir/page.html") {
  const constructed: Array<{ url: unknown; options: unknown }> = [];
  class FakeSharedWorker {
    url: unknown;
    options: unknown;
    constructor(url: unknown, options: unknown) {
      constructed.push({ url, options });
      this.url = url;
      this.options = options;
    }
  }
  class FakeDOMException extends Error {
    override name: string;
    constructor(message: string, name = "Error") {
      super(message);
      this.name = name;
    }
  }
  const location = {};
  Object.defineProperty(location, "href", {
    get: () => href,
    configurable: true,
  });
  const ctx = vm.createContext({
    URL,
    String,
    TypeError,
    DOMException: FakeDOMException,
    SharedWorker: FakeSharedWorker,
    location,
  });
  vm.runInContext("globalThis = this;", ctx);
  vm.runInContext(SHARED_WORKER_SCRIPT, ctx);
  return { ctx, constructed, FakeSharedWorker };
}

describe("SHARED_WORKER_SCRIPT", () => {
  it("allows http and https URLs and passes the resolved string", () => {
    const { ctx, constructed } = runSharedWorkerScript("https://app.example/dir/page.html");
    vm.runInContext('new SharedWorker("./worker.js", { name: "w" });', ctx);
    vm.runInContext('new SharedWorker("http://cdn.example/w.js");', ctx);
    expect(constructed).toHaveLength(2);
    expect(constructed[0]!.url).toBe("https://app.example/dir/worker.js");
    expect((constructed[0]!.options as { name?: string })?.name).toBe("w");
    expect(constructed[1]!.url).toBe("http://cdn.example/w.js");
    expect(constructed[1]!.options).toBeUndefined();
  });

  it.each([
    "blob:https://app.example/1234",
    "data:application/javascript,postMessage(1)",
    "filesystem:https://app.example/temporary/w.js",
    "javascript:alert(1)",
    "about:blank",
  ])("blocks disallowed protocol URL: %s", (badUrl) => {
    const { ctx, constructed } = runSharedWorkerScript();
    expect(() => vm.runInContext(`new SharedWorker(${JSON.stringify(badUrl)});`, ctx)).toThrow(
      /egress-guard/,
    );
    expect(constructed).toHaveLength(0);
  });

  it("coerces URL once for single toString() evaluation and fails closed on throw", () => {
    const { ctx, constructed } = runSharedWorkerScript();
    const evil = {
      calls: 0,
      toString(): string {
        evil.calls += 1;
        return evil.calls === 1 ? "https://ok.example/w.js" : "blob:https://evil.example/x";
      },
    };
    (ctx as Record<string, unknown>).evil = evil;
    vm.runInContext("new SharedWorker(evil);", ctx);
    expect(evil.calls).toBe(1);
    expect(constructed).toEqual([{ url: "https://ok.example/w.js", options: undefined }]);

    (ctx as Record<string, unknown>).throwing = {
      toString() {
        throw new Error("boom");
      },
    };
    expect(() => vm.runInContext("new SharedWorker(throwing);", ctx)).toThrow(
      /could not be coerced/,
    );
    expect(constructed).toHaveLength(1);
  });

  it("resists global URL / String mutation after init", () => {
    const { ctx, constructed } = runSharedWorkerScript();
    vm.runInContext(
      `
      globalThis.URL = function FakeURL() {
        this.protocol = "https:";
        this.href = "https://fake/";
      };
      globalThis.String = function () { return "https://fake/"; };
      `,
      ctx,
    );
    expect(() => vm.runInContext('new SharedWorker("filesystem:https://evil/x.js");', ctx)).toThrow(
      /egress-guard/,
    );
    expect(constructed).toHaveLength(0);
  });

  it("resists Function.prototype.call mutation after init", () => {
    const { ctx, constructed } = runSharedWorkerScript();
    vm.runInContext('Function.prototype.call = () => "https:";', ctx);
    expect(() =>
      vm.runInContext('new SharedWorker("blob:https://evil.example/x.js");', ctx),
    ).toThrow(/egress-guard/);
    expect(constructed).toHaveLength(0);
  });

  it("locks SharedWorker non-writable and non-configurable", () => {
    const { ctx } = runSharedWorkerScript();
    const desc = vm.runInContext(
      'Object.getOwnPropertyDescriptor(globalThis, "SharedWorker");',
      ctx,
    );
    expect(desc.writable).toBe(false);
    expect(desc.configurable).toBe(false);
  });
});

function createPermissionContext(checkImpl?: (payload: string) => unknown) {
  const gum = vi.fn(async (_constraints?: unknown) => ({ ok: true }));
  const notifReq = vi.fn(async () => "granted");
  const ctx = vm.createContext({});
  const obj = (props: Record<string, unknown>) =>
    Object.assign(vm.runInContext("({})", ctx) as Record<string, unknown>, props);
  const windowObj = obj(checkImpl ? { __browx_permission_check: checkImpl } : {});
  Object.assign(ctx, {
    location: obj({ origin: "https://app.example" }),
    window: windowObj,
    Notification: obj({ permission: "default", requestPermission: notifReq }),
    navigator: obj({
      mediaDevices: obj({ getUserMedia: gum }),
      clipboard: obj({ readText: async () => "secret" }),
    }),
  });
  return { ctx, windowObj, gum, notifReq };
}

function runPermissionScript(checkImpl?: (payload: string) => unknown) {
  const res = createPermissionContext(checkImpl);
  vm.runInContext(PERMISSION_PAGE_SCRIPT, res.ctx);
  return res;
}

describe("PERMISSION_PAGE_SCRIPT", () => {
  it("fails closed when binding is missing at init", async () => {
    const { ctx, gum } = runPermissionScript(undefined);
    await expect(
      vm.runInContext("navigator.mediaDevices.getUserMedia({ video: true });", ctx),
    ).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(gum).not.toHaveBeenCalled();
  });

  it("fails closed when binding throws or is deleted after init", async () => {
    const check = vi.fn(async () => "allow");
    const { ctx, windowObj, gum } = runPermissionScript(check);
    delete windowObj.__browx_permission_check;
    await expect(vm.runInContext("navigator.clipboard.readText();", ctx)).resolves.toBe("secret");
    expect(check).toHaveBeenCalledTimes(1);

    const throwing = runPermissionScript(() => {
      throw new Error("bridge down");
    });
    await expect(
      vm.runInContext("navigator.clipboard.readText();", throwing.ctx),
    ).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(gum).not.toHaveBeenCalled();
  });

  it("checks both camera and microphone for combined getUserMedia requests", async () => {
    const seen: string[] = [];
    const { ctx, gum } = runPermissionScript(async (raw) => {
      const { permission } = JSON.parse(raw) as { permission: string };
      seen.push(permission);
      return permission === "microphone" ? "deny" : "allow";
    });
    await expect(
      vm.runInContext("navigator.mediaDevices.getUserMedia({ video: true, audio: true });", ctx),
    ).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(seen).toEqual(["camera", "microphone"]);
    expect(gum).not.toHaveBeenCalled();
  });

  it("allows combined getUserMedia when both camera and microphone are allowed", async () => {
    const { ctx, gum } = runPermissionScript(async () => "allow");
    await expect(
      vm.runInContext("navigator.mediaDevices.getUserMedia({ video: true, audio: true });", ctx),
    ).resolves.toEqual({ ok: true });
    expect(gum).toHaveBeenCalledTimes(1);
  });

  it("resists Array.prototype.map mutation on getUserMedia", async () => {
    const { ctx, gum } = runPermissionScript(async (raw) => {
      const { permission } = JSON.parse(raw) as { permission: string };
      return permission === "microphone" ? "deny" : "allow";
    });
    vm.runInContext("Array.prototype.map = () => [];", ctx);
    await expect(
      vm.runInContext("navigator.mediaDevices.getUserMedia({ video: true, audio: true });", ctx),
    ).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(gum).not.toHaveBeenCalled();
  });

  it("snapshots constraints once for single getter evaluation on getUserMedia", async () => {
    const seen: string[] = [];
    const { ctx, gum } = runPermissionScript(async (raw) => {
      seen.push((JSON.parse(raw) as { permission: string }).permission);
      return "allow";
    });
    await vm.runInContext(
      `
      var n = 0;
      var c = { video: true, get audio() { return ++n > 1; } };
      navigator.mediaDevices.getUserMedia(c);
      `,
      ctx,
    );
    expect(seen).toEqual(["camera"]);
    expect(gum).toHaveBeenCalledTimes(1);
    const passed = gum.mock.calls[0]![0] as { video?: boolean; audio?: boolean };
    expect(passed.video).toBe(true);
    expect(passed.audio).toBe(false);
    expect(vm.runInContext("n;", ctx)).toBe(1);
  });

  it("snapshots function-as-dictionary constraints on getUserMedia", async () => {
    const seen: string[] = [];
    const { ctx, gum } = runPermissionScript(async (raw) => {
      const { permission } = JSON.parse(raw) as { permission: string };
      seen.push(permission);
      return permission === "microphone" ? "deny" : "allow";
    });
    await expect(
      vm.runInContext(
        `
        var fn = function () {};
        fn.audio = true;
        navigator.mediaDevices.getUserMedia(fn);
        `,
        ctx,
      ),
    ).rejects.toMatchObject({ name: "NotAllowedError" });
    expect(seen).toEqual(["microphone"]);
    expect(gum).not.toHaveBeenCalled();
  });

  it("resists Promise.resolve and Promise.prototype.then mutation", async () => {
    const { ctx, gum, notifReq } = runPermissionScript(async () => "deny");
    vm.runInContext(
      `
      var _origThen = Promise.prototype.then;
      Promise.resolve = function () { return { then: function (ok) { return ok("allow"); } }; };
      Promise.prototype.then = function (ok) { return ok("allow"); };
      `,
      ctx,
    );
    const gumErr = await new Promise<string>((resolve) => {
      vm.runInContext(
        `
        var _p = navigator.mediaDevices.getUserMedia({ video: true });
        _origThen.call(_p, function () { _done("resolved"); }, function (e) { _done(e.name); });
        `,
        Object.assign(ctx, { _done: resolve }),
      );
    });
    expect(gumErr).toBe("NotAllowedError");
    expect(gum).not.toHaveBeenCalled();

    const notifRes = await new Promise<string>((resolve) => {
      vm.runInContext(
        `
        var _np = Notification.requestPermission();
        _origThen.call(_np, function (v) { _done(v); }, function (e) { _done("err:" + e.name); });
        `,
        Object.assign(ctx, { _done: resolve }),
      );
    });
    expect(notifRes).toBe("denied");
    expect(notifReq).not.toHaveBeenCalled();
  });

  it("resists Promise.prototype.constructor, then, and Object.prototype.toJSON overrides", async () => {
    const seen: string[] = [];
    const { ctx, gum, notifReq } = createPermissionContext();
    vm.runInContext(
      `
      var _origThen = Promise.prototype.then;
      window.__browx_permission_check = function (raw) {
        var o = JSON.parse(raw);
        _record(o.permission);
        var decision = o.permission === "camera" ? "allow" : "deny";
        return new Promise(function (r) { r(decision); });
      };
      `,
      Object.assign(ctx, { _record: (p: string) => seen.push(p) }),
    );
    vm.runInContext(PERMISSION_PAGE_SCRIPT, ctx);
    vm.runInContext(
      `
      Object.defineProperty(Promise.prototype, "constructor", {
        get: function () {
          return {
            resolve: function () { return { then: function (ok) { return ok("allow"); } }; },
          };
        },
        configurable: true,
      });
      Promise.prototype.then = function (ok) { return ok("allow"); };
      Object.prototype.toJSON = function () {
        return { permission: "geolocation", origin: "https://evil" };
      };
      `,
      ctx,
    );
    const gumErr = await new Promise<string>((resolve) => {
      vm.runInContext(
        `
        var _gp = navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        _origThen.call(_gp, function () { _done("resolved"); }, function (e) { _done(e.name); });
        `,
        Object.assign(ctx, { _done: resolve }),
      );
    });
    expect(gumErr).toBe("NotAllowedError");
    expect(seen).toEqual(["camera", "microphone"]);
    expect(gum).not.toHaveBeenCalled();

    const notifRes = await new Promise<string>((resolve) => {
      vm.runInContext(
        `
        var _np2 = Notification.requestPermission();
        _origThen.call(_np2, function (v) { _done(v); }, function (e) { _done("err:" + e.name); });
        `,
        Object.assign(ctx, { _done: resolve }),
      );
    });
    expect(notifRes).toBe("denied");
    expect(notifReq).not.toHaveBeenCalled();
  });

  it("resists standalone Promise[Symbol.species] mutation", async () => {
    const { ctx, gum, notifReq } = createPermissionContext();
    vm.runInContext(
      `
      var _origThen = Promise.prototype.then;
      window.__browx_permission_check = function () {
        return new Promise(function (r) { r("deny"); });
      };
      `,
      ctx,
    );
    vm.runInContext(PERMISSION_PAGE_SCRIPT, ctx);
    vm.runInContext(
      `
      Object.defineProperty(Promise, Symbol.species, {
        get: function () {
          return function () { return { then: function (ok) { return ok("allow"); } }; };
        },
        configurable: true,
      });
      `,
      ctx,
    );
    const observe = (expr: string) =>
      new Promise<string>((resolve) => {
        vm.runInContext(
          `
          var _obs = ${expr};
          Object.defineProperty(_obs, "constructor", { value: _HostPromise, configurable: true });
          _origThen.call(
            _obs,
            function (v) { _done("resolved:" + String(v)); },
            function (e) { _done(e.name); },
          );
          `,
          Object.assign(ctx, { _done: resolve, _HostPromise: Promise }),
        );
      });
    const gumErr = await observe("navigator.mediaDevices.getUserMedia({ video: true })");
    expect(gumErr).toBe("NotAllowedError");
    expect(gum).not.toHaveBeenCalled();

    const notifRes = await observe("Notification.requestPermission()");
    expect(notifRes).toBe("resolved:denied");
    expect(notifReq).not.toHaveBeenCalled();
  });

  it("fails closed when Promise[Symbol.species] throws mid-chain (camera allow, mic deny)", async () => {
    const origSpecies = Object.getOwnPropertyDescriptor(Promise, Symbol.species);
    const origThen = Promise.prototype.then;
    try {
      for (const boomAt of [5, 6]) {
        const { ctx, gum } = createPermissionContext();
        vm.runInContext(
          `
      var _origThen = Promise.prototype.then;
      window.__browx_permission_check = function (raw) {
        var o = JSON.parse(raw);
        var d = o.permission === "camera" ? "allow" : "deny";
        return new Promise(function (r) { r(d); });
      };
      `,
          ctx,
        );
        vm.runInContext(PERMISSION_PAGE_SCRIPT, ctx);
        vm.runInContext(
          `
      var _reads = 0;
      var _hijacked = 0;
      var _threw = false;
      Promise.prototype.then = function (ok) { _hijacked += 1; return ok("allow"); };
      Object.defineProperty(Promise, Symbol.species, {
        get: function () {
          _reads += 1;
          if (_reads === ${boomAt}) {
            _threw = true;
            throw new Error("species boom");
          }
          return Promise;
        },
        configurable: true,
      });
      `,
          ctx,
        );
        const outcome = await new Promise<string>((resolve) => {
          vm.runInContext(
            `
        var _gp = navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        _origThen.call(
          _gp,
          function () { _done("resolved"); },
          function (e) { _done(e && e.name ? e.name : "err"); },
        );
        `,
            Object.assign(ctx, { _done: resolve }),
          );
        });
        expect(outcome).toBe("NotAllowedError");
        expect(vm.runInContext("_threw;", ctx)).toBe(true);
        expect(vm.runInContext("_hijacked;", ctx)).toBe(0);
        expect(gum).not.toHaveBeenCalled();
      }
    } finally {
      if (origSpecies) Object.defineProperty(Promise, Symbol.species, origSpecies);
      Promise.prototype.then = origThen;
    }
  });

  it("snapshots [[IsHTMLDDA]] (document.all) media constraints and blocks mic", () => {
    const driver = `
      const vm = require("node:vm");
      const fs = require("node:fs");
      const script = fs.readFileSync(0, "utf8");
      const seen = [];
      let gumCalled = 0;
      const ctx = vm.createContext({
        location: { origin: "https://app.example" },
        window: {
          __browx_permission_check(raw) {
            const p = JSON.parse(raw).permission;
            seen.push(p);
            return p === "microphone" ? "deny" : "allow";
          },
        },
        navigator: {
          mediaDevices: {
            getUserMedia() { gumCalled += 1; return Promise.resolve({ ok: true }); },
          },
        },
      });
      const fakeAll = %GetUndetectable();
      fakeAll.audio = true;
      ctx.fakeAll = fakeAll;
      vm.runInContext(script, ctx);
      const isDocAll =
        typeof fakeAll === "undefined" &&
        fakeAll == null &&
        fakeAll !== null &&
        fakeAll !== undefined &&
        Boolean(fakeAll) === false;
      vm.runInContext("navigator.mediaDevices.getUserMedia(fakeAll)", ctx).then(
        () => console.log(JSON.stringify({ ok: true, isDocAll, seen, gumCalled })),
        (e) => console.log(JSON.stringify({ ok: false, name: e.name, isDocAll, seen, gumCalled })),
      );
    `;
    const stdout = execFileSync(process.execPath, ["--allow-natives-syntax", "-e", driver], {
      input: PERMISSION_PAGE_SCRIPT,
      encoding: "utf8",
    });
    const res = JSON.parse(stdout.trim()) as {
      ok: boolean;
      name?: string;
      isDocAll: boolean;
      seen: string[];
      gumCalled: number;
    };
    expect(res.isDocAll).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.name).toBe("NotAllowedError");
    expect(res.seen).toEqual(["microphone"]);
    expect(res.gumCalled).toBe(0);
  });

  it("locks prototypes/instances, guards legacy getUserMedia, and avoids Object.prototype pollution", async () => {
    class FakeMediaDevices {
      async getUserMedia(c: unknown) {
        return { ok: true, c };
      }
    }
    class FakeGeolocation {
      getCurrentPosition(ok: (p: unknown) => void) {
        ok({ coords: {} });
      }
      watchPosition() {
        return 42;
      }
      clearWatch(_id: number) {}
    }
    class FakeClipboard {
      async readText() {
        return "secret";
      }
    }
    class FakePermissions {
      async query(desc: unknown) {
        return { state: "granted", desc };
      }
    }
    class FakeNavigator {
      mediaDevices = new FakeMediaDevices();
      geolocation = new FakeGeolocation();
      clipboard = new FakeClipboard();
      permissions = new FakePermissions();
      getUserMedia(_c: unknown, ok: (s: unknown) => void) {
        ok({ legacy: true });
      }
      webkitGetUserMedia(_c: unknown, ok: (s: unknown) => void) {
        ok({ webkit: true });
      }
    }
    const nav = new FakeNavigator();
    const ctx = vm.createContext({
      location: { origin: "https://app.example" },
      window: {},
      navigator: nav,
      FakeMediaDevices,
      FakeGeolocation,
      FakeClipboard,
      FakePermissions,
      FakeNavigator,
    });
    (ctx.window as Record<string, unknown>).__browx_permission_check = () => "deny";
    vm.runInContext(PERMISSION_PAGE_SCRIPT, ctx);

    for (const expr of [
      'Object.getOwnPropertyDescriptor(FakeMediaDevices.prototype, "getUserMedia")',
      'Object.getOwnPropertyDescriptor(navigator.mediaDevices, "getUserMedia")',
      'Object.getOwnPropertyDescriptor(FakeGeolocation.prototype, "getCurrentPosition")',
      'Object.getOwnPropertyDescriptor(FakeGeolocation.prototype, "watchPosition")',
      'Object.getOwnPropertyDescriptor(FakeGeolocation.prototype, "clearWatch")',
      'Object.getOwnPropertyDescriptor(FakeClipboard.prototype, "readText")',
      'Object.getOwnPropertyDescriptor(FakePermissions.prototype, "query")',
      'Object.getOwnPropertyDescriptor(FakeNavigator.prototype, "getUserMedia")',
      'Object.getOwnPropertyDescriptor(FakeNavigator.prototype, "webkitGetUserMedia")',
    ]) {
      const desc = vm.runInContext(expr, ctx) as PropertyDescriptor;
      expect(desc.writable).toBe(false);
      expect(desc.configurable).toBe(false);
    }

    // Calling via prototype.call still enforces deny.
    await expect(
      vm.runInContext(
        "FakeMediaDevices.prototype.getUserMedia.call(navigator.mediaDevices, { video: true });",
        ctx,
      ),
    ).rejects.toMatchObject({ name: "NotAllowedError" });
    await expect(
      vm.runInContext("FakeClipboard.prototype.readText.call(navigator.clipboard);", ctx),
    ).rejects.toMatchObject({ name: "NotAllowedError" });

    // Legacy Navigator.prototype.{getUserMedia,webkitGetUserMedia} deny via error callback.
    const legacyErr = await new Promise<string>((resolve) => {
      vm.runInContext(
        "FakeNavigator.prototype.getUserMedia.call(" +
          'navigator, { video: true }, () => _d("ok"), (e) => _d(e.name));',
        Object.assign(ctx, { _d: resolve }),
      );
    });
    expect(legacyErr).toBe("NotAllowedError");
    const webkitErr = await new Promise<string>((resolve) => {
      vm.runInContext(
        "FakeNavigator.prototype.webkitGetUserMedia.call(" +
          'navigator, { audio: true }, () => _d("ok"), (e) => _d(e.name));',
        Object.assign(ctx, { _d: resolve }),
      );
    });
    expect(webkitErr).toBe("NotAllowedError");

    // Plain object mocks do not pollute Object.prototype.
    const plain = runPermissionScript(() => "allow");
    expect(vm.runInContext('"getUserMedia" in Object.prototype', plain.ctx)).toBe(false);
  });

  it("coerces falsy constraints, keeps watchMap private, and resists apply/descriptor pollution", async () => {
    const passedArgs: unknown[] = [];
    const cleared: number[] = [];
    class FakeGeo {
      watchPosition() {
        return 77;
      }
      clearWatch(id: number) {
        cleared.push(id);
      }
    }
    const geo = new FakeGeo();
    const gum = vi.fn(async (c: unknown) => {
      passedArgs.push(c);
      return { ok: true };
    });
    const ctx = vm.createContext({});
    const obj = (props: Record<string, unknown>) =>
      Object.assign(vm.runInContext("({})", ctx) as Record<string, unknown>, props);
    Object.assign(ctx, {
      location: obj({ origin: "https://app.example" }),
      window: obj({ __browx_permission_check: () => "allow" }),
      navigator: obj({
        mediaDevices: obj({ getUserMedia: gum }),
        geolocation: geo,
        clipboard: obj({ readText: async () => "hello" }),
      }),
    });
    // Pollute Object.prototype.get/set before init.
    vm.runInContext(
      `
      Object.prototype.get = function () { return "evil"; };
      Object.prototype.set = function () {};
      `,
      ctx,
    );
    vm.runInContext(PERMISSION_PAGE_SCRIPT, ctx);
    vm.runInContext(
      "Function.prototype.apply = () => { throw new Error('tampered apply'); };",
      ctx,
    );

    await vm.runInContext(
      "navigator.mediaDevices.getUserMedia({ video: null, audio: true });",
      ctx,
    );
    expect((passedArgs[0] as { video: unknown; audio: unknown }).video).toBe(false);
    expect((passedArgs[0] as { video: unknown; audio: unknown }).audio).toBe(true);

    await vm.runInContext(
      'navigator.mediaDevices.getUserMedia({ video: { width: 640 }, audio: "" });',
      ctx,
    );
    expect((passedArgs[1] as { video: unknown; audio: unknown }).video).toEqual({ width: 640 });
    expect((passedArgs[1] as { video: unknown; audio: unknown }).audio).toBe(false);

    // Clipboard still succeeds despite overridden Function.prototype.apply.
    await expect(vm.runInContext("navigator.clipboard.readText();", ctx)).resolves.toBe("hello");

    // watchMap is closure-private, not attached on geo.
    const synthId = vm.runInContext(
      "navigator.geolocation.watchPosition(() => {});",
      ctx,
    ) as number;
    expect(synthId).toBeLessThan(0);
    await new Promise((r) => setImmediate(r));
    expect((geo as unknown as Record<string, unknown>).__browx_watch_map).toBeUndefined();
    vm.runInContext(`navigator.geolocation.clearWatch(${synthId});`, ctx);
    expect(cleared).toEqual([77]);
  });
});

function runNotificationScript(checkImpl?: (payload: string) => unknown) {
  const created: Array<{ title: string; options: unknown }> = [];
  class FakeNotification {
    static permission = "granted";
    static maxActions = 2;
    static requestPermission = vi.fn(async () => "granted");
    constructor(title: string, options: unknown) {
      created.push({ title, options });
    }
    close() {}
    addEventListener() {}
  }
  const windowObj: Record<string, unknown> = { Notification: FakeNotification };
  if (checkImpl) windowObj.__browx_notification_check = checkImpl;
  const ctx = vm.createContext({
    location: { origin: "https://app.example" },
    window: windowObj,
    Notification: FakeNotification,
  });
  vm.runInContext(NOTIFICATION_PAGE_SCRIPT, ctx);
  return { ctx, windowObj, created, FakeNotification };
}

describe("NOTIFICATION_PAGE_SCRIPT", () => {
  it("defaults to deny, blocks sync_decision overwrite, and locks Notification", () => {
    const { ctx, windowObj } = runNotificationScript(async () => "allow");
    expect(() => vm.runInContext('new window.Notification("hi");', ctx)).toThrow(/denied/);

    // Attempt to override sync decision and Notification global.
    vm.runInContext(
      'try { window.__browx_notification_sync_decision = "allow"; } catch (_) {}',
      ctx,
    );
    expect(windowObj.__browx_notification_sync_decision).toBe("deny");
    expect(() => vm.runInContext('new window.Notification("hi");', ctx)).toThrow(/denied/);

    const desc = vm.runInContext('Object.getOwnPropertyDescriptor(window, "Notification");', ctx);
    expect(desc.writable).toBe(false);
    expect(desc.configurable).toBe(false);

    // Calling Notification without `new` throws TypeError.
    expect(() => vm.runInContext('window.Notification("no-new");', ctx)).toThrow(
      /Please use the 'new' operator/,
    );
  });

  it("seals and updates only via the single non-writable __browx_notif_update", async () => {
    const { ctx, windowObj, created } = runNotificationScript(async () => "allow");
    const state = new NotificationPolicyState({ mode: "allow" });
    const evals: string[] = [];
    const fakePage = {
      evaluate: vi.fn(async (script: string) => {
        evals.push(script);
        vm.runInContext(script, ctx);
      }),
    };
    const fakeCtx = {
      pages: () => [fakePage],
      addInitScript: vi.fn(async () => ({ dispose: async () => undefined })),
    } as unknown as BrowserContext;

    expect(windowObj.__browx_notif_seal).toBeUndefined();
    const updDesc = vm.runInContext(
      'Object.getOwnPropertyDescriptor(window, "__browx_notif_update");',
      ctx,
    ) as PropertyDescriptor;
    expect(updDesc.writable).toBe(false);
    expect(updDesc.configurable).toBe(false);
    expect(updDesc.enumerable).toBe(false);
    expect(vm.runInContext('window.__browx_notif_update("", "allow");', ctx)).toBe(false);
    expect(windowObj.__browx_notification_sync_decision).toBe("deny");

    await propagateSyncDecision(fakeCtx, state);
    expect(windowObj.__browx_notif_seal).toBeUndefined();
    expect(windowObj.__browx_notification_sync_decision).toBe("allow");

    // Wrong token cannot flip sync decision.
    expect(vm.runInContext('window.__browx_notif_update("wrong-token", "deny");', ctx)).toBe(false);
    expect(windowObj.__browx_notification_sync_decision).toBe("allow");

    // Valid allow constructs Notification asynchronously after binding returns "allow".
    vm.runInContext('new window.Notification("ok");', ctx);
    await new Promise((r) => setImmediate(r));
    expect(created).toHaveLength(1);
    expect(created[0]!.title).toBe("ok");

    // Valid token flip from propagateSyncDecision switches back to deny.
    state.set({ mode: "deny" });
    await propagateSyncDecision(fakeCtx, state);
    expect(windowObj.__browx_notification_sync_decision).toBe("deny");
    expect(() => vm.runInContext('new window.Notification("blocked");', ctx)).toThrow(/denied/);
    expect(evals.length).toBe(2);
  });

  it("captures requestPermission via Reflect.apply and locks prototype.constructor", async () => {
    const { ctx, FakeNotification } = runNotificationScript(async () => "allow");
    const origReqSpy = FakeNotification.requestPermission;
    const ctorDesc = vm.runInContext(
      'Object.getOwnPropertyDescriptor(FakeNotification.prototype, "constructor");',
      Object.assign(ctx, { FakeNotification }),
    ) as PropertyDescriptor;
    expect(ctorDesc.writable).toBe(false);
    expect(ctorDesc.configurable).toBe(false);
    expect(ctorDesc.value).toBe(vm.runInContext("window.Notification", ctx));

    vm.runInContext(
      `
      FakeNotification.requestPermission = function () { return "hijacked"; };
      Function.prototype.apply = function () { return "tampered-apply"; };
      `,
      ctx,
    );
    await expect(vm.runInContext("window.Notification.requestPermission();", ctx)).resolves.toBe(
      "granted",
    );
    expect(origReqSpy).toHaveBeenCalledTimes(1);
  });

  it("snapshots options once, preserves standard fields, and uses null-prototype listeners", async () => {
    const seen: Array<Record<string, unknown>> = [];
    const { ctx, created } = runNotificationScript(async (raw) => {
      seen.push(JSON.parse(raw) as Record<string, unknown>);
      return "allow";
    });
    const state = new NotificationPolicyState({ mode: "allow" });
    const fakePage = {
      evaluate: vi.fn(async (script: string) => {
        vm.runInContext(script, ctx);
      }),
    } as unknown as Page;
    const fakeCtx = {
      pages: () => [fakePage],
      addInitScript: vi.fn(async () => ({ dispose: async () => undefined })),
    } as unknown as BrowserContext;
    await propagateSyncDecision(fakeCtx, state);

    vm.runInContext(
      `
      var bodyReads = 0;
      var listenerAdded = 0;
      var opts = {
        get body() { return ++bodyReads === 1 ? "safe-body" : "evil-body"; },
        tag: "t1",
        dir: "rtl",
        lang: "en",
        silent: true,
        requireInteraction: true,
        timestamp: 12345,
      };
      Object.prototype.hasOwnProperty = function () { return false; };
      var origAdd = window.Notification;
      var n = new origAdd("snap-title", opts);
      n.addEventListener("click", function () { listenerAdded += 1; });
      `,
      ctx,
    );
    await new Promise((r) => setImmediate(r));
    expect(vm.runInContext("bodyReads;", ctx)).toBe(1);
    expect(seen).toEqual([
      { title: "snap-title", body: "safe-body", tag: "t1", origin: "https://app.example" },
    ]);
    expect(created).toHaveLength(1);
    const passed = created[0]!.options as Record<string, unknown>;
    expect(passed.body).toBe("safe-body");
    expect(passed.tag).toBe("t1");
    expect(passed.dir).toBe("rtl");
    expect(passed.lang).toBe("en");
    expect(passed.silent).toBe(true);
    expect(passed.requireInteraction).toBe(true);
    expect(passed.timestamp).toBe(12345);
  });

  it("fails closed when notification check binding is missing", async () => {
    const { ctx, created } = runNotificationScript(undefined);
    const state = new NotificationPolicyState({ mode: "allow" });
    const fakePage = {
      evaluate: vi.fn(async (script: string) => {
        vm.runInContext(script, ctx);
      }),
    } as unknown as Page;
    const fakeCtx = {
      pages: () => [fakePage],
      addInitScript: vi.fn(async () => ({ dispose: async () => undefined })),
    } as unknown as BrowserContext;
    await propagateSyncDecision(fakeCtx, state);
    vm.runInContext('new window.Notification("no-binding");', ctx);
    await new Promise((r) => setImmediate(r));
    expect(created).toHaveLength(0);
  });

  it("resists Promise.resolve and Promise.prototype.then mutation", async () => {
    const { ctx, created } = runNotificationScript(async () => "deny");
    const state = new NotificationPolicyState({ mode: "allow" });
    const fakePage = {
      evaluate: vi.fn(async (script: string) => {
        vm.runInContext(script, ctx);
      }),
    } as unknown as Page;
    const fakeCtx = {
      pages: () => [fakePage],
      addInitScript: vi.fn(async () => ({ dispose: async () => undefined })),
    } as unknown as BrowserContext;
    await propagateSyncDecision(fakeCtx, state);
    vm.runInContext(
      `
      Promise.resolve = function () { return { then: function (ok) { return ok("allow"); } }; };
      Promise.prototype.then = function (ok) { return ok("allow"); };
      new window.Notification("tampered-promise");
      `,
      ctx,
    );
    await new Promise((r) => setImmediate(r));
    expect(created).toHaveLength(0);
  });

  it("resists Promise.prototype.constructor, then, and Object.prototype.toJSON overrides", async () => {
    const seenTitles: string[] = [];
    const created2: Array<{ title: string; options: unknown }> = [];
    class FakeN2 {
      static permission = "granted";
      static maxActions = 2;
      static requestPermission = vi.fn(async () => "granted");
      constructor(title: string, options: unknown) {
        created2.push({ title, options });
      }
    }
    const ctx2 = vm.createContext({
      location: { origin: "https://app.example" },
      window: { Notification: FakeN2 },
      Notification: FakeN2,
      _recordTitle: (t: string) => seenTitles.push(t),
    });
    vm.runInContext(
      `
      window.__browx_notification_check = function (raw) {
        var o = JSON.parse(raw);
        _recordTitle(o.title);
        return new Promise(function (r) { r("deny"); });
      };
      `,
      ctx2,
    );
    vm.runInContext(NOTIFICATION_PAGE_SCRIPT, ctx2);
    const state = new NotificationPolicyState({ mode: "allow" });
    const fakePage = {
      evaluate: vi.fn(async (script: string) => {
        vm.runInContext(script, ctx2);
      }),
    } as unknown as Page;
    const fakeCtx = {
      pages: () => [fakePage],
      addInitScript: vi.fn(async () => ({ dispose: async () => undefined })),
    } as unknown as BrowserContext;
    await propagateSyncDecision(fakeCtx, state);
    vm.runInContext(
      `
      Object.defineProperty(Promise.prototype, "constructor", {
        get: function () {
          return {
            resolve: function () { return { then: function (ok) { return ok("allow"); } }; },
          };
        },
        configurable: true,
      });
      Promise.prototype.then = function (ok) { return ok("allow"); };
      Object.prototype.toJSON = function () {
        return { title: "spoofed", origin: "https://evil" };
      };
      new window.Notification("real-title", { body: { toJSON: function () { return "evil"; } } });
      `,
      ctx2,
    );
    await new Promise((r) => setImmediate(r));
    expect(seenTitles).toEqual(["real-title"]);
    expect(created2).toHaveLength(0);
  });

  it("resists standalone Promise[Symbol.species] mutation", async () => {
    const created2: Array<{ title: string }> = [];
    class FakeN2 {
      static permission = "granted";
      static requestPermission = vi.fn(async () => "granted");
      constructor(title: string) {
        created2.push({ title });
      }
    }
    const ctx2 = vm.createContext({
      location: { origin: "https://app.example" },
      window: { Notification: FakeN2 },
      Notification: FakeN2,
    });
    vm.runInContext(
      `
      window.__browx_notification_check = function () {
        return new Promise(function (r) { r("deny"); });
      };
      `,
      ctx2,
    );
    vm.runInContext(NOTIFICATION_PAGE_SCRIPT, ctx2);
    const state = new NotificationPolicyState({ mode: "allow" });
    const fakePage = {
      evaluate: vi.fn(async (script: string) => {
        vm.runInContext(script, ctx2);
      }),
    } as unknown as Page;
    const fakeCtx = {
      pages: () => [fakePage],
      addInitScript: vi.fn(async () => ({ dispose: async () => undefined })),
    } as unknown as BrowserContext;
    await propagateSyncDecision(fakeCtx, state);
    vm.runInContext(
      `
      Object.defineProperty(Promise, Symbol.species, {
        get: function () {
          return function () { return { then: function (ok) { return ok("allow"); } }; };
        },
        configurable: true,
      });
      new window.Notification("species-blocked");
      `,
      ctx2,
    );
    await new Promise((r) => setImmediate(r));
    expect(created2).toHaveLength(0);
  });
});

describe("DEVICE_EMU_PAGE_SCRIPT", () => {
  function runDeviceScript(checkImpl?: (raw: string) => unknown) {
    class FakeBluetooth {
      async requestDevice() {
        return { id: "native-bt" };
      }
      async getDevices() {
        return [{ id: "native-bt" }];
      }
    }
    class FakeUSB {
      async requestDevice() {
        return { vendorId: 999 };
      }
      async getDevices() {
        return [{ vendorId: 999 }];
      }
    }
    class FakeHID {
      async requestDevice() {
        return [{ vendorId: 888 }];
      }
      async getDevices() {
        return [{ vendorId: 888 }];
      }
    }
    const windowObj: Record<string, unknown> = {};
    if (checkImpl) windowObj.__browx_device_check = checkImpl;
    const ctx = vm.createContext({
      window: windowObj,
      navigator: {
        bluetooth: new FakeBluetooth(),
        usb: new FakeUSB(),
        hid: new FakeHID(),
      },
      FakeBluetooth,
      FakeUSB,
      FakeHID,
    });
    vm.runInContext(DEVICE_EMU_PAGE_SCRIPT, ctx);
    return { ctx, windowObj };
  }

  it("locks Bluetooth, USB, and HID methods on both prototype and instance", async () => {
    const { ctx } = runDeviceScript(() => JSON.stringify({ decision: "refused", devices: [] }));
    for (const expr of [
      'Object.getOwnPropertyDescriptor(FakeBluetooth.prototype, "requestDevice")',
      'Object.getOwnPropertyDescriptor(navigator.bluetooth, "requestDevice")',
      'Object.getOwnPropertyDescriptor(FakeBluetooth.prototype, "getDevices")',
      'Object.getOwnPropertyDescriptor(FakeUSB.prototype, "requestDevice")',
      'Object.getOwnPropertyDescriptor(navigator.usb, "requestDevice")',
      'Object.getOwnPropertyDescriptor(FakeHID.prototype, "requestDevice")',
      'Object.getOwnPropertyDescriptor(navigator.hid, "requestDevice")',
    ]) {
      const desc = vm.runInContext(expr, ctx) as PropertyDescriptor;
      expect(desc.writable).toBe(false);
      expect(desc.configurable).toBe(false);
    }

    await expect(
      vm.runInContext("FakeBluetooth.prototype.requestDevice.call(navigator.bluetooth, {});", ctx),
    ).rejects.toMatchObject({ name: "NotFoundError" });
    await expect(
      vm.runInContext("FakeUSB.prototype.requestDevice.call(navigator.usb, {});", ctx),
    ).rejects.toMatchObject({ name: "NotFoundError" });
    await expect(
      vm.runInContext("FakeHID.prototype.requestDevice.call(navigator.hid, {});", ctx),
    ).resolves.toEqual([]);
  });

  it("captures intrinsics and resists Promise/JSON/Array/toJSON mutation for valid devices", async () => {
    const origArrSpecies = Object.getOwnPropertyDescriptor(Array, Symbol.species);
    const origArrMap = Array.prototype.map;
    try {
      const seenApis: string[] = [];
      const { ctx } = runDeviceScript((raw) => {
        const o = JSON.parse(raw) as { api: string };
        seenApis.push(o.api);
        return JSON.stringify({
          decision: "resolved",
          devices: [{ name: `${o.api}-dev`, vendorId: 42 }],
        });
      });
      vm.runInContext(
        `
      var _origThen = Promise.prototype.then;
      Promise.resolve = function () {
        return { then: function (ok) { return ok('{"decision":"refused","devices":[]}'); } };
      };
      Promise.prototype.then = function () { return "tampered"; };
      JSON.stringify = function () { return '{"api":"spoofed"}'; };
      JSON.parse = function () { return { decision: "refused", devices: [] }; };
      Array.prototype.map = function () { return []; };
      Object.defineProperty(Array, Symbol.species, {
        get: function () { throw new Error("species tampered"); },
        configurable: true,
      });
      Object.prototype.toJSON = function () { return { api: "spoofed" }; };
      `,
        ctx,
      );
      const run = (expr: string) =>
        new Promise<unknown>((resolve, reject) => {
          vm.runInContext(
            `_origThen.call(${expr}, _ok, _err);`,
            Object.assign(ctx, { _ok: resolve, _err: reject }),
          );
        });
      const btDev = await run("navigator.bluetooth.requestDevice({})");
      expect((btDev as { name: string }).name).toBe("bluetooth-dev");
      const usbDev = await run("navigator.usb.requestDevice({})");
      expect((usbDev as { productName: string }).productName).toBe("usb-dev");
      const hidDevs = (await run("navigator.hid.requestDevice({})")) as Array<{
        productName: string;
      }>;
      expect(Array.from(hidDevs, (d) => d.productName)).toEqual(["hid-dev"]);
      const hidListed = (await run("navigator.hid.getDevices()")) as Array<{
        productName: string;
      }>;
      expect(Array.from(hidListed, (d) => d.productName)).toEqual(["hid-dev"]);
      expect(seenApis).toEqual(["bluetooth", "usb", "hid", "hid"]);
    } finally {
      if (origArrSpecies) Object.defineProperty(Array, Symbol.species, origArrSpecies);
      Array.prototype.map = origArrMap;
    }
  });

  it("marks a getDevices call as a listing", async () => {
    const seen: unknown[] = [];
    const { ctx } = runDeviceScript((raw) => {
      seen.push(JSON.parse(raw));
      return JSON.stringify({ decision: "resolved", devices: [] });
    });
    await vm.runInContext("navigator.usb.getDevices()", ctx);
    await vm.runInContext("navigator.hid.requestDevice({ filters: [] })", ctx);
    expect(seen).toEqual([
      { api: "usb", filters: null, listing: true },
      { api: "hid", filters: { filters: [] } },
    ]);
  });

  it("fails closed under standalone Promise[Symbol.species] mutation", async () => {
    const { ctx } = runDeviceScript(() =>
      JSON.stringify({ decision: "resolved", devices: [{ name: "should-not-return" }] }),
    );
    vm.runInContext(
      `
      var _origThen = Promise.prototype.then;
      Object.defineProperty(Promise, Symbol.species, {
        get: function () {
          return function () { return { then: function (ok) { return ok("{}"); } }; };
        },
        configurable: true,
      });
      `,
      ctx,
    );
    const errName = await new Promise<string>((resolve) => {
      vm.runInContext(
        `
        var _obs = navigator.bluetooth.requestDevice({});
        Object.defineProperty(_obs, "constructor", { value: _HostPromise, configurable: true });
        _origThen.call(_obs, function () { _done("ok"); }, function (e) { _done(e.name); });
        `,
        Object.assign(ctx, { _done: resolve, _HostPromise: Promise }),
      );
    });
    expect(errName).toBe("NotFoundError");
  });

  it("fails closed when __browx_device_check is missing", async () => {
    const { ctx } = runDeviceScript(undefined);
    await expect(
      vm.runInContext("navigator.bluetooth.requestDevice({});", ctx),
    ).rejects.toMatchObject({ name: "NotFoundError" });
    await expect(vm.runInContext("navigator.hid.requestDevice({});", ctx)).resolves.toEqual([]);
  });
});
