import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { FlowStepExecutor } from "../flow/index.js";
import { runValidateCli } from "./flow-validate.js";
import { runFlowCli } from "./run.js";

/** ESC, BEL and the C1 control sequence introducer. */
const HOSTILE = "s\u001b]0;title\u0007\u009b2J";
const CONTROLS = /[^\P{Cc}\n]/u;

describe("run and validate print strings without control characters", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "browx-flow-print-"));
    // JSON is valid YAML and carries the controls as escapes.
    writeFileSync(
      join(dir, "flow.yaml"),
      JSON.stringify({
        name: "print-flow",
        description: HOSTILE,
        steps: [{ id: "back_1", action: "goBack" }],
      }).replace("\u009b", "\\u009b"),
    );
  });
  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const capture = () => {
    const chunks: string[] = [];
    const write = (chunk: string) => void chunks.push(chunk);
    return { chunks, deps: { cwd: dir, env: {}, stdout: write, stderr: write } };
  };

  it.each([
    ["a dry run", ["--dry-run"]],
    ["a dry run as JSON", ["--dry-run", "--json"]],
  ])("run prints %s", async (_name, flags) => {
    const { chunks, deps } = capture();
    expect(await runFlowCli(["flow.yaml", ...flags], deps)).toBe(0);
    expect(chunks.join("")).toContain("title");
    expect(chunks.join("")).not.toMatch(CONTROLS);
  });

  it.each([[[]], [["--json"]]])("run prints a daemon error %j", async (flags) => {
    const { chunks, deps } = capture();
    const executor = {
      goBack: vi.fn(async () => {
        throw new Error(HOSTILE);
      }),
    } as unknown as FlowStepExecutor;
    expect(await runFlowCli(["flow.yaml", ...flags], { ...deps, executor })).toBe(1);
    expect(chunks.join("")).toContain("title");
    expect(chunks.join("")).not.toMatch(CONTROLS);
  });

  it.each([[[]], [["--json"]]])("validate prints a report %j", async (flags) => {
    const { chunks, deps } = capture();
    expect(await runValidateCli(["flow.yaml", ...flags], deps)).toBe(0);
    expect(chunks.join("")).toContain("title");
    expect(chunks.join("")).not.toMatch(CONTROLS);
  });
});
