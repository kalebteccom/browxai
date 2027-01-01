import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  DEFAULT_BROWXAI_SERVER_NAMES,
  InlineCodexAppServerOwn,
  codexMcpConfigArgs,
  type CodexChild,
} from "../src/runtime/codex-app-server-own.js";
import { readDiagnosticsRecords } from "../src/trace/diagnostics-reader.js";
import { mergeDiagnosticsIntoTrace } from "../src/trace/merge.js";
import { readTraceRecordFromJsonl, type TraceRecord } from "../src/trace/trace-record.js";

function createFakeChild(): {
  readonly child: CodexChild;
  readonly sent: Array<Record<string, unknown>>;
  emitLine(frame: Record<string, unknown>): void;
  emitClose(): void;
} {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const sent: Array<Record<string, unknown>> = [];
  let stdinBuf = "";
  stdin.on("data", (chunk: Buffer) => {
    stdinBuf += chunk.toString("utf8");
    for (;;) {
      const nl = stdinBuf.indexOf("\n");
      if (nl < 0) return;
      const line = stdinBuf.slice(0, nl).trim();
      stdinBuf = stdinBuf.slice(nl + 1);
      if (!line) continue;
      sent.push(JSON.parse(line) as Record<string, unknown>);
    }
  });
  const child: CodexChild = {
    stdin,
    stdout,
    pid: 12345,
    kill: () => {
      emitter.emit("close");
      return true;
    },
    on: (event, cb) => {
      emitter.on(event, cb as (...args: unknown[]) => void);
    },
  };
  return {
    child,
    sent,
    emitLine: (frame) => {
      stdout.write(`${JSON.stringify(frame)}\n`);
    },
    emitClose: () => {
      emitter.emit("close");
    },
  };
}

test("codexMcpConfigArgs emits config for default and custom serverNames", () => {
  const defaults = codexMcpConfigArgs({
    command: "/usr/bin/node",
    args: ["/path/proxy.js", "--socket", "/tmp/b.sock"],
  });
  for (const name of DEFAULT_BROWXAI_SERVER_NAMES) {
    assert.ok(defaults.includes(`mcp_servers.${name}.command="/usr/bin/node"`));
  }
  const custom = codexMcpConfigArgs({
    command: "/usr/bin/node",
    args: ["/path/proxy.js"],
    serverNames: ["custom-bx"],
  });
  assert.ok(custom.includes('mcp_servers.custom-bx.command="/usr/bin/node"'));
  assert.ok(!custom.includes('mcp_servers.browxai.command="/usr/bin/node"'));
});

test("approval and elicitation posture matches read-only vs danger-full-access", async () => {
  const roFake = createFakeChild();
  const ro = new InlineCodexAppServerOwn(
    {
      cwd: ".",
      codexBin: "codex",
      model: "gpt-5.5",
      effort: "xhigh",
      sandbox: "read-only",
      approvalPolicy: "never",
    },
    () => roFake.child,
  );
  roFake.emitLine({ id: 1, result: {} });
  roFake.emitLine({ id: 90, method: "item/commandExecution/requestApproval", params: {} });
  roFake.emitLine({ id: 91, method: "mcpServer/elicitation/request", params: {} });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(
    roFake.sent.find((f) => f.id === 90),
    { id: 90, result: { decision: "accept" } },
  );
  assert.deepEqual(
    roFake.sent.find((f) => f.id === 91),
    { id: 91, result: { action: "decline" } },
  );
  await ro.stop();
  await ro.stop();

  const fullFake = createFakeChild();
  const full = new InlineCodexAppServerOwn(
    {
      cwd: ".",
      codexBin: "codex",
      model: "gpt-5.5",
      effort: "xhigh",
      sandbox: "danger-full-access",
      approvalPolicy: "never",
    },
    () => fullFake.child,
  );
  fullFake.emitLine({ id: 1, result: {} });
  fullFake.emitLine({ id: 92, method: "item/commandExecution/requestApproval", params: {} });
  fullFake.emitLine({ id: 93, method: "item/fileChange/requestApproval", params: {} });
  fullFake.emitLine({ id: 94, method: "applyPatchApproval", params: {} });
  fullFake.emitLine({ id: 95, method: "elicitation/request", params: {} });
  await new Promise((resolve) => setTimeout(resolve, 10));
  for (const id of [92, 93, 94]) {
    assert.deepEqual(
      fullFake.sent.find((f) => f.id === id),
      { id, result: { decision: "decline" } },
    );
  }
  assert.deepEqual(
    fullFake.sent.find((f) => f.id === 95),
    { id: 95, result: { action: "decline" } },
  );
  await full.stop();
});

