// Drift guard for the Swift copy of the settings registry (RFC 0023 section
// 2.2). CI builds no Swift, so it compares text: the checked-in
// macos/launcher/status-settings-registry.generated.swift must equal a fresh
// run of scripts/gen-settings-registry.mjs over src/settings/registry.json.
// The app build and the local Swift self-check must also compile the file, so
// both lists are pinned.
//
// Fix a failure with `node scripts/gen-settings-registry.mjs` and commit the result.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  CSHARP_HIGH_REACH_PATH,
  CSHARP_PATH,
  REGISTRY_PATH,
  SWIFT_PATH,
  generateHighReachTablesCSharp,
  generateSettingsRegistryCSharp,
  generateSettingsRegistrySwift,
  readHighReachTables,
  readRegistry,
} from "../../scripts/gen-settings-registry.mjs";
import { validateSettingsRegistry } from "../../src/settings/settings-registry.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const GENERATED = "launcher/status-settings-registry.generated.swift";
const CHECK = "launcher/status-settings-registry-check.swift";

describe("generated Swift settings registry", () => {
  it("the generator reads a valid registry", () => {
    expect(REGISTRY_PATH).toBe("src/settings/registry.json");
    expect(validateSettingsRegistry(readRegistry(ROOT))).toEqual([]);
  });

  it("the checked-in Swift file equals a fresh generation", () => {
    expect(read(SWIFT_PATH)).toBe(generateSettingsRegistrySwift(readRegistry(ROOT)));
  });

  it("the checked-in C# file equals a fresh generation", () => {
    expect(read(CSHARP_PATH)).toBe(generateSettingsRegistryCSharp(readRegistry(ROOT)));
  });

  it("the checked-in C# high-reach tables file equals a fresh generation from the shared JSON goldens", () => {
    const tables = readHighReachTables(ROOT);
    expect(read(CSHARP_HIGH_REACH_PATH)).toBe(
      generateHighReachTablesCSharp(tables.macos, tables.windows),
    );
  });

  it("the generator refuses values it cannot write safely as Swift or C# literals", () => {
    const byId = readRegistry(ROOT) as { entries: { id: string }[] };
    byId.entries[0]!.id = 'a"); exit(0); ("';
    expect(() => generateSettingsRegistrySwift(byId)).toThrow(/Swift identifier literal/);
    expect(() => generateSettingsRegistryCSharp(byId)).toThrow(/C# identifier literal/);

    const byTitle = readRegistry(ROOT) as { entries: { title: string }[] };
    byTitle.entries[0]!.title = "Bad \\(exit(0))";
    expect(() => generateSettingsRegistrySwift(byTitle)).toThrow(/Swift text literal/);
    expect(() => generateSettingsRegistryCSharp(byTitle)).toThrow(/C# text literal/);
  });

  it("build-app.sh checks for the generated file and compiles it into the launcher", () => {
    const script = read("scripts/macos/build-app.sh");
    const required = /for f in ([^;]*); do\n\s+\[ -f "\$MACOS_DIR\/\$f" \]/.exec(script)?.[1] ?? "";
    expect(required.split(/\s+/)).toContain(GENERATED);
    const sources = /LAUNCHER_SOURCES=\(\n([\s\S]*?)\n\)/.exec(script)?.[1] ?? "";
    expect(sources).toContain(`"$MACOS_DIR/${GENERATED}"`);
  });

  it("the Swift self-check compiles the table and its check, and runs the check", () => {
    const header = read("macos/launcher/status-model-check.swift");
    const command = /\/\/ Run on macOS:\n([\s\S]*?)\n\nimport/.exec(header)?.[1] ?? "";
    expect(command).toContain(`macos/${GENERATED}`);
    expect(command).toContain(`macos/${CHECK}`);
    expect(header).toMatch(/\n\s+checkSettingsRegistry\(\)\n/);
  });
});
