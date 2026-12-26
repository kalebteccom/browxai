// pnpm 10 refuses `pnpm deploy` in a workspace that does not set inject-workspace-packages,
// unless --legacy is passed. The unit tests of the packaging scripts pass a ready-made
// deploy directory and never reach that command, so this file checks its text.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./_linux-artifact-fixture.js";

const SCRIPTS = [
  "scripts/linux/build-tarball.sh",
  "scripts/macos/build-app.sh",
  "scripts/windows/build-msix-unsigned.ps1",
];

describe("pnpm deploy in the packaging scripts", () => {
  it.each(SCRIPTS)("%s passes --legacy and --prod", (script) => {
    const calls = readFileSync(join(REPO, script), "utf8")
      .split("\n")
      .filter((line) => !/^\s*#/.test(line) && /\bpnpm --filter \S+ deploy\b/.test(line));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatch(/ deploy --legacy --prod /);
  });

  // pnpm 10 writes this file into node_modules, and it holds a timestamp.
  it.each(SCRIPTS)("%s strips the pnpm workspace state file", (script) => {
    const code = readFileSync(join(REPO, script), "utf8")
      .split("\n")
      .filter((line) => !/^\s*#/.test(line));
    expect(code.join("\n")).toContain(".pnpm-workspace-state*.json");
  });
});
