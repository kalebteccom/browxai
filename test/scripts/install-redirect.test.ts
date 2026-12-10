// Pins the browxai.com installer redirect (RFC 0026 section 5): a plain 302 to
// the latest GitHub Release asset, HTTPS only, no proxying, no rewrite, and
// never cached. File-content checks only: no network, no Netlify.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

const GITHUB_LATEST = "https://github.com/kalebteccom/browxai/releases/latest/download";

interface Rule {
  readonly from: string;
  readonly to: string;
  readonly status: string;
}

/** Non-comment lines of `_redirects`: `from to status`. */
function redirectRules(text: string): Rule[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && !l.startsWith("#"))
    .map((l) => {
      const [from = "", to = "", status = ""] = l.split(/\s+/);
      return { from, to, status };
    });
}

describe("browxai.com installer redirect", () => {
  const rules = redirectRules(read("website/public/_redirects"));
  const find = (from: string): Rule | undefined => rules.find((r) => r.from === from);

  it("sends /install.sh to the latest GitHub Release asset with a forced 302", () => {
    expect(find("/install.sh")).toEqual({
      from: "/install.sh",
      to: `${GITHUB_LATEST}/install.sh`,
      status: "302!",
    });
  });

  it("sends /install.sh.sha256 to the matching latest-release asset with a forced 302", () => {
    expect(find("/install.sh.sha256")).toEqual({
      from: "/install.sh.sha256",
      to: `${GITHUB_LATEST}/install.sh.sha256`,
      status: "302!",
    });
  });

  it("holds exactly one rule per installer path, none cached (301) or proxied (200)", () => {
    const installer = rules.filter((r) => r.from.startsWith("/install.sh"));
    expect(installer.map((r) => r.from).sort()).toEqual(["/install.sh", "/install.sh.sha256"]);
    for (const r of installer) {
      expect(r.status).toBe("302!");
      expect(r.to.startsWith("https://")).toBe(true);
      expect(r.to).not.toContain("http://");
      expect(r.to).not.toContain(":splat");
      expect(r.to).not.toContain("*");
    }
  });

  it("marks both installer paths no-store in _headers", () => {
    const headers = read("website/public/_headers");
    for (const path of ["/install.sh", "/install.sh.sha256"]) {
      const block = new RegExp(`^${path.replace(".", "\\.")}\\n  Cache-Control: no-store$`, "m");
      expect(headers).toMatch(block);
    }
  });

  it("does not advertise the installer over plain HTTP anywhere in the getting-started pages", () => {
    for (const rel of [
      "website/src/content/docs/getting-started.md",
      "website/src/content/docs/es/getting-started.md",
    ]) {
      const text = read(rel);
      expect(text).not.toContain("http://browxai.com/install.sh");
      expect(text).toContain("https://browxai.com/install.sh");
    }
  });

  it("never shows the pipe-to-shell form without the download-and-check form", () => {
    for (const rel of [
      "website/src/content/docs/getting-started.md",
      "website/src/content/docs/es/getting-started.md",
    ]) {
      const text = read(rel);
      expect(text).not.toMatch(/curl[^\n]*install\.sh[^\n]*\|\s*(ba)?sh/);
      expect(text).toContain("sha256sum -c install.sh.sha256");
    }
  });
});
