import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowElementBag, FlowStepExecutor } from "../flow/index.js";
import { coerceFlowParams, parseRunArgs } from "./run-params.js";
import { createDaemonFlowExecutor, RUN_USAGE, runFlowCli } from "./run.js";

const SAMPLE_FLOW_YAML = `
name: checkout-flow
description: Demo direct run flow
locators:
  query_box: '[data-testid="query"]'
  submit_btn: '[data-testid="submit"]'
  status_box: '[data-testid="status"]'
inputs:
  query: { type: string, required: true }
  limit: { type: number, default: 10 }
  confirm: { type: boolean, default: false }
outputs:
  extracted: { type: object, from: extract.read_1 }
  ok: { type: boolean, from: assert.check_1 }
steps:
  - id: open_1
    action: navigate
    value: "https://example.com/?q={{ query }}&limit={{ limit }}"
  - id: fill_1
    action: fill
    target: $query_box
    value: "{{ query }}"
  - id: click_1
    action: click
    target: $submit_btn
  - id: read_1
    read: extract
    target: $status_box
    schema: { type: object, properties: { state: { type: string } } }
  - id: check_1
    action: assert
    target: $status_box
    expect: { textIncludes: "{{ query }}" }
    onFail: abort
`;

const LOW_STABILITY_YAML = `
name: fragile-flow
locators:
  any_btn: "role=button"
steps:
  - id: click_1
    action: click
    target: $any_btn
`;

const SECRET_FLOW_YAML = `
name: secret-flow
locators:
  token_box: '[data-testid="token"]'
inputs:
  token: { type: secret, required: true }
steps:
  - id: open_1
    action: navigate
    value: "https://example.com"
  - id: fill_1
    action: fill
    target: $token_box
    value: "{{ token }}"
`;

describe("parseRunArgs", () => {
  it("parses repeatable --param, --params-json, flags, and env fallbacks", () => {
    const res = parseRunArgs(
      [
        "flow.yaml",
        "--param",
        "query=a=b&c=d",
        "--param=limit=25",
        "--params-json",
        '{"confirm":true}',
        "--session",
        "s1",
        "--socket=/tmp/browx.sock",
        "--timeout",
        "5000",
        "--strict-stability",
        "--dry-run",
        "--json",
      ],
      {},
    );
    expect(res).toEqual({
      ok: true,
      value: {
        flowPath: "flow.yaml",
        params: [
          { key: "query", rawValue: "a=b&c=d" },
          { key: "limit", rawValue: "25" },
        ],
        paramsJson: '{"confirm":true}',
        session: "s1",
        socket: "/tmp/browx.sock",
        timeoutMs: 5000,
        strictStability: true,
        dryRun: true,
        json: true,
        verbose: false,
      },
    });

    const fromEnv = parseRunArgs(["flow.yaml"], {
      BROWX_SESSION: "env-sess",
      BROWX_SOCKET: "/tmp/env.sock",
    });
    expect(fromEnv.ok).toBe(true);
    if (fromEnv.ok) {
      expect(fromEnv.value.session).toBe("env-sess");
      expect(fromEnv.value.socket).toBe("/tmp/env.sock");
    }
  });

  it("rejects missing path, malformed --param, extra positionals, and unknown flags", () => {
    expect(parseRunArgs([]).ok).toBe(false);
    expect(parseRunArgs(["flow.yaml", "--param", "noequals"]).ok).toBe(false);
    expect(parseRunArgs(["flow.yaml", "--param", "=val"]).ok).toBe(false);
    expect(parseRunArgs(["flow.yaml", "--param"]).ok).toBe(false);
    expect(parseRunArgs(["flow.yaml", "--timeout", "abc"]).ok).toBe(false);
    expect(parseRunArgs(["flow.yaml", "--bogus"]).ok).toBe(false);
    expect(parseRunArgs(["a.yaml", "b.yaml"]).ok).toBe(false);
  });
});

