import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FlowElementBag, FlowStepExecutor } from "../flow/index.js";
import { runCompile } from "./compile.js";
import { coerceFlowParams, parseRunArgs } from "./run-params.js";
import { runFlowCli } from "./run.js";

const LOGIN_SECRET_YAML = `
name: secret-login
description: Login flow using a register_secret alias
locators:
  user_box: '[data-testid="user"]'
  pw_box: '[data-testid="password"]'
inputs:
  user: { type: string, required: true }
  pw: { type: secret, required: true, description: "Password secret alias" }
steps:
  - id: open_1
    action: navigate
    value: "https://example.com/login"
  - id: fill_user
    action: fill
    target: $user_box
    value: "{{ user }}"
  - id: fill_pw
    action: fill
    target: $pw_box
    value: "{{ pw }}"
`;

const UNSAFE_EVAL_SECRET_YAML = `
name: unsafe-eval-secret
inputs:
  pw: { type: secret, required: true }
steps:
  - id: eval_1
    read: eval_js
    expr: "console.log('{{ pw }}')"
`;

function makeExecutor(): FlowStepExecutor {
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
    extract: vi.fn(async () => ({})),
    find: vi.fn(async () => ({})),
    snapshot: vi.fn(async () => ""),
    evalJs: vi.fn(async () => null),
    readElementBag: vi.fn(async (): Promise<FlowElementBag> => ({
      element: { displayText: "", value: null },
    })),
  };
}

describe("coerceFlowParams - secret alias handling", () => {
  const specs = {
    user: { type: "string" as const, required: true },
    pw: { type: "secret" as const, required: true },
  };

  it("accepts valid register_secret alias names via --param and --params-json", () => {
    expect(
      coerceFlowParams(
        [
          { key: "user", rawValue: "ada" },
          { key: "pw", rawValue: "LOGIN_PW" },
        ],
        undefined,
        specs,
      ),
    ).toEqual({ ok: true, values: { user: "ada", pw: "LOGIN_PW" } });

    expect(coerceFlowParams([], '{"user":"ada","pw":"API_SECRET_2"}', specs)).toEqual({
      ok: true,
      values: { user: "ada", pw: "API_SECRET_2" },
    });
  });

  it("rejects raw passwords, lowercase, whitespace, and angle brackets without echoing input", () => {
    const rawPw = "TopSecretPass!2026";
    const badParam = coerceFlowParams([{ key: "pw", rawValue: rawPw }], undefined, specs);
    expect(badParam.ok).toBe(false);
    if (!badParam.ok) {
      expect(badParam.message).toContain("register_secret");
      expect(badParam.message).not.toContain(rawPw);
    }

    const badJson = coerceFlowParams([], JSON.stringify({ pw: rawPw }), specs);
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) {
      expect(badJson.message).toContain("register_secret");
      expect(badJson.message).not.toContain(rawPw);
    }

    for (const bad of ["lowercase", "<LOGIN_PW>", "LOGIN PW", "", "1ABC"]) {
      const r1 = coerceFlowParams([{ key: "pw", rawValue: bad }], undefined, specs);
      expect(r1.ok).toBe(false);
      if (!r1.ok && bad.length > 0) expect(r1.message).not.toContain(bad);

      const r2 = coerceFlowParams([], JSON.stringify({ pw: bad }), specs);
      expect(r2.ok).toBe(false);
      if (!r2.ok && bad.length > 0) expect(r2.message).not.toContain(bad);
    }
    expect(coerceFlowParams([], '{"pw":123}', specs).ok).toBe(false);
  });
});

