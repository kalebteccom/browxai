import { describe, expect, it } from "vitest";
import { decideNoArgMode, STDIO_FLAG, type NoArgFacts } from "./menu-guard.js";

const ARGVS: ReadonlyArray<readonly string[]> = [
  [],
  [STDIO_FLAG],
  ["--engine", "firefox"],
  ["--engine=webkit"],
  [STDIO_FLAG, "--engine", "firefox"],
  [""],
];
const ENVS: ReadonlyArray<Readonly<Record<string, string | undefined>>> = [
  {},
  { CI: "true" },
  { CI: "1" },
  { CI: "" },
  { CI: "false" },
  { CI: undefined },
];

describe("decideNoArgMode", () => {
  it("matches the RFC table row by row", () => {
    const row = (stdinIsTTY: boolean, stdoutIsTTY: boolean, argv: string[], ci: boolean) =>
      decideNoArgMode({ argv, stdinIsTTY, stdoutIsTTY, env: ci ? { CI: "true" } : {} });
    expect(row(true, true, [], false)).toBe("menu");
    expect(row(true, true, [], true)).toBe("server");
    expect(row(true, false, [], false)).toBe("server");
    expect(row(false, true, [], false)).toBe("server");
    expect(row(false, false, [], false)).toBe("server");
    expect(row(true, true, [STDIO_FLAG], false)).toBe("server");
    expect(row(true, true, ["--engine", "x"], false)).toBe("server");
  });

  it("shows the menu for exactly one combination of every input", () => {
    const menus: NoArgFacts[] = [];
    let total = 0;
    for (const stdinIsTTY of [true, false])
      for (const stdoutIsTTY of [true, false])
        for (const argv of ARGVS)
          for (const env of ENVS) {
            total++;
            const facts = { argv, stdinIsTTY, stdoutIsTTY, env };
            if (decideNoArgMode(facts) === "menu") menus.push(facts);
          }
    expect(total).toBe(2 * 2 * ARGVS.length * ENVS.length);
    // Both TTYs, no arguments, and CI absent: the two env fixtures with no CI value.
    expect(menus).toHaveLength(2);
    for (const facts of menus) {
      expect(facts.stdinIsTTY && facts.stdoutIsTTY).toBe(true);
      expect(facts.argv).toEqual([]);
      expect(facts.env.CI).toBeUndefined();
    }
  });

  it("starts the server whenever stdout is a pipe, the MCP client case", () => {
    for (const stdinIsTTY of [true, false])
      for (const argv of ARGVS)
        for (const env of ENVS)
          expect(decideNoArgMode({ argv, stdinIsTTY, stdoutIsTTY: false, env })).toBe("server");
  });

  it("treats CI set to any value, the empty string included, as set", () => {
    for (const CI of ["", "0", "false", "true"])
      expect(decideNoArgMode({ argv: [], stdinIsTTY: true, stdoutIsTTY: true, env: { CI } })).toBe(
        "server",
      );
  });
});