describe("coerceFlowParams", () => {
  const specs = {
    code: { type: "string" as const, required: true },
    count: { type: "number" as const },
    dry: { type: "boolean" as const },
  };

  it("coerces string, number, and boolean strictly from declared schema", () => {
    const res = coerceFlowParams(
      [
        { key: "code", rawValue: "00123" },
        { key: "count", rawValue: "-4.5" },
        { key: "dry", rawValue: "true" },
      ],
      undefined,
      specs,
    );
    expect(res).toEqual({
      ok: true,
      values: { code: "00123", count: -4.5, dry: true },
    });

    const falseRes = coerceFlowParams(
      [
        { key: "code", rawValue: "true" },
        { key: "dry", rawValue: "false" },
      ],
      undefined,
      specs,
    );
    expect(falseRes).toEqual({
      ok: true,
      values: { code: "true", dry: false },
    });
  });

  it("merges --params-json with --param overrides and enforces strict JSON types", () => {
    const res = coerceFlowParams(
      [{ key: "count", rawValue: "9" }],
      '{"code":"abc","count":3,"dry":false}',
      specs,
    );
    expect(res).toEqual({
      ok: true,
      values: { code: "abc", count: 9, dry: false },
    });

    expect(coerceFlowParams([], '{"count":"9"}', specs).ok).toBe(false);
    expect(coerceFlowParams([], "[]", specs).ok).toBe(false);
    expect(coerceFlowParams([], "{not-json", specs).ok).toBe(false);
  });

  it("rejects invalid booleans, NaN/Infinity numbers, unknown keys, and prototype-polluting keys", () => {
    expect(coerceFlowParams([{ key: "dry", rawValue: "1" }], undefined, specs).ok).toBe(false);
    expect(coerceFlowParams([{ key: "dry", rawValue: "yes" }], undefined, specs).ok).toBe(false);
    expect(coerceFlowParams([{ key: "dry", rawValue: "TRUE" }], undefined, specs).ok).toBe(false);
    expect(coerceFlowParams([{ key: "count", rawValue: "NaN" }], undefined, specs).ok).toBe(false);
    expect(coerceFlowParams([{ key: "count", rawValue: "Infinity" }], undefined, specs).ok).toBe(
      false,
    );
    expect(coerceFlowParams([{ key: "count", rawValue: "-Infinity" }], undefined, specs).ok).toBe(
      false,
    );
    expect(coerceFlowParams([{ key: "count", rawValue: "" }], undefined, specs).ok).toBe(false);
    expect(coerceFlowParams([{ key: "unknown", rawValue: "x" }], undefined, specs).ok).toBe(false);
    expect(coerceFlowParams([{ key: "__proto__", rawValue: "x" }], undefined, specs).ok).toBe(
      false,
    );
    expect(coerceFlowParams([{ key: "constructor", rawValue: "x" }], undefined, specs).ok).toBe(
      false,
    );
    expect(coerceFlowParams([{ key: "prototype", rawValue: "x" }], undefined, specs).ok).toBe(
      false,
    );
    expect(coerceFlowParams([], '{"__proto__":"x"}', specs).ok).toBe(false);
    expect(coerceFlowParams([], '{"constructor":"x"}', specs).ok).toBe(false);
    expect(coerceFlowParams([], '{"prototype":"x"}', specs).ok).toBe(false);
  });
});

