// Only .woodpecker/advisory-check.yml runs on a cron. A workflow with no event filter
// would run on every event, so each of the others has to name push or manual.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./_linux-artifact-fixture.js";

const DIR = join(REPO, ".woodpecker");
const CRON_FILE = "advisory-check.yml";

/** The entries of the top-level `when:` list, one string of trimmed lines each. */
function whenEntries(source: string): string[] {
  const lines = source.split(/\r?\n/);
  const start = lines.indexOf("when:");
  if (start === -1) return [];
  const entries: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^\S/.test(line)) break;
    if (line.trim() === "" || line.trim().startsWith("#")) continue;
    if (line.startsWith("  - ")) entries.push(line.slice(4).trim());
    else entries[entries.length - 1] += `\n${line.trim()}`;
  }
  return entries;
}

const read = (file: string): string => readFileSync(join(DIR, file), "utf8");

describe(".woodpecker cron events", () => {
  it("runs the advisory check for its named cron and nothing else", () => {
    expect(whenEntries(read(CRON_FILE))).toEqual(["event: cron\ncron: advisory-check"]);
  });

  it("keeps every other workflow off cron events", () => {
    const others = readdirSync(DIR).filter((f) => /\.ya?ml$/.test(f) && f !== CRON_FILE);
    expect(others.length).toBeGreaterThan(5);
    for (const file of others) {
      const entries = whenEntries(read(file));
      expect(entries.length, `${file} needs a top-level when`).toBeGreaterThan(0);
      for (const entry of entries) expect(entry, file).toMatch(/^event: (push|manual)(\n|$)/);
    }
  });

  it("audits both dependency trees and fails on their findings", () => {
    const source = read(CRON_FILE);
    expect(source).toContain("pnpm audit --prod --audit-level=high");
    expect(source).toContain("cd helpers/desktop && cargo audit'");
    expect(source).not.toMatch(/failure:\s*ignore|\|\|\s*true|from_secret/);
  });
});
