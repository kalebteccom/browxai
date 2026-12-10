// Drift guard for the Swift copy of the doctor findings registry (RFC 0024 section
// 5.1). CI builds no Swift, so it compares text: the checked-in
// macos/launcher/status-doctor-findings.generated.swift must equal a fresh run of
// scripts/gen-doctor-findings.mjs over src/doctor/findings.json. The app build and
// the local Swift self-check must also compile the file, so both lists are pinned.
//
// Fix a failure with `node scripts/gen-doctor-findings.mjs` and commit the result.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  CSHARP_PATH,
  REGISTRY_PATH,
  SWIFT_PATH,
  generateDoctorFindingsCSharp,
  generateDoctorFindingsSwift,
  readRegistry,
} from "../../scripts/gen-doctor-findings.mjs";
import { validateFindingsRegistry } from "../../src/doctor/findings-registry.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");
const GENERATED = "launcher/status-doctor-findings.generated.swift";
const CHECK = "launcher/status-doctor-findings-check.swift";

describe("generated Swift doctor findings", () => {
  it("the generator reads a valid registry", () => {
    expect(REGISTRY_PATH).toBe("src/doctor/findings.json");
    expect(validateFindingsRegistry(readRegistry(ROOT))).toEqual([]);
  });

  it("the checked-in Swift file equals a fresh generation", () => {
    expect(read(SWIFT_PATH)).toBe(generateDoctorFindingsSwift(readRegistry(ROOT)));
  });

  it("the checked-in C# file equals a fresh generation", () => {
    expect(read(CSHARP_PATH)).toBe(generateDoctorFindingsCSharp(readRegistry(ROOT)));
  });

  it("the generator refuses a value it cannot write as a plain literal", () => {
    const registry = readRegistry(ROOT) as { findings: { details: string[] }[] };
    registry.findings[0]!.details = ['a"); exit(0); ("'];
    expect(() => generateDoctorFindingsSwift(registry)).toThrow(/Swift literal/);
    expect(() => generateDoctorFindingsCSharp(registry)).toThrow(/C# literal/);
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
    expect(header).toMatch(/\n\s+checkDoctorFindings\(\)\n/);
  });
});