test("waitForReady resolves early when child closes before thread id", async () => {
  const fake = createFakeChild();
  const server = new InlineCodexAppServerOwn(
    {
      cwd: ".",
      codexBin: "codex",
      model: "gpt-5.5",
      effort: "xhigh",
      sandbox: "read-only",
      approvalPolicy: "never",
    },
    () => fake.child,
  );
  setTimeout(() => fake.emitClose(), 10);
  const started = Date.now();
  const nativeId = await server.waitForReady(5_000);
  assert.equal(nativeId, null);
  assert.ok(Date.now() - started < 1_000);
  assert.equal(server.pid(), null);
  await server.stop();
});

test("readDiagnosticsRecords rejects path traversal sessionIds", async () => {
  const root = await mkdtemp(join(tmpdir(), "browxai-dogfood-diag-"));
  try {
    assert.deepEqual(await readDiagnosticsRecords(root, "../etc"), []);
    assert.deepEqual(await readDiagnosticsRecords(root, "../../secret"), []);
    assert.deepEqual(await readDiagnosticsRecords(root, "/etc/passwd"), []);
    assert.deepEqual(await readDiagnosticsRecords(root, ".."), []);
    assert.deepEqual(await readDiagnosticsRecords(root, "."), []);
    assert.deepEqual(await readDiagnosticsRecords(root, ""), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mergeDiagnosticsIntoTrace preserves array results and supports 2s timestamp fallback", () => {
  const trace: TraceRecord = {
    sessionId: "s-merge",
    missionId: "m-merge",
    runIndex: 0,
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: "2026-01-01T00:00:05.000Z",
    turns: [],
    toolEvents: [
      {
        id: "1",
        label: "mcp browxai-attached:snapshot",
        server: "browxai-attached",
        tool: "snapshot",
        args: {},
        result: { ok: true },
        durationMs: 10,
        retried: false,
        abandoned: false,
        schemaValidationFailure: false,
        wrongToolAttempt: false,
        changedArgumentRetry: false,
        coverageOutcome: "success",
        startedAtMs: Date.parse("2026-01-01T00:00:01.000Z"),
      },
      {
        id: "2",
        label: "mcp browxai-attached:snapshot",
        server: "browxai-attached",
        tool: "snapshot",
        args: {},
        result: ["a", "b"],
        durationMs: 10,
        retried: false,
        abandoned: false,
        schemaValidationFailure: false,
        wrongToolAttempt: false,
        changedArgumentRetry: false,
        coverageOutcome: "success",
        startedAtMs: Date.parse("2026-01-01T00:00:04.500Z"),
      },
    ],
    reasoningItems: [],
    planSnapshots: [],
    tokenUsage: { input: 0, output: 0, total: 0 },
  };
  const merged = mergeDiagnosticsIntoTrace(
    trace,
    [
      {
        kind: "call",
        ts: "2026-01-01T00:00:04.700Z",
        tool: "snapshot",
        sessionId: "s-merge",
        resultMeta: { ok: false, failureKind: "bad-arg" },
        durationMs: 25,
      },
    ],
    ["browxai", "browxai-attached"],
  );
  assert.deepEqual(merged.toolEvents[0]?.result, { ok: true });
  assert.equal(merged.toolEvents[0]?.coverageOutcome, "success");
  assert.equal(merged.toolEvents[0]?.durationMs, 10);
  const secondResult = merged.toolEvents[1]?.result as Record<string, unknown>;
  assert.deepEqual(secondResult.value, ["a", "b"]);
  assert.equal(merged.toolEvents[1]?.coverageOutcome, "schema_error");
  assert.equal(merged.toolEvents[1]?.durationMs, 25);
});

test("readTraceRecordFromJsonl tolerates corrupt trailing lines", () => {
  const validLine = JSON.stringify({
    kind: "trace_record",
    record: {
      sessionId: "s",
      missionId: "m",
      runIndex: 0,
      startedAt: "2026-01-01T00:00:00.000Z",
      completedAt: "2026-01-01T00:00:01.000Z",
      turns: [],
      toolEvents: [],
      reasoningItems: [],
      planSnapshots: [],
      tokenUsage: { input: 0, output: 0, total: 0 },
    },
  });
  const parsed = readTraceRecordFromJsonl(`${validLine}\n{"partial":tru`);
  assert.equal(parsed?.sessionId, "s");
  assert.equal(readTraceRecordFromJsonl('{"broken'), null);
});
