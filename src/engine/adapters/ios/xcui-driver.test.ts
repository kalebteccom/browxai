import { describe, expect, it } from "vitest";
import type { IosDeviceHost } from "./device-host.js";
import type { WdaClient } from "./wda-client.js";
import { IosXcuiDriver } from "./xcui-driver.js";

function pngHeader(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

const PHONE = { x: 0, y: 0, width: 390, height: 844 };

/** `reported` is WebDriverAgent's own scale, absent on a build that has none. */
function rig(shot: () => Buffer, frame = PHONE, reported?: number) {
  const sent: unknown[] = [];
  let shots = 0;
  const button = { type: "Button", rect: { x: 10, y: 20, width: 100, height: 40 } };
  const wda = {
    source: () => Promise.resolve({ type: "Application", rect: frame, children: [button] }),
    screenScale: () => Promise.resolve(reported),
    tap: (x: number, y: number) => Promise.resolve(void sent.push({ x, y })),
    drag: (from: unknown, to: unknown, s: number) => Promise.resolve(void sent.push([from, to, s])),
  };
  const host = {
    screenshot: () => {
      shots++;
      return Promise.resolve().then(shot);
    },
  };
  const driver = new IosXcuiDriver(wda as unknown as WdaClient, host as unknown as IosDeviceHost);
  return { driver, sent, shots: () => shots };
}

describe("IosXcuiDriver: screenshot pixels", () => {
  it("reports frames in screenshot pixels and sends taps and drags in points", async () => {
    const { driver, sent, shots } = rig(() => pngHeader(1170, 2532));
    const tree = await driver.hierarchy();
    expect(tree.rect).toEqual({ x: 0, y: 0, width: 1170, height: 2532 });
    expect(tree.children[0]?.rect).toEqual({ x: 30, y: 60, width: 300, height: 120 });
    // The centre of that box, as an agent reads it off the image.
    await driver.tap({ x: 180, y: 120 });
    await driver.swipe({ x: 30, y: 300 }, { x: 30, y: 60 }, 500);
    expect(sent).toEqual([{ x: 60, y: 40 }, [{ x: 10, y: 100 }, { x: 10, y: 20 }, 0.5]]);
    expect(shots()).toBe(1);
  });

  it("measures before a tap that comes first, and on a rotated screen", async () => {
    const { driver, sent } = rig(() => pngHeader(1170, 2532), {
      x: 0,
      y: 0,
      width: 844,
      height: 390,
    });
    await driver.tap({ x: 30, y: 60 });
    expect(sent).toEqual([{ x: 10, y: 20 }]);
  });

  it("prefers the scale WebDriverAgent reports, so an app smaller than the screen is right", async () => {
    const small = { x: 0, y: 0, width: 375, height: 667 };
    const { driver, sent, shots } = rig(() => pngHeader(2048, 2732), small, 2);
    expect((await driver.hierarchy()).children[0]?.rect.x).toBe(20);
    await driver.tap({ x: 30, y: 60 });
    expect(sent).toEqual([{ x: 15, y: 30 }]);
    expect(shots()).toBe(0);
  });

  it("does not trust an image smaller than the frame", async () => {
    const { driver, sent } = rig(() => pngHeader(1, 1));
    await driver.tap({ x: 30, y: 60 });
    expect(sent).toEqual([{ x: 30, y: 60 }]);
  });

  it("taps nothing when the scale cannot be measured", async () => {
    const { driver, sent } = rig(() => {
      throw new Error("no screenshot");
    });
    await expect(driver.tap({ x: 30, y: 60 })).rejects.toThrow("no screenshot");
    expect(sent).toEqual([]);
  });
});
