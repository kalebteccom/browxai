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
    expect(build).toContain('pnpm test:keystone "${files[@]}" || failed="${failed} ${shard}"');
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

  it("publishes a '-' tag to npm's next dist-tag", () => {
    expect(yaml).toContain('if [[ "${GITHUB_REF_NAME}" == *-* ]]; then');
    expect(yaml).toContain("npm publish --provenance --access public --tag next");
  });
});
