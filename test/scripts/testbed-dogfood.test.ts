// The dogfood runner drives a real agent, outside this suite. These cases cover it
// with a scripted agent process and a scripted browxai socket.

import { EventEmitter, once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveDogfoodConfig } from "../../packages/capability-testbed/dogfood/src/config.js";
import { CATALOG } from "../../packages/capability-testbed/dogfood/src/missions/catalog.js";
import { missionToolBudget } from "../../packages/capability-testbed/dogfood/src/missions/schema.js";
import { runLiveMission } from "../../packages/capability-testbed/dogfood/src/runner.js";
import { onInterrupt } from "../../packages/capability-testbed/dogfood/src/runtime/interrupt.js";
import {
  startManagedProcess,
  stopLiveProcesses,
} from "../../packages/capability-testbed/dogfood/src/runtime/processes.js";
import { TraceBuilder } from "../../packages/capability-testbed/dogfood/src/trace/codex-normalizer.js";
import { noAdapterError } from "../../src/page/canvas-transform.js";
import { unconfiguredFailure } from "../../src/page/solve-captcha.js";

function outcomeOf(body: object): string | undefined {
  const builder = new TraceBuilder({ sessionId: "s", missionId: "m", runIndex: 0, prompt: "p" });
  builder.addEvent({
    kind: "tool_call",
    phase: "completed",
    itemId: "1",
    itemType: "mcpToolCall",
    label: "mcp browxai:tool",
    server: "browxai",
    tool: "tool",
    result: { content: [{ type: "text", text: JSON.stringify(body) }] },
    rawItem: {},
    atMs: 1,
  });
  return builder.finalize().record.toolEvents[0]?.coverageOutcome;
}

it("every mission can call each of its tools within its budget", () => {
  for (const mission of CATALOG) {
    expect(missionToolBudget(mission), mission.id).toBeGreaterThan(mission.expectedTools.length);
  }
  expect(missionToolBudget({ expectedTools: ["click"] })).toBe(40);
  expect(missionToolBudget({ expectedTools: ["click"] }, 7)).toBe(7);
  expect(resolveDogfoodConfig(["--mock"], {}).maxToolCalls).toBeUndefined();
});

it.each<[string, object, string]>([
  ["no captcha provider", unconfiguredFailure(), "unavailable"],
  ["no canvas adapter", noAdapterError("x", "bounds"), "unavailable"],
  [
    "no TOTP seed",
    { ok: false, provider: "oathtool", error: "oathtool: no seed registered", hint: "Add one." },
    "unavailable",
  ],
  ["a refusal", { ok: false, error: "extension management is refused here" }, "structured_refusal"],
  ["a refused connection", { ok: false, error: "connection refused" }, "error"],
  ["a bad argument", { ok: false, error: "invalid selector" }, "schema_error"],
])("the trace classifies %s", (_label, body, expected) => {
  expect(outcomeOf(body)).toBe(expected);
});

it("an interrupt stops the run once and exits with the signal's code", async () => {
  const exits: number[] = [];
  let stops = 0;
  const target = Object.assign(new EventEmitter(), {
    exit: (code: number) => {
      exits.push(code);
      target.emit("exited");
    },
  });
  const exited = once(target, "exited");
  const forget = onInterrupt(async () => {
    stops += 1;
  }, target);
  target.emit("SIGINT");
  target.emit("SIGTERM");
  await exited;
  expect({ stops, exits }).toEqual({ stops: 1, exits: [130] });
  forget();
  expect(target.listenerCount("SIGINT") + target.listenerCount("SIGTERM")).toBe(0);
});

it.skipIf(process.platform === "win32")(
  "stopLiveProcesses ends a child that is not ready yet",
  async () => {
    const proc = startManagedProcess({
      name: "idle",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      cwd: tmpdir(),
    });
    await stopLiveProcesses();
    expect(proc.child.exitCode ?? proc.child.signalCode).not.toBeNull();
  },
);

// Answers the app-server protocol and logs `turn` to the browxai socket's call list.
const AGENT = `#!/usr/bin/env node
const { createInterface } = require("node:readline");
const { connect } = require("node:net");
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (method === "initialize") send({ id, result: {} });
  if (method === "thread/start") send({ id, result: { thread: { id: "thread-1" } } });
  if (method !== "turn/start") return;
  const mark = connect(process.env.TEST_BROWXAI_SOCKET, () => {
    mark.end(JSON.stringify({ method: "agent-turn" }) + "\\n", () => {
      send({ method: "turn/started", params: { turn: { id: "t1" } } });
      send({ method: "turn/completed", params: { turn: { id: "t1" } } });
    });
  });
});
`;

describe.skipIf(process.platform === "win32")("a live mission", () => {
  let dir: string;
  let server: Server;
  const calls: string[] = [];
  /** The tool that answers `ok:false`. */
  let failing: string | undefined;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "bx-dog-"));
    calls.length = 0;
    failing = undefined;
    server = createServer((socket) => {
      let buffer = "";
      socket.on("error", () => undefined);
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
          const frame = JSON.parse(buffer.slice(0, nl)) as {
            id?: number;
            method: string;
            params?: { name?: string; arguments?: { url?: string; all?: boolean } };
          };
          buffer = buffer.slice(nl + 1);
          if (frame.method === "agent-turn") calls.push("agent-turn");
          if (frame.method === "tools/call") {
            const { url, all } = frame.params?.arguments ?? {};
            calls.push([frame.params?.name, url, all && "all"].filter(Boolean).join(" "));
          }
          if (frame.id === undefined) continue;
          const failed = failing !== undefined && frame.params?.name === failing;
          const body = failed ? { ok: false, error: "page unreachable" } : { ok: true };
          const result = { content: [{ type: "text", text: JSON.stringify(body) }] };
          socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: frame.id, result })}\n`);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(join(dir, "b.sock"), resolve));
    process.env.TEST_BROWXAI_SOCKET = join(dir, "b.sock");
  });

  afterEach(async () => {
    delete process.env.TEST_BROWXAI_SOCKET;
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  function runMission(): ReturnType<typeof runLiveMission> {
    const agent = join(dir, "agent.cjs");
    writeFileSync(agent, AGENT);
    chmodSync(agent, 0o755);
    const config = resolveDogfoodConfig(
      [
        "--skip-oracle",
        `--run-root=${dir}`,
        `--browxai-socket=${join(dir, "b.sock")}`,
        `--codex-bin=${agent}`,
      ],
      {},
    );
    const mission = CATALOG.find((entry) => entry.id === "frames-tree");
    if (!mission) throw new Error("no frames-tree mission");
    return runLiveMission({
      config,
      mission,
      runIndex: 0,
      baseUrl: "http://localhost:1",
    });
  }

  it("starts on its page and leaves no session open", async () => {
    const { trace } = await runMission();
    expect(trace.termination?.kind).toBe("completed");
    expect(calls).toEqual([
      "open_session",
      "navigate http://localhost:1/frames",
      "agent-turn",
      "close_sessions all",
    ]);
  });

  it("ends with the error when its page does not open", async () => {
    failing = "navigate";
    const { trace } = await runMission();
    expect(trace.termination).toMatchObject({
      kind: "errored",
      reason: "navigate failed: page unreachable",
    });
    expect(calls).not.toContain("agent-turn");
    expect(calls.at(-1)).toBe("close_sessions all");
  });
});
