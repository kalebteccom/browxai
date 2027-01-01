// Pins the Linux release jobs in .github/workflows/release.yml (RFC 0026) and the
// Node pin file they build from. It reads the workflow as text: the checks are
// about who may hold which permission, what is pinned, and that the names the
// workflow produces are the names scripts/install.sh asks for.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./_linux-artifact-fixture.js";

const yaml = readFileSync(join(REPO, ".github/workflows/release.yml"), "utf8");
const helpers = readFileSync(join(REPO, ".github/workflows/helpers.yml"), "utf8");
const installer = readFileSync(join(REPO, "scripts/install.sh"), "utf8");

/** The text of one top-level job. */
function job(name: string): string {
  const lines = yaml.split("\n");
  const start = lines.findIndex((l) => l === `  ${name}:`);
  if (start < 0) throw new Error(`job ${name} not found`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^ {2}[a-z][a-z0-9-]*:$/.test(lines[i])) {
      end = i;
      break;
    }
  }
  // Comment lines belong to no job's behavior, and the ones above the next job
  // sit at the end of this slice.
  return lines
    .slice(start, end)
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
}

const LINUX_JOBS = [
  "build-linux-artifact",
  "stage-linux-installer",
  "attest-linux-release",
  "publish-linux-release",
];

/** The `key: value` lines of a job's permissions block. */
function permissions(text: string): string[] {
  const block = text.slice(text.indexOf("    permissions:"), text.indexOf("    steps:"));
  return (block.match(/^ {6}[a-z-]+: \S+/gm) ?? []).map((l) => l.trim().split(" #")[0]);
}

