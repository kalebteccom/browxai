// Element boxes and `coords` on a desktop session are pixels of the window's own
// screenshot, so a box read back, or a pixel read off the image, is clickable.

import { describe, expect, it } from "vitest";
import {
  defaultDesktop,
  fakeHelper,
  node,
} from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { SessionWindowLock } from "../engine/adapters/desktop/desktop-lease.js";
import {
  DESKTOP_ENGINE_FOR,
  DesktopError,
  type DesktopPlatform,
  type DesktopSessionHandle,
} from "../engine/index.js";
import { DesktopActionSubstrate } from "./action-substrate-desktop.js";
import { DesktopScreen } from "./desktop-screen.js";
import { DesktopElementSubstrate } from "./element-substrate-desktop.js";
import { RefRegistry } from "./refs.js";

const FRAME = { x: 200, y: 100, width: 420, height: 300 };
const SAVE = '[identifier="btn-save"]';

function pngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

function rig(platform: DesktopPlatform = "macos") {
  const root = node({
    role: "AXWindow",
    label: "Fixture",
    rect: FRAME,
    children: [
      node({
        role: "AXButton",
        label: "Save",
        identifier: "btn-save",
        rect: { x: 220, y: 140, width: 120, height: 32 },
      }),
    ],
  });
  const window = {
    windowId: "w1",
    pid: 100,
    title: "Fixture",
    frame: FRAME,
    onScreen: true,
    focused: true,
    minimized: false,
    tree: root,
  };
  const { helper, transport } = fakeHelper(
    defaultDesktop({
      apps: [{ identity: "com.example.fixture", pid: 100, name: "Fixture", frontmost: true }],
      windows: [window],
      frontmost: { pid: 100, identity: "com.example.fixture", focusedWindowId: "w1" },
      hit: { pid: 100, windowId: "w1" },
      idleMs: 60_000,
    }),
  );
  /** Pixels per point of the display the window is on; 0 fails the capture. */
  const display = { scale: 2, captures: 0 };
  const driver = Object.assign(new DesktopHelperClient(transport), {
    captureWindow: () => {
      display.captures++;
      if (display.scale === 0) {
        return Promise.reject(new DesktopError("macos-app-no-screen-recording", "not granted"));
      }
      const width = FRAME.width * display.scale;
      const height = FRAME.height * display.scale;
      return Promise.resolve({ png: pngHeader(width, height), width, height });
    },
  });
  const handle: DesktopSessionHandle = {
    engine: DESKTOP_ENGINE_FOR[platform],
    platform,
    target: { identity: "com.example.fixture", pid: 100, name: "Fixture" },
    driver,
    guard: {
      canonical: (s) => s,
      listed: () => true,
      verdict: (_v, id) => ({ kind: "allow", identity: id }),
      take: () => undefined,
    },
    windowLock: new SessionWindowLock(),
    close: () => driver.close(),
  };
  const screen = new DesktopScreen(handle);
  const refs = new RefRegistry();
  const elements = new DesktopElementSubstrate(screen, refs, handle.engine);
  const actions = new DesktopActionSubstrate(handle, screen, refs, undefined, {});
  const boxOf = async (selector: string) => {
    const el = await elements.resolve({ kind: "selector", selector });
    if (el.kind !== "element") throw new Error(el.error);
    const measured = await elements.bounds(el.el);
    return measured.kind === "bounds" ? measured.rect : null;
  };
  const clickAt = async (x: number, y: number) => {
    helper.calls.length = 0;
    const res = await actions.click({ target: { coords: { x, y } } });
    const sent = helper.calls.find((c) => c.method === "pointer");
    return { res, at: (sent?.params as { event: { at: unknown } } | undefined)?.event.at };
  };
  const sentAt = () =>
    helper.calls
      .filter((c) => c.method === "pointer")
      .map((c) => (c.params as { event: { at: unknown } }).event.at);
  return { screen, display, boxOf, clickAt, actions, helper, sentAt };
}

describe("desktop coordinates are screenshot pixels", () => {
  it("scales a box by the 2x screenshot, and a click at its centre lands on the element", async () => {
    const { boxOf, clickAt, display } = rig();
    expect(await boxOf(SAVE)).toEqual({ x: 40, y: 80, width: 240, height: 64 });
    const { res, at } = await clickAt(160, 112);
    expect(res.ok).toBe(true);
    expect(at).toEqual({ x: 280, y: 156 });
    expect(display.captures).toBe(1);
  });

  it("accepts the last pixel of the image and refuses the one after it", async () => {
    const { clickAt } = rig();
    expect((await clickAt(839, 599)).at).toEqual({ x: 619.5, y: 399.5 });
    const past = await clickAt(840, 10);
    expect(past.res.ok).toBe(false);
    expect(past.at).toBeUndefined();
  });

  it("keeps the scale of the last screenshot until the next one", async () => {
    const { screen, display, clickAt } = rig();
    await screen.captureWindow();
    display.scale = 1;
    expect((await clickAt(160, 112)).at).toEqual({ x: 280, y: 156 });
    await screen.captureWindow();
    expect((await clickAt(80, 56)).at).toEqual({ x: 280, y: 156 });
  });

  it("returns a double_click point as coords, and posts screen points", async () => {
    const { actions, helper, sentAt, clickAt } = rig();
    helper.calls.length = 0;
    const res = await actions.doubleClick({ selector: SAVE });
    expect(res.point).toEqual({ x: 160, y: 112 });
    expect(sentAt()).toEqual([{ x: 280, y: 156 }]);
    expect((await clickAt(res.point.x, res.point.y)).at).toEqual({ x: 280, y: 156 });
    // An odd pixel is half a screen point, and comes back as the same pixel.
    expect((await actions.doubleClick({ coords: { x: 161, y: 599 } })).point).toEqual({
      x: 161,
      y: 599,
    });
  });

  it("returns drag and preflight points as coords, and posts screen points", async () => {
    const { actions, helper, sentAt } = rig();
    const args = { from: { selector: SAVE }, to: { coords: { x: 600, y: 400 } }, steps: 1 };
    const pre = await actions.drag({ ...args, preflight: true });
    expect(pre.preflight?.point).toEqual({ x: 160, y: 112 });
    helper.calls.length = 0;
    const res = await actions.drag(args);
    expect(res).toMatchObject({ from: { x: 160, y: 112 }, to: { x: 600, y: 400 } });
    const posted = [
      { x: 280, y: 156 },
      { x: 500, y: 300 },
      { x: 500, y: 300 },
    ];
    expect(sentAt()).toEqual(posted);
    helper.calls.length = 0;
    await actions.drag({ from: { coords: res.from! }, to: { coords: res.to! }, steps: 1 });
    expect(sentAt()).toEqual(posted);
  });

  it("returns points relative to the window where there is no pixel scale", async () => {
    const { actions } = rig("linux");
    expect((await actions.doubleClick({ selector: SAVE })).point).toEqual({ x: 80, y: 56 });
  });

  it("stays 1:1 while no capture succeeds", async () => {
    const { display, boxOf, clickAt } = rig();
    display.scale = 0;
    expect(await boxOf(SAVE)).toEqual({ x: 20, y: 40, width: 120, height: 32 });
    expect((await clickAt(80, 56)).at).toEqual({ x: 280, y: 156 });
    expect(display.captures).toBe(1);
  });

  it("takes no capture on Linux, where one can ask the person", async () => {
    const { display, boxOf } = rig("linux");
    expect(await boxOf(SAVE)).toEqual({ x: 20, y: 40, width: 120, height: 32 });
    expect(display.captures).toBe(0);
  });
});