describe("browxai run and compile CLI - secret inputs", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "browxai-secret-cli-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("rejects raw secret values on CLI with exit 2 and never echoes them", async () => {
    const flowFile = join(dir, "login.yaml");
    writeFileSync(flowFile, LOGIN_SECRET_YAML, "utf8");
    const rawPw = "DontEchoThisSecret#99";
    const out: string[] = [];
    const err: string[] = [];

    const code = await runFlowCli(
      [flowFile, "--param", "user=ada", "--param", `pw=${rawPw}`, "--json"],
      {
        cwd: dir,
        env: {},
        stdout: (c) => out.push(c),
        stderr: (c) => err.push(c),
        executor: makeExecutor(),
      },
    );
    expect(code).toBe(2);
    const combined = out.join("") + err.join("");
    expect(combined).not.toContain(rawPw);
    expect(combined).toContain("register_secret");
  });

  it("refuses live run with exit 4 unless BROWX_CAPABILITIES enables secrets, and fills <ALIAS> when enabled", async () => {
    const flowFile = join(dir, "login.yaml");
    writeFileSync(flowFile, LOGIN_SECRET_YAML, "utf8");
    const executor = makeExecutor();
    const outBlocked: string[] = [];

    const blockedCode = await runFlowCli(
      [flowFile, "--param", "user=ada", "--param", "pw=LOGIN_PW", "--json"],
      {
        cwd: dir,
        env: {},
        stdout: (c) => outBlocked.push(c),
        stderr: () => undefined,
        executor,
      },
    );
    expect(blockedCode).toBe(4);
    const blockedJson = JSON.parse(outBlocked.join(""));
    expect(blockedJson.code).toBe("capability-refused");
    expect(blockedJson.requiredCapability).toBe("secrets");
    expect(executor.fill).not.toHaveBeenCalled();

    const outOk: string[] = [];
    const okCode = await runFlowCli(
      [flowFile, "--param", "user=ada", "--params-json", '{"pw":"LOGIN_PW"}', "--json"],
      {
        cwd: dir,
        env: { BROWX_CAPABILITIES: "read,navigation,action,human,secrets" },
        stdout: (c) => outOk.push(c),
        stderr: () => undefined,
        executor,
      },
    );
    expect(okCode).toBe(0);
    const okJson = JSON.parse(outOk.join(""));
    expect(okJson.ok).toBe(true);
    expect(okJson.derivedCapabilities).toEqual(["navigation", "action", "read", "secrets"]);
    expect(executor.fill).toHaveBeenNthCalledWith(1, expect.objectContaining({ value: "ada" }));
    expect(executor.fill).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ value: "<LOGIN_PW>" }),
    );
  });

  it("never echoes malformed --param values lacking '='", () => {
    const rawSecret = "MistypedSuperSecret#2026";
    const res = parseRunArgs(["flow.yaml", "--param", rawSecret]);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toBe("--param expects key=value");
      expect(res.message).not.toContain(rawSecret);
    }
  });

  it("refuses standalone TS and MCP compile for secret flows with secret-input-requires-daemon and refuses unsafe sinks", async () => {
    const flowFile = join(dir, "login.yaml");
    writeFileSync(flowFile, LOGIN_SECRET_YAML, "utf8");

    const tsOut: string[] = [];
    const tsCode = await runCompile([flowFile, "--target", "ts", "--json"], {
      cwd: dir,
      stdout: (c) => tsOut.push(c),
      stderr: () => undefined,
    });
    expect(tsCode).toBe(1);
    const tsJson = JSON.parse(tsOut.join(""));
    expect(tsJson.ok).toBe(false);
    expect(tsJson.code).toBe("secret-input-requires-daemon");
    expect(tsJson.error).toContain("browxai run");
    expect(tsJson.error).toContain("browxai serve --socket");

    const mcpOut: string[] = [];
    const mcpCode = await runCompile([flowFile, "--target", "mcp", "--json"], {
      cwd: dir,
      stdout: (c) => mcpOut.push(c),
      stderr: () => undefined,
    });
    expect(mcpCode).toBe(1);
    const mcpJson = JSON.parse(mcpOut.join(""));
    expect(mcpJson.ok).toBe(false);
    expect(mcpJson.code).toBe("secret-input-requires-daemon");

    const unsafeFile = join(dir, "unsafe.yaml");
    writeFileSync(unsafeFile, UNSAFE_EVAL_SECRET_YAML, "utf8");
    const badOut: string[] = [];
    const badCode = await runCompile([unsafeFile, "--target", "mcp", "--json"], {
      cwd: dir,
      stdout: (c) => badOut.push(c),
      stderr: () => undefined,
    });
    expect(badCode).toBe(1);
    const badJson = JSON.parse(badOut.join(""));
    expect(badJson.code).toBe("secret-input-unsafe-sink");
  });
});
