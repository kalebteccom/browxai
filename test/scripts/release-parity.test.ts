// The release build runs the unit suite on GitHub's ubuntu-24.04 as a non-root user with
// shellcheck and gh installed. These guards keep the Woodpecker unit steps on the same terms,
// and keep the macOS self-check, which no CI host can compile, complete for its local run.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./_linux-artifact-fixture.js";

const read = (path: string): string => readFileSync(join(REPO, path), "utf8");

describe("unit suite parity with the release build", () => {
  const commands = read(".woodpecker/tests.yml")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line));

  it("runs every shard through ci-unit-suite.sh, after installing the tools", () => {
    const runs = commands.flatMap((line, i) => (/pnpm (?:run )?test\b/.test(line) ? [i] : []));
    expect(runs.length).toBe(2);
    for (const i of runs) {
      expect(commands[i]).toContain("bash scripts/ci-unit-suite.sh run pnpm run test --shard=");
      expect(commands[i - 1]).toContain("bash scripts/ci-unit-suite.sh tools");
    }
  });

  it("runs the suite for macOS app sources, which tests read as text", () => {
    expect(commands.join("\n")).toContain("ci-affected.mjs needs code macos-sources");
  });
});

describe("macOS self-check wiring", () => {
  const DIR = "macos/launcher";
  const runner = read(`${DIR}/status-model-check.swift`);
  const header = runner.slice(0, runner.indexOf("\nimport "));
  const listed = new Set(header.match(/macos\/\S+?\.swift/g) ?? []);
  const checkFiles = readdirSync(join(REPO, DIR)).filter((name) => name.endsWith("-check.swift"));

  it("names every check file in the swiftc command, and no file that is gone", () => {
    expect(checkFiles.length).toBeGreaterThan(30);
    const command = header.slice(header.indexOf("swiftc -O"));
    expect(checkFiles.filter((name) => !command.includes(`${DIR}/${name}`))).toEqual([]);
    expect([...listed].filter((path) => !existsSync(join(REPO, path)))).toEqual([]);
  });

  it("calls every check function", () => {
    const sources = checkFiles.map((name) => read(`${DIR}/${name}`)).join("\n");
    const declared = [...sources.matchAll(/^ {4}(?:\w+ )*static func (check\w+)\(\)/gm)].map(
      (m) => m[1]!,
    );
    const called = new Set([...sources.matchAll(/^\s+(check\w+)\(\)\s*$/gm)].map((m) => m[1]!));
    expect(declared.length).toBeGreaterThan(100);
    expect(declared.filter((name) => !called.has(name))).toEqual([]);
  });
});
