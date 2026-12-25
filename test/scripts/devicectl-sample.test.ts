import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { parsePhysicalDevices } from "../../src/engine/adapters/ios/devicectl.js";
import {
  DEVICE_NAMES,
  DEVICE_UDIDS,
  DEVICECTL_LIST,
  IPAD_ID,
  OTHER_PHONE_ID,
  PHONE_ID,
  WATCH_ID,
} from "../../src/engine/adapters/ios/__fixtures__/devicectl-devices.js";

const SCRIPT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../scripts/ios/devicectl-sample.mjs",
);

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function maskedText(value: unknown): string {
  dir = mkdtempSync(join(tmpdir(), "browx-devicectl-sample-"));
  const file = join(dir, "devices.json");
  writeFileSync(file, JSON.stringify(value));
  return execFileSync(process.execPath, [SCRIPT, file], { encoding: "utf8" });
}

it("keeps models, versions and states, and the parser still reads the result", () => {
  const before = parsePhysicalDevices(DEVICECTL_LIST);
  const after = parsePhysicalDevices(JSON.parse(maskedText(DEVICECTL_LIST)));
  expect(before.length).toBeGreaterThan(0);
  expect(after).toEqual(
    before.map((d) => ({
      ...d,
      identifier: "<string>",
      ...(d.udid ? { udid: "<string>" } : {}),
    })),
  );
});

it("prints no name, identifier, UDID, serial number, ECID or hostname", () => {
  const text = maskedText(DEVICECTL_LIST);
  const ids = [PHONE_ID, OTHER_PHONE_ID, IPAD_ID, WATCH_ID];
  for (const private_ of [...DEVICE_NAMES, ...DEVICE_UDIDS, ...ids]) {
    expect(text).not.toContain(private_);
  }
  expect(text).not.toMatch(/FAKESERIAL0|1234567890|coredevice\.local/);
});

it("masks a string or number under a key it does not know", () => {
  expect(JSON.parse(maskedText({ newField: "Ana", nested: [{ phoneNumber: 600000000 }] }))).toEqual(
    { newField: "<string>", nested: [{ phoneNumber: 0 }] },
  );
});
