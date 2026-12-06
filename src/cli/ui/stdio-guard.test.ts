// The stdio guarantee: once the process is an MCP server on stdio, the output
// layer writes nothing at all, banner and step lines included, in every renderer.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { UiEvent } from "./events.js";
import { createOutput, type OutputStream } from "./output.js";
import { lockStdoutForMcp, resetStdoutLockForTests, stdoutLockedForMcp } from "./stdio-guard.js";

const EVENTS: UiEvent[] = [
  { kind: "step", index: 1, total: 3, title: "Browser" },
  { kind: "ok", text: "ready" },
  { kind: "warn", text: "slow", next: "wait" },
  { kind: "fail", text: "broken" },
  { kind: "note", text: "note" },
  { kind: "detail", text: "detail" },
];

function recorder(isTTY: boolean): OutputStream & { chunks: string[] } {
  const chunks: string[] = [];
  return { isTTY, columns: 120, chunks, write: (c: string) => chunks.push(c) };
}

/** Every renderer the layer can pick, with --verbose so detail lines count too. */
const SETUPS = [
  { name: "tty", tty: true, json: false, env: { LANG: "en_US.UTF-8" } },
  { name: "tty forced on a pipe", tty: false, json: false, env: { FORCE_COLOR: "1" } },
  { name: "plain", tty: false, json: false, env: {} },
  { name: "json", tty: true, json: true, env: {} },
] as const;

afterEach(() => resetStdoutLockForTests());

describe("stdio guard", () => {
  it("is open in a fresh process", () => {
    expect(stdoutLockedForMcp()).toBe(false);
  });

  it.each(SETUPS)("$name: writes nothing once locked, banner included", (setup) => {
    lockStdoutForMcp();
    const out = recorder(setup.tty);
    const ui = createOutput({ stdout: out, env: setup.env, json: setup.json, verbose: true });
    ui.banner("1.0.0");
    for (const event of EVENTS) ui.emit(event);
    expect(out.chunks).toEqual([]);
  });

  it.each(SETUPS)("$name: an output built before the lock goes silent after it", (setup) => {
    const out = recorder(setup.tty);
    const ui = createOutput({ stdout: out, env: setup.env, json: setup.json, verbose: true });
    ui.emit(EVENTS[0]!);
    const before = out.chunks.length;
    expect(before).toBeGreaterThan(0);
    lockStdoutForMcp();
    ui.banner("1.0.0");
    for (const event of EVENTS) ui.emit(event);
    expect(out.chunks).toHaveLength(before);
  });

  it("stays locked when locked twice", () => {
    lockStdoutForMcp();
    lockStdoutForMcp();
    expect(stdoutLockedForMcp()).toBe(true);
  });
});

describe("stdio guard: the bin's server path", () => {
  const cli = readFileSync(fileURLToPath(new URL("../../cli.ts", import.meta.url)), "utf8");
  const main = cli.slice(cli.indexOf("async function main("));

  it("locks stdout in the server path, after subcommand dispatch", () => {
    const lockAt = main.indexOf("lockStdoutForMcp();");
    expect(lockAt).toBeGreaterThan(0);
    expect(lockAt).toBeGreaterThan(main.indexOf("commandFor(subcommand)"));
    expect(lockAt).toBeGreaterThan(main.indexOf("case undefined:"));
  });

  it("locks before the server is built and before its first log line", () => {
    const lockAt = main.indexOf("lockStdoutForMcp();");
    expect(lockAt).toBeLessThan(main.indexOf("createServer("));
    expect(lockAt).toBeLessThan(main.indexOf('log.info("starting"'));
    expect(lockAt).toBeLessThan(main.indexOf("resolveWorkspace("));
  });
});
