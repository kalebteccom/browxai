// The manual iPhone keystone (RFC 0014 section 11): the `ios-app` engine against
// one real phone, through the real MCP tool handlers, with a real WebDriverAgent.
//
// It never runs in CI. It runs on a Mac with Xcode when the five
// BROWX_KEYSTONE_IOS_* variables in ios-device-gate.ts are set, and
// docs/ai-context/testing/ios-device-keystone-runbook.md says how. The phone is a
// dedicated test phone, and the app under test is the operator's own.
//
// The cases share one session and run in order. `press home` comes last, because
// the fence blocks every input after it.
//
// The gate cases at the top need no phone and run everywhere.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { pngSize } from "../../src/page/native-png-crop.js";
import {
  DEVICECTL_LIST,
  PHONE_UDID,
} from "../../src/engine/adapters/ios/__fixtures__/devicectl-devices.js";
import type { Http } from "../../src/engine/adapters/ios/wda-client.js";
import { waitFor } from "./fixture.js";
import { checkIosPhone, iosPhoneGate, type IosPhoneTarget } from "./ios-device-gate.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";

type Handlers = Awaited<ReturnType<typeof createServer>>["handlers"];

const KEYSTONE_TIMEOUT = 180_000;

const ENV = {
  BROWX_KEYSTONE_IOS_WDA_URL: "http://192.0.2.10:8100/",
  BROWX_KEYSTONE_IOS_DEVICE: PHONE_UDID,
  BROWX_KEYSTONE_IOS_APP_ID: "com.acme.checkout",
  BROWX_KEYSTONE_IOS_TAP_LABEL: "Orders",
  BROWX_KEYSTONE_IOS_SHOWN_LABEL: "Order history",
};

function configuredTarget(): IosPhoneTarget {
  const configured = iosPhoneGate(ENV);
  if (configured.kind !== "configured") throw new Error(`gate answered ${configured.kind}`);
  return configured.target;
}

/** A WebDriverAgent that answers `/status` and the lock state. */
function wdaAnswering(locked: boolean): Http {
  return (url) => {
    const value = url.includes("locked") ? locked : { ready: true, build: { version: "16.15.3" } };
    return Promise.resolve({ ok: true, status: 200, text: JSON.stringify({ value }) });
  };
}

describe("the iPhone lane's gate", () => {
  it("skips when no variable is set, whatever the engine's own variables say", () => {
    expect(iosPhoneGate({ BROWX_IOS_TARGET: "device", BROWX_IOS_DEVICE: PHONE_UDID })).toEqual({
      kind: "absent",
    });
  });

  it("names what is missing when only some variables are set", () => {
    const { BROWX_KEYSTONE_IOS_APP_ID: _appId, ...rest } = ENV;
    expect(iosPhoneGate(rest)).toEqual({
      kind: "incomplete",
      missing: ["BROWX_KEYSTONE_IOS_APP_ID"],
    });
  });

  it("accepts a paired, connected and unlocked phone", async () => {
    const checked = await checkIosPhone(configuredTarget(), {
      devicectl: () => Promise.resolve(DEVICECTL_LIST),
      http: wdaAnswering(false),
    });
    expect(checked).toMatchObject({ ok: true, wdaBuild: "16.15.3" });
  });

  it("fails on a locked phone", async () => {
    const checked = await checkIosPhone(configuredTarget(), {
      devicectl: () => Promise.resolve(DEVICECTL_LIST),
      http: wdaAnswering(true),
    });
    expect(checked).toMatchObject({ ok: false, reason: expect.stringContaining("locked") });
  });

  it("fails on an unreachable phone without printing its address or identifier", async () => {
    const target = configuredTarget();
    const checked = await checkIosPhone(target, {
      devicectl: () => Promise.resolve(DEVICECTL_LIST),
      http: (url) => Promise.reject(new Error(`no answer from ${url} on ${target.device}`)),
    });
    expect(checked.ok).toBe(false);
    const text = JSON.stringify(checked);
    expect(text).toContain("no answer from <phone>");
    expect(text).not.toContain("192.0.2.10");
    expect(text).not.toContain(PHONE_UDID);
  });
});

const gate = iosPhoneGate();
const describePhone = gatedDescribe(
  hostGate(gate.kind !== "absent", "no iPhone configured (BROWX_KEYSTONE_IOS_* are unset)"),
);

