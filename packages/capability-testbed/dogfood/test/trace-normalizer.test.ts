import test from "node:test";
import assert from "node:assert/strict";
import { mapCodexNotification } from "../src/runtime/codex-events.js";
import { protocolDriftGoldenFrames } from "../src/mock/fixtures.js";
import { TraceBuilder } from "../src/trace/codex-normalizer.js";

test("golden app-server frames normalize mcp, reasoning, plan, usage, and errors", () => {
  const events = protocolDriftGoldenFrames().flatMap((frame, index) =>
    mapCodexNotification(frame, 1_000 + index),
  );
  assert.ok(
    events.some((event) => event.kind === "tool_call" && event.label === "mcp browxai:snapshot"),
  );
  assert.ok(events.some((event) => event.kind === "reasoning"));
  assert.ok(events.some((event) => event.kind === "plan_update"));
  assert.ok(events.some((event) => event.kind === "context_usage"));
  assert.ok(
    events.some((event) => event.kind === "rpc_error" && event.message === "thread/start failed"),
  );
});

test("TraceBuilder avoids false-positive errors on successful text containing keywords", () => {
  const builder = new TraceBuilder({
    sessionId: "s-1",
    missionId: "m-1",
    runIndex: 0,
    prompt: "p",
    startedAtMs: 1_000,
  });
  builder.addEvent({
    kind: "tool_call",
    phase: "started",
    itemId: "ok-1",
    itemType: "mcpToolCall",
    label: "mcp browxai:snapshot",
    server: "browxai",
    tool: "snapshot",
    args: {},
    rawItem: {},
    atMs: 1_010,
  });
  builder.addEvent({
    kind: "tool_call",
    phase: "completed",
    itemId: "ok-1",
    itemType: "mcpToolCall",
    label: "mcp browxai:snapshot",
    server: "browxai",
    tool: "snapshot",
    args: {},
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            ok: true,
            note: "schema docs mention incognito mode and denied states",
          }),
        },
      ],
    },
    rawItem: {},
    atMs: 1_020,
  });
  const { record } = builder.finalize(1_030);
  assert.equal(record.toolEvents[0]?.coverageOutcome, "success");
});

test("TraceBuilder detects ok:false inside content[0].text and preserves outer isError", () => {
  const builder = new TraceBuilder({
    sessionId: "s-2",
    missionId: "m-2",
    runIndex: 0,
    prompt: "p",
    startedAtMs: 1_000,
  });
  builder.addEvent({
    kind: "tool_call",
    phase: "completed",
    itemId: "err-1",
    itemType: "mcpToolCall",
    label: "mcp browxai:click",
    server: "browxai",
    tool: "click",
    args: { selector: "#missing" },
    result: {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: false, error: "invalid schema argument" }),
        },
      ],
    },
    rawItem: {},
    atMs: 1_020,
  });
  builder.addEvent({
    kind: "tool_call",
    phase: "completed",
    itemId: "err-2",
    itemType: "mcpToolCall",
    label: "mcp browxai-attached:snapshot",
    server: "browxai-attached",
    tool: "snapshot",
    args: {},
    result: {
      content: [{ type: "text", text: JSON.stringify({ ok: true }) }],
    },
    rawItem: {},
    atMs: 1_025,
  });
  const { record } = builder.finalize(1_030);
  assert.equal(record.toolEvents[0]?.coverageOutcome, "schema_error");
  assert.equal(record.toolEvents[1]?.wrongToolAttempt, false);
  assert.equal(record.turns[1]?.toolCalls.length, 2);
});

test("TraceBuilder parses DOGFOOD_MISSION_DONE with trailing text and keeps finalize idempotent", () => {
  const builder = new TraceBuilder({
    sessionId: "s-3",
    missionId: "m-3",
    runIndex: 0,
    prompt: "p",
    startedAtMs: 1_000,
  });
  builder.addEvent({
    kind: "assistant_message",
    text: 'All done. DOGFOOD_MISSION_DONE {"missionId":"m-3","status":"done","reflection":"ok {clean}"} trailing text',
    atMs: 1_010,
  });
  const first = builder.finalize(1_020);
  const second = builder.finalize(1_099);
  assert.equal(first.record.missionMarker?.status, "done");
  assert.equal(first.record.missionMarker?.reflection, "ok {clean}");
  assert.equal(first.entries.length, second.entries.length);
  assert.equal(
    second.entries.filter((entry) => entry.kind === "trace_record").length,
    1,
  );
});

test("TraceBuilder classifies plain-text isError schema failures and rawItem errors", () => {
  const builder = new TraceBuilder({
    sessionId: "s-4",
    missionId: "m-4",
    runIndex: 0,
    prompt: "p",
    startedAtMs: 1_000,
  });
  builder.addEvent({
    kind: "tool_call",
    phase: "completed",
    itemId: "plain-schema",
    itemType: "mcpToolCall",
    label: "mcp browxai:click",
    server: "browxai",
    tool: "click",
    args: { selector: 123 },
    result: {
      isError: true,
      content: [{ type: "text", text: "Invalid arguments: expected string" }],
    },
    rawItem: {},
    atMs: 1_020,
  });
  builder.addEvent({
    kind: "tool_call",
    phase: "completed",
    itemId: "item-err",
    itemType: "mcpToolCall",
    label: "mcp browxai:snapshot",
    server: "browxai",
    tool: "snapshot",
    args: {},
    result: { message: "user rejected MCP tool call" },
    rawItem: { error: { message: "user rejected MCP tool call" } },
    atMs: 1_030,
  });
  builder.addEvent({
    kind: "tool_call",
    phase: "completed",
    itemId: "array-content",
    itemType: "mcpToolCall",
    label: "mcp browxai:list_tabs",
    server: "browxai",
    tool: "list_tabs",
    args: {},
    result: {
      isError: true,
      content: [{ type: "text", text: '["not","an","object"]' }],
    },
    rawItem: {},
    atMs: 1_040,
  });
  builder.addEvent({
    kind: "tool_call",
    phase: "completed",
    itemId: "null-err-ok",
    itemType: "mcpToolCall",
    label: "mcp browxai:snapshot",
    server: "browxai",
    tool: "snapshot",
    args: {},
    result: { ok: true, error: null },
    rawItem: { error: null },
    atMs: 1_050,
  });
  const { record } = builder.finalize(1_060);
  assert.equal(record.toolEvents[0]?.coverageOutcome, "schema_error");
  assert.equal(record.toolEvents[1]?.coverageOutcome, "error");
  assert.equal(record.toolEvents[2]?.coverageOutcome, "error");
  assert.equal(record.toolEvents[3]?.coverageOutcome, "success");
});
