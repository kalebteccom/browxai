// The built-in block list (RFC 0025 section 2) held to its golden,
// test/fixtures/desktop-permabans/seed.json, which the app's Swift copy reads
// too. Every seed case refuses for every verb, listed or not, before any prompt
// and before the allowlist. Every near miss stays an ordinary app.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { DesktopPlatform } from "../../src/engine/desktop-types.js";
import { desktopAppVerdict } from "../../src/engine/adapters/desktop/desktop-app-policy.js";
import { highReachEntries } from "../../src/engine/adapters/desktop/desktop-high-reach.js";
import {
  formatIdentity,
  parseIdentity,
} from "../../src/engine/adapters/desktop/desktop-identity.js";
import {
  builtInBan,
  builtInPermabanEntries,
} from "../../src/engine/adapters/desktop/desktop-permaban.js";
import { helperBinaryName } from "../../src/engine/adapters/desktop/helper-layout.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface Seed {
  entries: Record<DesktopPlatform, { key: string; family: boolean; self: boolean }[]>;
  refuses: { platform: DesktopPlatform; identity: string; code: string }[];
  nearMisses: { platform: DesktopPlatform; identity: string }[];
}

const seed = JSON.parse(
  readFileSync(join(ROOT, "test", "fixtures", "desktop-permabans", "seed.json"), "utf8"),
) as Seed;

const PLATFORMS: readonly DesktopPlatform[] = ["macos", "windows", "linux"];
const VERBS = ["open", "launch", "quit"] as const;

describe("seed.json", () => {
  it.each(PLATFORMS)("[%s] equals the table in desktop-permaban.ts, in order", (platform) => {
    expect(seed.entries[platform]).toEqual(builtInPermabanEntries(platform).map((e) => ({ ...e })));
  });

  it("names the Windows and Linux helper by helper-layout.ts's file name", () => {
    expect(seed.entries.windows.find((e) => e.self)?.key).toBe(helperBinaryName("win32"));
    expect(seed.entries.linux.find((e) => e.self)?.key).toBe(helperBinaryName("linux"));
  });

  it("puts families on macOS only, and Browxai's own family first", () => {
    for (const platform of PLATFORMS) {
      const families = seed.entries[platform].filter((e) => e.family);
      if (platform !== "macos") expect(families).toEqual([]);
    }
    expect(seed.entries.macos[0]).toMatchObject({ key: "com.kalebtec.browxai", self: true });
  });

  it("leaves no app on both the block list and the high-reach list", () => {
    for (const platform of PLATFORMS) {
      for (const ids of Object.values(highReachEntries(platform))) {
        for (const raw of ids) {
          const form =
            platform === "macos"
              ? raw
              : platform === "windows"
                ? raw.endsWith(".exe")
                  ? `path:C:\\x\\${raw}`
                  : `aumid:${raw}!App`
                : `exe:/usr/bin/${raw}`;
          expect(builtInBan(parseIdentity(platform, form)), `${platform} ${raw}`).toBeUndefined();
        }
      }
    }
  });
});

describe("every seed case refuses", () => {
  it.each(seed.refuses)("[$platform] $identity: $code", ({ platform, identity, code }) => {
    const id = parseIdentity(platform, identity);
    const formatted = formatIdentity(id);
    const ordinary = parseIdentity(
      platform,
      platform === "macos"
        ? "com.example.mail"
        : platform === "windows"
          ? "path:C:\\Apps\\mail.exe"
          : "exe:/usr/bin/mail",
    );
    // Not listed, listed alone, listed with another app: the same refusal.
    for (const apps of [[], [id], [ordinary, id]]) {
      for (const verb of VERBS) {
        const v = desktopAppVerdict(verb, id, apps, platform);
        expect(v, `${verb} with ${apps.length} listed`).toMatchObject({
          kind: "refuse",
          code,
          detail: { identity: formatted, list: "built-in", listed: apps.length > 0 },
        });
        if (v.kind !== "refuse") continue;
        expect(v.error.startsWith(`${code}: An agent can't `)).toBe(true);
        // The text may reach a person: no identity, no path, no form prefix.
        const text = v.error.slice(code.length + 2).toLowerCase();
        expect(text).not.toContain(id.value.toLowerCase());
        expect(text).not.toMatch(/[\\/]|path:|exe:|desktop:|aumid:|com\.|\.exe/);
        expect(text.includes("browx_desktop_apps")).toBe(apps.length > 0);
      }
    }
  });
});

describe("every near miss stays an ordinary app", () => {
  it.each(seed.nearMisses)("[$platform] $identity", ({ platform, identity }) => {
    const id = parseIdentity(platform, identity);
    expect(builtInBan(id)).toBeUndefined();
    for (const verb of VERBS) {
      const v = desktopAppVerdict(verb, id, [id], platform);
      if (v.kind === "refuse") {
        expect(["desktop-app-self", "desktop-app-permabanned"]).not.toContain(v.code);
      }
    }
  });
});
