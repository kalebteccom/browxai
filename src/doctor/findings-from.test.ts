// The shared fact goldens: test/fixtures/doctor/facts-to-findings.json holds fact sets
// and the codes they raise on one surface. macos/launcher/status-doctor-findings-check.swift
// reads the same file, so the app's table and this function name the same codes.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { DETECTORS, FACT_KEYS, findingsFrom, type DoctorFacts } from "./findings-from.js";
import { parseFindingsRegistry, SURFACES, type Surface } from "./findings-registry.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const registry = parseFindingsRegistry(
  readFileSync(join(ROOT, "src", "doctor", "findings.json"), "utf8"),
);

interface GoldenCase {
  name: string;
  surface: Surface;
  facts: DoctorFacts;
  expected: string[];
}
const golden = JSON.parse(
  readFileSync(join(ROOT, "test", "fixtures", "doctor", "facts-to-findings.json"), "utf8"),
) as { version: number; cases: GoldenCase[] };

describe("findingsFrom over the fact goldens", () => {
  it("the golden file is well formed", () => {
    expect(golden.version).toBe(1);
    expect(golden.cases.length).toBeGreaterThanOrEqual(10);
    expect(new Set(golden.cases.map((c) => c.name)).size).toBe(golden.cases.length);
    for (const c of golden.cases) {
      expect(SURFACES, c.name).toContain(c.surface);
      for (const key of Object.keys(c.facts)) expect(FACT_KEYS, `${c.name}: ${key}`).toContain(key);
    }
  });

  it.each(golden.cases.map((c) => [c.name, c] as const))("%s", (_name, c) => {
    expect(findingsFrom(registry, c.facts, c.surface).map((f) => f.code)).toEqual(c.expected);
  });

  it("every code is raised by at least one case", () => {
    const raised = new Set(golden.cases.flatMap((c) => c.expected));
    expect([...raised].sort()).toEqual(registry.findings.map((f) => f.code).sort());
  });

  it("every detector belongs to exactly one finding", () => {
    expect(registry.findings.map((f) => f.detect).sort()).toEqual(Object.keys(DETECTORS).sort());
  });

  it("is pure: the same facts give the same answer and are left unchanged", () => {
    const c = golden.cases.find((g) => g.expected.length > 2)!;
    const before = JSON.stringify(c.facts);
    const first = findingsFrom(registry, c.facts, c.surface);
    expect(findingsFrom(registry, c.facts, c.surface)).toEqual(first);
    expect(JSON.stringify(c.facts)).toBe(before);
  });

  it("ignores prototype-chain detector names and malformed fact values", () => {
    const spoofed = {
      ...registry,
      findings: [
        {
          ...registry.findings[0]!,
          code: "test.proto-tostring",
          detect: "toString",
        },
        {
          ...registry.findings[0]!,
          code: "test.proto-ctor",
          detect: "constructor",
        },
      ],
    };
    expect(findingsFrom(spoofed, { platform: "linux" }, "cli")).toEqual([]);
    expect(findingsFrom(registry, null as unknown as DoctorFacts, "cli")).toEqual([]);

    const malformed = {
      platform: "macos",
      "install.kind": null,
      "node.major": null,
      "app.installed": true,
      "capabilities.effective": "native-desktop",
      "helper.running": false,
      "clients.connected": null,
      "clients.stale": "claude-desktop",
      "clients.ownServer": "cursor",
      "consent.currentVersion": Number.NaN,
      "consent.recordedVersion": null,
    } as unknown as DoctorFacts;
    expect(findingsFrom(registry, malformed, "cli")).toEqual([]);

    const malformedLinux = {
      platform: "linux",
      "install.kind": null,
      "node.major": null,
      "capabilities.effective": "native-desktop",
      "desktop.atspiReachable": false,
      "clients.connected": null,
      "clients.stale": "claude-desktop",
    } as unknown as DoctorFacts;
    expect(findingsFrom(registry, malformedLinux, "cli")).toEqual([]);

    const corruptConsent = {
      platform: "linux",
      "consent.currentVersion": 1,
      "consent.recordedVersion": Number.NaN,
    } as unknown as DoctorFacts;
    expect(findingsFrom(registry, corruptConsent, "cli").map((f) => f.code)).toEqual([
      "consent.pending",
    ]);

    const nonFiniteNode = {
      platform: "linux",
      "install.kind": "npm",
      "node.major": Number.NEGATIVE_INFINITY,
    } as unknown as DoctorFacts;
    expect(findingsFrom(registry, nonFiniteNode, "cli")).toEqual([]);
  });
});
