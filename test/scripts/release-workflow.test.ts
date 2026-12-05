// Pins the prerelease rule in .github/workflows/release.yml. A tag with a "-" in
// its version goes to npm's `next` dist-tag and creates a GitHub Release flagged
// as a prerelease, so neither npm's `latest` nor GitHub's latest release moves to
// it. Both steps must use the same rule.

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