describe("release.yml Linux jobs", () => {
  it("keeps the workflow-level permissions empty and the tag trigger", () => {
    expect(yaml).toMatch(/^permissions: \{\}$/m);
    expect(yaml).toMatch(/on:\n {2}push:\n {4}tags:\n {6}- "v\*\.\*\.\*"/);
    const code = yaml.split("\n").filter((l) => !/^\s*#/.test(l));
    expect(code.join("\n")).not.toMatch(/pull_request/);
  });

  it("gives the build and stage jobs read-only contents and no OIDC token", () => {
    for (const name of ["build-linux-artifact", "stage-linux-installer"]) {
      const text = job(name);
      expect(text, name).toMatch(/permissions:\n {6}contents: read\n/);
      expect(text, name).not.toContain("id-token");
      expect(text, name).not.toContain("attestations");
      expect(text, name).not.toContain("environment:");
    }
  });

  it("gives the attest job read access, id-token and attestations write, behind the release environment", () => {
    const text = job("attest-linux-release");
    expect(text).toContain("    environment: release\n");
    expect(permissions(text)).toEqual(["contents: read", "id-token: write", "attestations: write"]);
  });

  it("gives the upload job contents write and no OIDC token, behind the release environment", () => {
    const text = job("publish-linux-release");
    expect(text).toContain("    environment: release\n");
    expect(permissions(text)).toEqual(["contents: write"]);
    expect(text).not.toContain("id-token");
    expect(text).not.toContain("attest-build-provenance");
    expect(text).toMatch(/needs: attest-linux-release\n/);
  });

  it("uploads only the bytes the attest job recorded, checked by a digest it passes as a job output", () => {
    expect(job("attest-linux-release")).toContain(
      "manifest-sha256: ${{ steps.manifest.outputs.sha256 }}",
    );
    expect(job("attest-linux-release")).toContain("name: linux-attested");
    expect(job("attest-linux-release")).toContain(
      'if [ "$(ls -1A | LC_ALL=C sort)" != "${expected}" ]; then',
    );
    expect(job("attest-linux-release")).toContain("ls -1A >&2");
    expect(job("attest-linux-release")).not.toMatch(/ls -1(?!A)/);
    expect(job("attest-linux-release")).toContain('grep -qxF "DEFAULT_VERSION=\\"${v}\\""');
    expect(job("attest-linux-release")).toContain(
      'grep -qxF "DEFAULT_SHA256_$(printf \'%s\' "${arch}" | tr a-z A-Z)=\\"${want}\\""',
    );
    expect(job("attest-linux-release")).toContain("find . -type l -print -quit");
    expect(job("attest-linux-release")).toContain(
      "find . -mindepth 1 ! -type d -print0 | LC_ALL=C sort -z | xargs -0 sha256sum",
    );
    expect(job("attest-linux-release")).not.toContain("sha256sum -- *");
    const text = job("publish-linux-release");
    expect(text).toContain("name: linux-attested");
    expect(text).toContain(
      "EXPECTED_MANIFEST: ${{ needs.attest-linux-release.outputs.manifest-sha256 }}",
    );
    const pubSymlink = text.indexOf("find . -type l -print -quit");
    const pubManifest = text.indexOf(
      "find . -mindepth 1 ! -type d -print0 | LC_ALL=C sort -z | xargs -0 sha256sum",
    );
    expect(pubSymlink).toBeGreaterThan(0);
    expect(pubManifest).toBeGreaterThan(pubSymlink);
    expect(text).not.toContain("sha256sum -- *");
    expect(text).toContain("sha256sum -c");
    // The manifest check comes before the upload step.
    expect(text.indexOf("EXPECTED_MANIFEST")).toBeLessThan(
      text.indexOf("softprops/action-gh-release"),
    );
  });

  it("holds id-token write in exactly the two registry jobs and the Linux attest job", () => {
    const holders = yaml
      .split("\n")
      .map((l, i, all) => ({ l, i, all }))
      .filter(({ l }) => /^ {6}id-token: write/.test(l))
      .map(({ i, all }) => {
        for (let j = i; j >= 0; j -= 1) {
          const m = /^ {2}([a-z][a-z0-9-]*):$/.exec(all[j]);
          if (m) return m[1];
        }
        return "";
      });
    expect(holders.sort()).toEqual(["attest-linux-release", "publish", "publish-plugins"]);
  });

  it("uses no repository secret anywhere", () => {
    expect(yaml).not.toMatch(/secrets\.(?!GITHUB_TOKEN)/);
  });

  it("pins every action by full commit SHA", () => {
    const uses = yaml.split("\n").filter((l) => /^\s+- uses:|^\s+uses:/.test(l));
    expect(uses.length).toBeGreaterThan(10);
    for (const line of uses) expect(line, line).toMatch(/uses: [\w./-]+@[0-9a-f]{40}( |$)/);
  });

  it("attests with the same pinned action as helpers.yml, over the tarballs, the installer and the SBOMs", () => {
    const text = job("attest-linux-release");
    const pin = /uses: (actions\/attest-build-provenance@[0-9a-f]{40})/.exec(helpers)?.[1];
    expect(pin).toBeDefined();
    expect(text).toContain(`uses: ${pin}`);
    for (const subject of [
      "release-linux/*.tar.gz",
      "release-linux/install.sh",
      "release-linux/*.sbom.cdx.json",
    ]) {
      expect(text).toContain(subject);
    }
  });

  it("runs only for stable tags and after the registry publish and the release exist", () => {
    for (const name of LINUX_JOBS)
      expect(job(name), name).toContain("if: ${{ !contains(github.ref_name, '-') }}");
    expect(job("attest-linux-release")).toMatch(
      /needs: \[publish, create-release, build-linux-artifact, stage-linux-installer\]/,
    );
    expect(job("build-linux-artifact")).toMatch(/needs: \[build, reproducibility\]/);
  });

  it("builds on a native runner per architecture and packs twice", () => {
    const text = job("build-linux-artifact");
    expect(text).toContain("runner: ubuntu-24.04\n");
    expect(text).toContain("runner: ubuntu-24.04-arm\n");
    expect(text).toContain("--verify-reproducible");
    expect(text).not.toContain("cache: pnpm");
    const symlinkCheck = text.indexOf("find . -type l -print -quit");
    const copy = text.indexOf('cp -R . "${GITHUB_WORKSPACE}/"');
    expect(symlinkCheck).toBeGreaterThan(0);
    expect(copy).toBeGreaterThan(symlinkCheck);
  });

  it("checks the exact asset names that scripts/install.sh downloads", () => {
    const prefix = /^ARTIFACT_PREFIX="([^"]*)"$/m.exec(installer)?.[1];
    const ext = /^ARTIFACT_EXT="([^"]*)"$/m.exec(installer)?.[1];
    expect(`${prefix}.${ext}`).toBe("browxai.tar.gz");
    const text = job("attest-linux-release");
    for (const arch of ["x64", "arm64"]) {
      expect(text).toContain(`"browxai-\${v}-linux-${arch}.tar.gz"`);
      expect(text).toContain(`"browxai-\${v}-linux-${arch}.tar.gz.sha256"`);
    }
    expect(text).toContain('"install.sh.sha256"');
  });

  it("is the workflow and repository that scripts/install.sh pins for gh attestation verify", () => {
    expect(/^ATTESTATION_REPO="([^"]*)"$/m.exec(installer)?.[1]).toBe("kalebteccom/browxai");
    expect(/^ATTESTATION_WORKFLOW="([^"]*)"$/m.exec(installer)?.[1]).toBe(
      "kalebteccom/browxai/.github/workflows/release.yml",
    );
    expect(installer).toContain('--source-ref "refs/tags/v${VERSION}"');
    expect(yaml).toMatch(/^name: release$/m);
  });

  it("refuses to overwrite release assets and leaves the job that creates the Release alone", () => {
    expect(job("publish-linux-release")).toContain("Refuse to overwrite existing release assets");
    expect(job("publish-linux-release")).not.toContain("prerelease:");
    expect(job("create-release")).toContain("files: release-sbom/sbom.cdx.json");
    expect(job("create-release")).toContain("body_path: release-notes.md");
  });

  it("does not touch the registry publish job", () => {
    const text = job("publish");
    expect(text).toContain("--provenance --access public --tag next");
    expect(text).toContain("id-token: write");
    expect(text).not.toContain("linux");
  });
});

describe("packaging/node-pins.json", () => {
  const pins = JSON.parse(readFileSync(join(REPO, "packaging/node-pins.json"), "utf8")) as {
    version: string;
    tarballs: Record<string, { filename: string; sha256: string }>;
  };

  it("pins the same Node version as the macOS app", () => {
    const mac = readFileSync(join(REPO, "macos/node-version.txt"), "utf8").trim();
    expect(pins.version).toBe(mac);
    expect(Number(pins.version.split(".")[0])).toBeGreaterThanOrEqual(22);
  });

  it("holds a lowercase SHA-256 and a matching filename for every target", () => {
    expect(Object.keys(pins.tarballs).sort()).toEqual([
      "darwin-arm64",
      "darwin-x64",
      "linux-arm64",
      "linux-x64",
      "win-x64",
    ]);
    for (const [target, entry] of Object.entries(pins.tarballs)) {
      expect(entry.sha256, target).toMatch(/^[0-9a-f]{64}$/);
      const extPattern = target.startsWith("win-") ? "\\.zip" : "\\.tar\\.(xz|gz)";
      expect(entry.filename, target).toMatch(
        new RegExp(`^node-v${pins.version.replaceAll(".", "\\.")}-${target}${extPattern}$`),
      );
    }
  });
});