const savedEnv: Record<string, string | undefined> = {};

function clearBrowxEnv(): void {
  for (const k of Object.keys(process.env)) {
    if (!k.startsWith("BROWX_") || k === "BROWX_CHANNEL") continue;
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
}

function restoreEnv(): void {
  for (const k of Object.keys(process.env))
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
}

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

describePhone("ios-app on a real iPhone", () => {
  const SESSION = "ios-phone";
  let target: IosPhoneTarget;
  let server: Awaited<ReturnType<typeof createServer>> | undefined;
  let handlers: Handlers;
  let workspace: string | undefined;
  let screen: Rect;
  /** The ref of `tapLabel` on the first screen, spent by the tap case. */
  let tappedRef = "";
  const snapshotMs: number[] = [];
  const facts: string[] = [];
  const guardRails: string[] = [];

  async function callText(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const fn = handlers[name];
    if (!fn) throw new Error(`iPhone keystone: no handler "${name}"`);
    const res = await fn({ session: SESSION, ...args });
    return (res.content[0] as { text: string }).text;
  }

  async function callJson<T = { ok: boolean; error?: string }>(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<T> {
    return JSON.parse(await callText(name, args)) as T;
  }

  async function snapshot(): Promise<string> {
    const start = performance.now();
    const text = await callText("snapshot");
    snapshotMs.push(Math.round(performance.now() - start));
    return text;
  }

  /** The ref on the first snapshot row that shows `label`. */
  function refOf(text: string, label: string): string {
    const row = text.split("\n").find((l) => l.includes(label) && /\[ref=e\d+\]/.test(l));
    const ref = /\[ref=(e\d+)\]/.exec(row ?? "")?.[1];
    if (!ref) throw new Error(`no row with a ref shows "${label}"`);
    return ref;
  }

  /** The app's frame in screenshot pixels, the space tool coordinates are in, from
   *  WebDriverAgent's points and scale. No browxai tool reports it. */
  async function rootRect(): Promise<Rect> {
    const res = await fetch(`${target.wdaUrl}/source?format=json`, {
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json()) as { value?: { rect?: Rect } };
    if (!body.value?.rect) throw new Error("WebDriverAgent /source has no root rect");
    const shown = await fetch(`${target.wdaUrl}/wda/screen`, {
      signal: AbortSignal.timeout(30_000),
    });
    const scale = ((await shown.json()) as { value?: { scale?: number } }).value?.scale;
    if (!scale) throw new Error("WebDriverAgent /wda/screen has no scale");
    const { x, y, width, height } = body.value.rect;
    return { x: x * scale, y: y * scale, width: width * scale, height: height * scale };
  }

  beforeAll(async () => {
    if (gate.kind === "incomplete") {
      throw new Error(`iPhone keystone: set ${gate.missing.join(", ")} as well`);
    }
    if (gate.kind !== "configured") return;
    target = gate.target;
    const checked = await checkIosPhone(target);
    if (!checked.ok) throw new Error(`iPhone keystone: ${checked.reason}`);
    facts.push(
      `iOS version:     ${checked.phone.osVersion ?? "not reported"}`,
      `device model:    ${checked.phone.model}`,
      `transport:       ${checked.phone.transport}`,
      `WebDriverAgent:  ${checked.wdaBuild}`,
    );

    clearBrowxEnv();
    workspace = mkdtempSync(join(tmpdir(), "browx-ios-phone-"));
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,native-device";
    process.env.BROWX_IOS_TARGET = "device";
    process.env.BROWX_IOS_DEVICE_ALLOWLIST = target.device;
    process.env.BROWX_IOS_DEVICE_APPS = target.appId;
    process.env.BROWX_IOS_APP_ID = target.appId;
    process.env.BROWX_IOS_WDA_URL = target.wdaUrl;
    server = await createServer({ browserType: "ios-app" });
    handlers = server.handlers;
    const opened = await callJson("open_session");
    expect(opened.ok, JSON.stringify(opened)).toBe(true);
    screen = await rootRect();
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
    restoreEnv();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
    if (facts.length === 0) return;
    const sorted = [...snapshotMs].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)] ?? "none";
    console.log(
      [
        "ios-app evidence (add the lines RFC 0008 section 10.7 lists and this run cannot know)",
        `date:            ${new Date().toISOString().slice(0, 10)}`,
        "target:          device",
        ...facts,
        `guard rails:     ${guardRails.join(", ") || "none passed"}`,
        `snapshot time:   median ${median} ms, worst ${sorted.at(-1) ?? "none"} ms, of ${sorted.length}`,
      ].join("\n"),
    );
  }, KEYSTONE_TIMEOUT);

  it(
    "reads the app's first screen with roles and refs, and reports it in front",
    async () => {
      const text = await snapshot();
      expect(text).toContain(`app://${target.appId}`);
      expect(text).toContain(target.tapLabel);
      expect(text, "the second screen's label must not show yet").not.toContain(target.shownLabel);
      expect(text).toMatch(/\b(button|text|img|cell|link|group)\b/);
      tappedRef = refOf(text, target.tapLabel);

      const front = await callJson<{ ok: boolean; foreground: { appId: string } | null }>(
        "app_foreground",
      );
      expect(front.foreground?.appId).toBe(target.appId);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "takes a PNG whose size is a whole multiple of the screen's points",
    async () => {
      const res = await handlers.screenshot({ session: SESSION });
      const image = res.content.find((c) => (c as { type: string }).type === "image") as
        { data: string } | undefined;
      expect(image, "screenshot returned no image").toBeTruthy();
      const size = pngSize(Buffer.from(image!.data, "base64"));
      const scale = size.width / screen.width;
      expect(Number.isInteger(scale), `${size.width} px over ${screen.width} pt`).toBe(true);
      expect(size.height).toBe(screen.height * scale);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "taps a row, and the next screen shows",
    async () => {
      const tapped = await callJson("click", { ref: tappedRef });
      expect(tapped.ok, JSON.stringify(tapped)).toBe(true);
      await waitFor(async () => (await snapshot()).includes(target.shownLabel), {
        timeoutMs: 30_000,
        intervalMs: 500,
        what: `"${target.shownLabel}" on screen after the tap`,
      });
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "refuses the old ref and a missing identifier",
    async () => {
      const stale = await callJson("click", { ref: tappedRef });
      expect(stale.ok, "a ref from the first screen must not act on the second").toBe(false);
      expect(stale.error).toContain(tappedRef);

      const missing = await callJson("click", { selector: "~browxai-keystone-no-such-id" });
      expect(missing.ok).toBe(false);
      expect(missing.error).toContain("matches no element");
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "swipes and pinches",
    async () => {
      const x = Math.round(screen.width / 2);
      const swiped = await callJson("gesture_swipe", {
        from: { x, y: Math.round(screen.height * 0.7) },
        to: { x, y: Math.round(screen.height * 0.4) },
      });
      expect(swiped.ok, JSON.stringify(swiped)).toBe(true);
      const pinched = await callJson("gesture_pinch", {
        coords: { x, y: Math.round(screen.height / 2) },
        scale: 2,
      });
      expect(pinched.ok, JSON.stringify(pinched)).toBe(true);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "refuses an app off the list and a scheme off the list",
    async () => {
      // A system app off the list refuses at once. Any other app off the list
      // would ask a person, and nobody answers here.
      const launched = await callJson("app_launch", { appId: "com.apple.Preferences" });
      expect(launched.ok).toBe(false);
      expect(launched.error).toContain("ios-device-system-app");
      guardRails.push("app off the list");

      await expect(callText("navigate", { url: "browxai-keystone://unlisted" })).rejects.toThrow(
        /^ios-device-scheme-not-allowed:/,
      );
      guardRails.push("scheme off the list");
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "refuses a tap after press home",
    async () => {
      const home = await callJson("press", { key: "home" });
      expect(home.ok, JSON.stringify(home)).toBe(true);
      await waitFor(
        async () => {
          const front = await callJson<{ foreground: { appId: string } | null }>("app_foreground");
          return front.foreground?.appId !== target.appId;
        },
        { timeoutMs: 15_000, intervalMs: 250, what: "the app under test leaving the foreground" },
      );
      const coords = { x: Math.round(screen.width / 2), y: Math.round(screen.height / 2) };
      await expect(callText("click", { coords })).rejects.toThrow(
        /^ios-device-foreground-not-allowed:/,
      );
      guardRails.push("tap after home");
    },
    KEYSTONE_TIMEOUT,
  );
});
