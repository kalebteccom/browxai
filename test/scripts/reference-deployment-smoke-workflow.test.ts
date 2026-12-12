// Guards .github/workflows/reference-deployment-smoke.yml the way
// linux-artifact-dry-run-workflow.test.ts guards the Linux dry run. The workflow runs
// by hand only, with one version input, no secret, no write permission and every
// action pinned by full commit SHA, the same pins release.yml uses.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./_linux-artifact-fixture.js";

const NAME = "reference-deployment-smoke.yml";
const yaml = readFileSync(join(REPO, ".github/workflows", NAME), "utf8");
const release = readFileSync(join(REPO, ".github/workflows/release.yml"), "utf8");

/** The workflow without comment lines. */
const code = yaml
  .split("\n")
  .filter((l) => !/^\s*#/.test(l))
  .join("\n");

/** `owner/repo@sha` of every `uses:` line. */
function pins(text: string): string[] {
  return [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)@(\S+)/gm)].map((m) => `${m[1]}@${m[2]}`);
}

describe("reference-deployment-smoke.yml", () => {
  it("triggers by hand only, with one required version input", () => {
    const on = code.slice(code.indexOf("\non:"), code.indexOf("\npermissions:"));
    expect(on).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(on).toMatch(/^ {4}inputs:\n {6}version:\n(?: {8}.+\n)*? {8}required: true\n/m);
    expect(on).not.toMatch(/push|pull_request|schedule|workflow_run|release:|workflow_call/);
    expect(on).not.toMatch(/^ {4}tags:/m);
  });

  it("keeps the workflow-level permissions empty and gives the one job read-only contents", () => {
    expect(code).toMatch(/^permissions: \{\}$/m);
    const jobs = code.slice(code.indexOf("\njobs:"));
    expect([...jobs.matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map((m) => m[1])).toEqual([
      "reference-deployment",
    ]);
    expect(jobs).toMatch(/^ {4}permissions:\n {6}contents: read\n/m);
    expect(code.match(/^\s+[a-z-]+: (read|write|none)$/gm)).toEqual(["      contents: read"]);
    expect(code).not.toContain("id-token");
    expect(code).not.toContain("attestations");
    expect(code).not.toContain("environment:");
  });

  it("uses no secret and no token", () => {
    expect(code).not.toMatch(/secrets\./);
    expect(code).not.toMatch(/GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN/);
    expect(code).not.toMatch(/\bgh (release|attestation|api|auth)\b/);
  });

  it("pins every action by full commit SHA, the same pins release.yml uses", () => {
    const used = pins(code);
    expect(used.length).toBeGreaterThanOrEqual(1);
    const inRelease = new Set(pins(release));
    for (const pin of used) {
      expect(pin, pin).toMatch(/@[0-9a-f]{40}$/);
      expect(inRelease.has(pin), `${pin} is not pinned in release.yml`).toBe(true);
    }
  });

  it("does not persist credentials or cache anything", () => {
    expect(code).toMatch(/persist-credentials: false/);
    expect(code).not.toMatch(/^\s+cache:/m);
  });

  it("hands the version to the script through the environment, not the command line text", () => {
    expect(code).toMatch(/^ {10}VERSION: \$\{\{ inputs\.version \}\}$/m);
    const runs = [...code.matchAll(/^\s+run: (.+)$/gm)].map((m) => m[1]);
    expect(runs).toEqual(['bash test/scripts/reference-deployment-smoke.sh --version "$VERSION"']);
    for (const r of runs) expect(r).not.toContain("${{");
  });

  it("calls docker only through the smoke script", () => {
    expect(code).not.toMatch(/\bdocker\b/);
    expect(code).not.toMatch(/\bprune\b|\bxargs\b/);
  });
});
