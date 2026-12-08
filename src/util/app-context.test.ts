import { describe, expect, it } from "vitest";
import { BROWXAI_APP_BUNDLE_ID, isRunningInMacosApp } from "./app-context.js";

const APP_NODE = "/Applications/Browxai.app/Contents/Resources/node/bin/node";
const VALID_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>${BROWXAI_APP_BUNDLE_ID}</string>
</dict>
</plist>`;

describe("isRunningInMacosApp", () => {
  it("returns true on macOS when execPath is inside a bundle with Browxai's bundle id", () => {
    const readFile = (path: string): string => {
      expect(path).toBe("/Applications/Browxai.app/Contents/Info.plist");
      return VALID_PLIST;
    };
    expect(isRunningInMacosApp({ platform: "darwin", execPath: APP_NODE, readFile })).toBe(true);
  });

  it("returns false off macOS without reading Info.plist", () => {
    let called = false;
    const readFile = (): string => {
      called = true;
      return VALID_PLIST;
    };
    expect(isRunningInMacosApp({ platform: "linux", execPath: APP_NODE, readFile })).toBe(false);
    expect(isRunningInMacosApp({ platform: "win32", execPath: APP_NODE, readFile })).toBe(false);
    expect(called).toBe(false);
  });

  it("returns false when execPath is outside any .app bundle", () => {
    expect(
      isRunningInMacosApp({
        platform: "darwin",
        execPath: "/opt/homebrew/bin/node",
        readFile: () => VALID_PLIST,
      }),
    ).toBe(false);
  });

  it("returns false for another app's bundle id", () => {
    const other = VALID_PLIST.replace(BROWXAI_APP_BUNDLE_ID, "com.example.other");
    expect(
      isRunningInMacosApp({
        platform: "darwin",
        execPath: "/Applications/Other.app/Contents/Resources/node/bin/node",
        readFile: () => other,
      }),
    ).toBe(false);
  });

  it("returns false when Info.plist cannot be read", () => {
    expect(
      isRunningInMacosApp({
        platform: "darwin",
        execPath: APP_NODE,
        readFile: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toBe(false);
  });
});
