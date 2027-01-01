// Pins the prerelease rule in .github/workflows/release.yml. A tag with a "-" in
// its version goes to npm's `next` dist-tag and creates a GitHub Release flagged
// as a prerelease, so neither npm's `latest` nor GitHub's latest release moves to
// it. Both steps must use the same rule. It also pins that nothing publishes
// before the keystone shards pass: they run in the `build` job, and every job
// that publishes or attaches release files waits on it, directly or through
// another job.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RELEASE_WORKFLOW = join(ROOT, ".github", "workflows", "release.yml");

/** The lines of one `uses:` step, up to the next step or job. */
function stepLines(text: string, action: string): string[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.includes(`uses: ${action}@`));
  if (start < 0) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (t.startsWith("- ") || /^ {0,4}\S/.test(lines[i])) break;
    out.push(t);
  }
  return out;
}

/** The text of one top-level job, up to the next one. */
function jobText(text: string, name: string): string {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l === `  ${name}:`);
  if (start < 0) return "";
  const end = lines.findIndex((l, i) => i > start && /^ {2}[a-z][a-z0-9-]*:$/.test(l));
  return lines.slice(start, end < 0 ? lines.length : end).join("\n");
}

/** The job names on a job's `needs:` line. */
function needs(text: string, name: string): string[] {
  const m = /^ {4}needs: (?:\[(.*)\]|(\S+))$/m.exec(jobText(text, name));
  if (!m) return [];
  return (m[1] ?? m[2]).split(",").map((n) => n.trim());
}

describe("release workflow keystone gate", () => {
  const yaml = readFileSync(RELEASE_WORKFLOW, "utf8");

  it("runs all four keystone shards in the build job, with no raised budget", () => {
    const build = jobText(yaml, "build");
    expect(build).toMatch(/^ {10}for shard in 1 2 3 4; do$/m);
    expect(build).toContain('list="$(node scripts/keystone-shard.mjs "${shard}" --count 4)"');
    expect(build).toContain("declare -a all_shards=()");
    expect(build).toContain('all_shards+=("${shard}")');
    expect(build).not.toContain("all_shards=(1 2 3 4)");
    expect(build).toContain("MAX_PARALLEL=2");
    expect(build).toContain('TMPDIR="${log_dir}/tmp-${shard}" BROWX_REQUIRE_BROWSER=1 \\');
    expect(build).toContain(
      'pnpm test:keystone "${files[@]}" > "${log_dir}/shard-${shard}.log" 2>&1 || rc=$?',
    );
    expect(build).toContain('if [ "${rc}" != "0" ]; then');
    expect(build).toContain('failed="${failed} ${shard}"');
    expect(build).toContain('BROWX_REQUIRE_BROWSER: "1"');
    expect(build).toContain("BROWX_CHANNEL: chromium");
    expect(yaml).not.toMatch(/BROWX_KEYSTONE_(SHARD|FILE)_(TARGET|CEILING)_S/);
    expect(build).not.toMatch(/secrets\./);
    expect(build).toMatch(/permissions:\n {6}contents: read\n/);
  });

  it("makes every publish job wait on the build job that runs the keystones", () => {
    for (const name of ["publish", "publish-plugins", "build-linux-artifact"]) {
      expect(needs(yaml, name)).toEqual(["build", "reproducibility"]);
    }
    for (const name of ["reproducibility", "sbom"]) {
      expect(needs(yaml, name)).toEqual(["build"]);
    }
    expect(needs(yaml, "create-release")).toEqual(["reproducibility", "sbom"]);
  });
});

describe("release workflow tag check", () => {
  const yaml = readFileSync(RELEASE_WORKFLOW, "utf8");

  it("checks the commit is on main, the tag is strict semver, and matches package.json before the build", () => {
    const text = jobText(yaml, "check-tag");
    expect(text).toContain("fetch-depth: 0");
    expect(text).toContain("git merge-base --is-ancestor HEAD refs/remotes/origin/main");
    expect(text).toContain("*$'\\n'*)");
    expect(text).toContain("grep -Eq '^v[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.-]+)?$'");
    expect(text).toContain('if [ "${version}" != "${GITHUB_REF_NAME#v}" ]; then');
    expect(needs(yaml, "build")).toEqual(["check-tag"]);
  });
});

