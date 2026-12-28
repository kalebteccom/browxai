import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { writeArtifact } from "../replay/artifact.js";
import { REPLAY_SCHEMA_VERSION } from "../replay/schema.js";
import { runReplayCli } from "./replay-inspect.js";

/** ESC, BEL and the C1 control sequence introducer. */
const HOSTILE = "s\u001b]0;title\u0007\u009b2J";
const CONTROLS = /[^\P{Cc}\n]/u;

describe("replay commands print archive strings without control characters", () => {
  let ws: string;
  beforeAll(async () => {
    ws = mkdtempSync(join(tmpdir(), "browx-print-"));
    for (const name of ["a.browx", "b.browx"]) {
      await writeArtifact({
        workspaceRoot: ws,
        path: name,
        manifest: {
          schemaVersion: REPLAY_SCHEMA_VERSION,
          sessionId: HOSTILE,
          clockOrigin: 0,
          tier: "replay",
          browxaiVersion: "0.0.0",
          engine: "chromium",
          counts: {},
        },
        events: JSON.stringify({ t: 1, type: HOSTILE, v: 1, payload: {} }) + "\n",
      });
    }
  });
  afterAll(() => {
    rmSync(ws, { recursive: true, force: true });
  });

  it.each([
    ["inspect", ["a.browx"]],
    ["inspect as JSON", ["a.browx", "--json"]],
    ["diff", ["diff", "a.browx", "b.browx"]],
    ["flake", ["flake", "a.browx", "b.browx"]],
  ])("%s", async (_name, argv) => {
    const out: string[] = [];
    const code = await runReplayCli(argv, {
      cwd: ws,
      stdout: (c) => out.push(c),
      stderr: (c) => out.push(c),
    });
    expect(code).toBe(0);
    expect(out.join("")).not.toMatch(CONTROLS);
    expect(out.join("")).toContain("title");
  });

  it.each([
    ["a flake archive that cannot be read", ["flake", "a.browx", `gone-${HOSTILE}`], 1],
    ["a flake archive named twice", ["flake", `gone-${HOSTILE}`, `gone-${HOSTILE}`], 2],
  ])("%s", async (_name, argv, exit) => {
    const out: string[] = [];
    const code = await runReplayCli(argv, {
      cwd: ws,
      stdout: (c) => out.push(c),
      stderr: (c) => out.push(c),
    });
    expect(code).toBe(exit);
    expect(out.join("")).not.toMatch(CONTROLS);
    expect(out.join("")).toContain("title");
  });
});
