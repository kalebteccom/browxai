// Guards .github/workflows/linux-artifact-dry-run.yml (RFC 0026, slice N4) the way
// test/scripts/linux-release-workflow.test.ts guards release.yml. The workflow
// follows windows-native-tests.yml: it runs on push to main for a path filter and by
// hand, never on pull_request or a tag, with no secret, no write permission and
// every action pinned by full commit SHA.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./_linux-artifact-fixture.js";

const NAME = "linux-artifact-dry-run.yml";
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

describe("linux-artifact-dry-run.yml", () => {
  it("triggers on push to main and by hand only", () => {
    const on = code.slice(code.indexOf("\non:"), code.indexOf("\npermissions:"));
    expect(on).toMatch(/^ {2}workflow_dispatch:$/m);
    expect(on).toMatch(/^ {2}push:\n {4}branches:\n {6}- main\n {4}paths:\n/m);
    expect(on).not.toMatch(/pull_request/);
    expect(on).not.toMatch(/^ {4}tags:/m);
    expect(on).not.toMatch(/schedule|workflow_run|release:/);
  });

  it("runs when a file that decides what pnpm installs changes", () => {
    for (const file of ["pnpm-lock.yaml", "package.json", "pnpm-workspace.yaml", ".npmrc"]) {
      expect(code).toContain(`      - "${file}"\n`);
    }
  });

  it("keeps the workflow-level permissions empty and gives the one job read-only contents", () => {
    expect(code).toMatch(/^permissions: \{\}$/m);
    const jobs = code.slice(code.indexOf("\njobs:"));
    expect([...jobs.matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map((m) => m[1])).toEqual([
      "linux-installer-container",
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
    expect(used.length).toBeGreaterThanOrEqual(3);
    const inRelease = new Set(pins(release));
    for (const pin of used) {
      expect(pin, pin).toMatch(/@[0-9a-f]{40}$/);
      expect(inRelease.has(pin), `${pin} is not pinned in release.yml`).toBe(true);
    }
  });

  it("does not persist credentials, cache the package store or run install scripts", () => {
    expect(code).toMatch(/persist-credentials: false/);
    expect(code).not.toMatch(/^\s+cache:/m);
    expect(code).toContain("pnpm install --frozen-lockfile --ignore-scripts");
  });

  it("builds the tarball twice-checked and runs the container test on it", () => {
    expect(code).toContain(
      "scripts/linux/build-tarball.sh --arch x64 --verify-reproducible --out out-linux",
    );
    expect(code).toContain(
      "bash test/scripts/linux-installer-container.sh --release-dir out-linux",
    );
    expect(code).toContain("bash test/scripts/check-signer-workflow.sh");
    // The signer-workflow check and the build come before the container run.
    expect(code.indexOf("bash test/scripts/check-signer-workflow.sh")).toBeLessThan(
      code.indexOf("bash test/scripts/linux-installer-container.sh"),
    );
  });

  it("has a path filter that names files which exist and covers the artifact", () => {
    const paths = [...code.slice(code.indexOf("    paths:")).matchAll(/^ {6}- "([^"]+)"$/gm)].map(
      (m) => m[1],
    );
    expect(paths).toEqual(
      expect.arrayContaining([
        "scripts/install.sh",
        "scripts/linux/**",
        "scripts/prune-deploy-lockfile.mjs",
        "packaging/node-pins.json",
        "test/scripts/linux-installer-container.sh",
        "test/scripts/linux-installer-container/**",
        `.github/workflows/${NAME}`,
        "src/cli/linux-tarball.ts",
        "src/setup/command-link.ts",
      ]),
    );
    for (const p of paths) {
      const literal = p.replace(/\/\*\*$/, "");
      expect(existsSync(join(REPO, literal)), `${p} matches nothing`).toBe(true);
    }
  });
});