describe("runFlowCli", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "browxai-run-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeExecutor(displayText = "Found widgets"): FlowStepExecutor {
    return {
      navigate: vi.fn(async () => ({ ok: true })),
      click: vi.fn(async () => ({ ok: true })),
      fill: vi.fn(async () => ({ ok: true })),
      press: vi.fn(async () => ({ ok: true })),
      hover: vi.fn(async () => ({ ok: true })),
      select: vi.fn(async () => ({ ok: true })),
      waitFor: vi.fn(async () => ({ ok: true })),
      chooseOption: vi.fn(async () => ({ ok: true })),
      goBack: vi.fn(async () => ({ ok: true })),
      goForward: vi.fn(async () => ({ ok: true })),
      extract: vi.fn(async () => ({ state: "done" })),
      find: vi.fn(async () => ({ candidates: [] })),
      snapshot: vi.fn(async () => "snapshot"),
      evalJs: vi.fn(async () => 1),
      readElementBag: vi.fn(async (): Promise<FlowElementBag> => ({
        element: { displayText, value: displayText },
      })),
    };
  }

  it("exits 2 with RUN_USAGE on invalid arguments", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runFlowCli([], {
      cwd: dir,
      stdout: (c) => out.push(c),
      stderr: (c) => err.push(c),
    });
    expect(code).toBe(2);
    expect(err.join("")).toContain(RUN_USAGE);
  });

  it("supports --dry-run without connecting to any socket or touching a browser", async () => {
    const flowFile = join(dir, "checkout.yaml");
    writeFileSync(flowFile, SAMPLE_FLOW_YAML, "utf8");
    const connectSpy = vi.fn();
    const out: string[] = [];
    const err: string[] = [];

    const code = await runFlowCli(
      [flowFile, "--param", "query=widgets", "--param", "limit=5", "--dry-run", "--json"],
      {
        cwd: dir,
        stdout: (c) => out.push(c),
        stderr: (c) => err.push(c),
        connect: connectSpy,
      },
    );
    expect(code).toBe(0);
    expect(connectSpy).not.toHaveBeenCalled();
    const plan = JSON.parse(out.join(""));
    expect(plan.ok).toBe(true);
    expect(plan.dryRun).toBe(true);
    expect(plan.flow).toBe("checkout-flow");
    expect(plan.resolvedInputs).toEqual({ query: "widgets", limit: 5, confirm: false });
    expect(plan.derivedCapabilities).toEqual(["navigation", "action", "read"]);
    expect(plan.steps).toHaveLength(5);
  });

  it("refuses --strict-stability on low-stability flows and enforces secrets capability", async () => {
    const fragileFile = join(dir, "fragile.yaml");
    writeFileSync(fragileFile, LOW_STABILITY_YAML, "utf8");
    const connectSpy = vi.fn();
    const out: string[] = [];
    const err: string[] = [];

    const code = await runFlowCli([fragileFile, "--strict-stability", "--json"], {
      cwd: dir,
      stdout: (c) => out.push(c),
      stderr: (c) => err.push(c),
      connect: connectSpy,
    });
    expect(code).toBe(1);
    expect(connectSpy).not.toHaveBeenCalled();
    const payload = JSON.parse(out.join(""));
    expect(payload.ok).toBe(false);
    expect(payload.code).toBe("strict-stability-refused");

    const secretFile = join(dir, "secret.yaml");
    writeFileSync(secretFile, SECRET_FLOW_YAML, "utf8");
    const sOut: string[] = [];
    const sCode = await runFlowCli(
      [secretFile, "--param", "token=API_TOKEN", "--dry-run", "--json"],
      {
        cwd: dir,
        stdout: (c) => sOut.push(c),
        stderr: () => undefined,
        connect: connectSpy,
      },
    );
    expect(sCode).toBe(0);
    const sPayload = JSON.parse(sOut.join(""));
    expect(sPayload.ok).toBe(true);
    expect(sPayload.derivedCapabilities).toEqual(["navigation", "action", "read", "secrets"]);
  });

  it("runs live with an injected executor and emits structured JSON outputs", async () => {
    const flowFile = join(dir, "checkout.yaml");
    writeFileSync(flowFile, SAMPLE_FLOW_YAML, "utf8");
    const executor = makeExecutor("Order widgets ready");
    const out: string[] = [];
    const err: string[] = [];

    const code = await runFlowCli(
      [flowFile, "--param", "query=widgets", "--params-json", '{"confirm":true}', "--json"],
      {
        cwd: dir,
        stdout: (c) => out.push(c),
        stderr: (c) => err.push(c),
        executor,
      },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(out.join(""));
    expect(parsed.ok).toBe(true);
    expect(parsed.flow).toBe("checkout-flow");
    expect(parsed.stepsExecuted).toBe(5);
    expect(parsed.outputs).toEqual({ extracted: { state: "done" }, ok: true });
    expect(executor.navigate).toHaveBeenCalledWith({
      url: "https://example.com/?q=widgets&limit=10",
    });
    expect(executor.fill).toHaveBeenCalledWith(expect.objectContaining({ value: "widgets" }));
  });

  it("dispatches daemon MCP calls with session and handles capability refusals and transport loss", async () => {
    const flowFile = join(dir, "checkout.yaml");
    writeFileSync(flowFile, SAMPLE_FLOW_YAML, "utf8");

    const toolCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    const closeSpy = vi.fn(async () => undefined);
    const fakeClient = {
      callTool: vi.fn(async (req: { name: string; arguments?: Record<string, unknown> }) => {
        toolCalls.push({ name: req.name, arguments: req.arguments ?? {} });
        if (req.name === "extract") {
          const props = (req.arguments?.["schema"] as { properties?: Record<string, unknown> })
            ?.properties;
          if (props && "displayText" in props) {
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    ok: true,
                    data: { displayText: "Result widgets", value: "widgets" },
                  }),
                },
              ],
            };
          }
          return {
            content: [{ type: "text", text: JSON.stringify({ ok: true, data: { state: "ok" } }) }],
          };
        }
        return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
      }),
      close: closeSpy,
    } as unknown as Client;

    const out: string[] = [];
    const code = await runFlowCli(
      [
        flowFile,
        "--param",
        "query=widgets",
        "--session",
        "flow-s1",
        "--socket",
        "/tmp/fake.sock",
        "--json",
      ],
      {
        cwd: dir,
        stdout: (c) => out.push(c),
        stderr: () => undefined,
        connect: vi.fn(async () => fakeClient),
      },
    );

    expect(code).toBe(0);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(toolCalls.map((c) => c.name)).toEqual([
      "navigate",
      "verify_count",
      "fill",
      "verify_count",
      "click",
      "verify_count",
      "extract",
      "verify_count",
      "extract",
    ]);
    for (const c of toolCalls) {
      expect(c.arguments["session"]).toBe("flow-s1");
    }
    const result = JSON.parse(out.join(""));
    expect(result.outputs).toEqual({ extracted: { state: "ok" }, ok: true });

    // Capability refusal -> exit 4
    const refusedClient = {
      callTool: vi.fn(async () => ({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              ok: false,
              requiredCapability: "navigation",
              error: "navigation disabled",
            }),
          },
        ],
      })),
      close: vi.fn(async () => undefined),
    } as unknown as Client;
    const refOut: string[] = [];
    const refCode = await runFlowCli(
      [flowFile, "--param", "query=widgets", "--socket", "/tmp/fake.sock", "--json"],
      {
        cwd: dir,
        stdout: (c) => refOut.push(c),
        stderr: () => undefined,
        connect: vi.fn(async () => refusedClient),
      },
    );
    expect(refCode).toBe(4);
    expect(JSON.parse(refOut.join("")).code).toBe("capability-refused");

    // Transport lost -> exit 3
    const lostClient = {
      callTool: vi.fn(async () => {
        throw new McpError(ErrorCode.RequestTimeout, "timed out");
      }),
      close: vi.fn(async () => undefined),
    } as unknown as Client;
    const lostCode = await runFlowCli(
      [flowFile, "--param", "query=widgets", "--socket", "/tmp/fake.sock", "--json"],
      {
        cwd: dir,
        stdout: () => undefined,
        stderr: () => undefined,
        connect: vi.fn(async () => lostClient),
      },
    );
    expect(lostCode).toBe(3);

    // Verify daemon executor covers evalJs unwrapping directly
    const evalClient = {
      callTool: vi.fn(async () => ({
        content: [{ type: "text", text: JSON.stringify({ ok: true, value: 99 }) }],
      })),
    } as unknown as Client;
    const daemonExec = createDaemonFlowExecutor(evalClient, { timeoutMs: 5000 });
    expect(await daemonExec.evalJs({ expr: "99" })).toBe(99);
  });
});