describe("release workflow dist handover", () => {
  const yaml = readFileSync(RELEASE_WORKFLOW, "utf8");

  it("records the digest of the compared files as a job output", () => {
    expect(jobText(yaml, "reproducibility")).toContain(
      "dist-manifest-sha256: ${{ steps.manifest.outputs.sha256 }}",
    );
  });

  it("checks that digest before the files reach the checkout, in every job that releases dist", () => {
    for (const name of ["publish", "publish-plugins", "build-linux-artifact"]) {
      const text = jobText(yaml, name);
      const check = text.indexOf(
        "EXPECTED_MANIFEST: ${{ needs.reproducibility.outputs.dist-manifest-sha256 }}",
      );
      const symlinkCheck = text.indexOf('find . -type l -print -quit');
      const copy = text.indexOf('cp -R . "${GITHUB_WORKSPACE}/"');
      expect(text, name).toContain("path: ${{ runner.temp }}/release-dist");
      expect(text, name).not.toMatch(/^ +path: \.\/$/m);
      expect(check, name).toBeGreaterThan(0);
      expect(symlinkCheck, name).toBeGreaterThan(check);
      expect(copy, name).toBeGreaterThan(symlinkCheck);
    }
  });
});

describe("release workflow npm version", () => {
  const yaml = readFileSync(RELEASE_WORKFLOW, "utf8");
  const pins = JSON.parse(readFileSync(join(ROOT, "packaging", "node-pins.json"), "utf8")) as {
    version: string;
  };

  it("runs the npm of the pinned Node release in the registry jobs and installs none", () => {
    for (const name of ["publish", "publish-plugins"]) {
      const text = jobText(yaml, name);
      expect(text, name).toContain(`node-version: "${pins.version}"`);
      expect(text, name).toContain("printf '%s\\n' 11.5.1");
    }
    expect(yaml).not.toMatch(/npm (?:install|i) (?:-g|--global)/);
  });
});

describe("release workflow SBOM", () => {
  const yaml = readFileSync(RELEASE_WORKFLOW, "utf8");

  it("runs cdxgen with read access and creates the Release from a job that installs nothing", () => {
    // Without comment lines: the next job's header comment falls inside this block.
    const sbom = jobText(yaml, "sbom").replace(/^\s*#.*$/gm, "");
    expect(sbom).toMatch(/permissions:\n {6}contents: read\n/);
    expect(sbom).not.toContain("contents: write");
    expect(sbom).toContain("sbom-manifest-sha256: ${{ steps.manifest.outputs.sha256 }}");
    expect(sbom).toContain("sha256sum sbom.cdx.json | cut -d' ' -f1");
    const release = jobText(yaml, "create-release");
    expect(release).toContain("    environment: release\n");
    expect(release).toContain("contents: write");
    expect(release).not.toContain("id-token");
    expect(release).not.toContain("pnpm");
    const sbomCheck = release.indexOf(
      "EXPECTED_SBOM_SHA256: ${{ needs.sbom.outputs.sbom-manifest-sha256 }}",
    );
    const overwriteCheck = release.indexOf("Refuse to overwrite existing release asset");
    const ghRelease = release.indexOf("softprops/action-gh-release");
    expect(sbomCheck).toBeGreaterThan(0);
    expect(overwriteCheck).toBeGreaterThan(sbomCheck);
    expect(ghRelease).toBeGreaterThan(overwriteCheck);
    expect(release).toContain('grep -qxF "sbom.cdx.json"');
    expect(release).toContain('grep -qi "release not found"');
  });
});

describe("release workflow prerelease rule", () => {
  const yaml = readFileSync(RELEASE_WORKFLOW, "utf8");

  it("flags the GitHub Release as a prerelease when the tag has a '-'", () => {
    const step = stepLines(yaml, "softprops/action-gh-release");
    expect(step.length).toBeGreaterThan(0);
    expect(step).toContain("prerelease: ${{ contains(github.ref_name, '-') }}");
    expect(step.some((l) => l.startsWith("make_latest:"))).toBe(false);
  });

  it("publishes a '-' tag to npm's next dist-tag with --ignore-scripts", () => {
    const publish = jobText(yaml, "publish");
    expect(publish).toContain('if [[ "${GITHUB_REF_NAME}" == *-* ]]; then');
    expect(publish).toContain(
      "npm publish --provenance --access public --tag next --ignore-scripts",
    );
    expect(publish).toContain("npm publish --provenance --access public --ignore-scripts");
    const plugins = jobText(yaml, "publish-plugins");
    expect(plugins).toContain("npm publish --provenance --access public --ignore-scripts");
    expect(plugins).toContain('[ -d "${dir}" ] && [ -f "${dir}/package.json" ] || continue');
    expect(plugins).toContain('process.argv[1] + "/package.json"');
    expect(plugins).toContain("view_rc=0");
    expect(plugins).toContain('grep -qxF "${version}"');
    expect(plugins).toContain('grep -qE "(npm (error|ERR!) code E404|404 Not Found)"');
  });
});
