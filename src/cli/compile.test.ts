import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMPILE_USAGE, parseCompileArgs, runCompile } from "./compile.js";

const VALID_FLOW_YAML = `
name: sample-flow
description: Demo flow
locators:
  submit_btn: '[data-testid="submit"]'
inputs:
  query: { type: string, required: true }
outputs:
  confirmed: { type: boolean, from: assert.check_1 }
steps:
  - id: open_1
    action: navigate
    value: "https://example.com/?q={{ query }}"
  - id: click_1
    action: click
    target: $submit_btn
  - id: check_1
    action: assert
    target: $submit_btn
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
  pw_box: '[data-testid="password"]'
inputs:
  pw: { type: secret, required: true }
steps:
  - id: open_1
    action: navigate
    value: "https://example.com"
  - id: fill_1
    action: fill
    target: $pw_box
    value: "{{ pw }}"
`;

const UNSAFE_SECRET_YAML = `
name: unsafe-secret-flow
inputs:
  pw: { type: secret, required: true }
steps:
  - id: open_1
    action: navigate
    value: "https://example.com/?pw={{ pw }}"
`;

describe("parseCompileArgs", () => {
  it("parses positional path and flags in both split and = forms", () => {
    expect(parseCompileArgs(["flow.yaml", "--target", "ts"])).toEqual({
      ok: true,
      value: {
        flowPath: "flow.yaml",
        target: "ts",
        force: false,
        strictStability: false,
        json: false,
      },
    });
    expect(
      parseCompileArgs([
        "--target=mcp",
        "--out=out.mcp.ts",
        "--strict-stability",
        "--json",
        "--force",
        "flow.yaml",
      ]),
    ).toEqual({
      ok: true,
      value: {
        flowPath: "flow.yaml",
        target: "mcp",
        out: "out.mcp.ts",
        force: true,
        strictStability: true,
        json: true,
      },
    });
  });

  it("rejects missing input, missing target, invalid target, extra args, and unknown flags", () => {
    expect(parseCompileArgs([]).ok).toBe(false);
    expect(parseCompileArgs(["flow.yaml"]).ok).toBe(false);
    expect(parseCompileArgs(["flow.yaml", "--target", "rust"]).ok).toBe(false);
    expect(parseCompileArgs(["flow.yaml", "--target"]).ok).toBe(false);
    expect(parseCompileArgs(["flow.yaml", "--target", "ts", "--bogus"]).ok).toBe(false);
    expect(parseCompileArgs(["a.yaml", "b.yaml", "--target", "ts"]).ok).toBe(false);
  });
});

describe("runCompile", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "browxai-compile-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function execCli(rest: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCompile(rest, {
      cwd: dir,
      stdout: (c) => out.push(c),
      stderr: (c) => err.push(c),
    });
    return { code, stdout: out.join(""), stderr: err.join("") };
  }

  it("exits 2 with usage on invalid CLI arguments", async () => {
    const res = await execCli([]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain(COMPILE_USAGE);
  });

  it("compiles a valid YAML flow to stdout for both ts and mcp targets", async () => {
    const flowFile = join(dir, "sample.yaml");
    writeFileSync(flowFile, VALID_FLOW_YAML, "utf8");

    const tsRes = await execCli([flowFile, "--target", "ts"]);
    expect(tsRes.code).toBe(0);
    expect(tsRes.stdout).toContain("export async function runSampleFlow(");

    const mcpRes = await execCli([flowFile, "--target", "mcp", "--json"]);
    expect(mcpRes.code).toBe(0);
    const parsed = JSON.parse(mcpRes.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.target).toBe("mcp");
    expect(parsed.descriptor.name).toBe("sample-flow");
    expect(parsed.derivedCapabilities).toEqual(["navigation", "action", "read"]);
    expect(typeof parsed.code).toBe("string");
  });

  it("writes to --out safely and refuses overwriting existing files unless --force is passed", async () => {
    const flowFile = join(dir, "sample.yaml");
    const outFile = join(dir, "sample.flow.ts");
    writeFileSync(flowFile, VALID_FLOW_YAML, "utf8");

    const first = await execCli([flowFile, "--target", "ts", "--out", "sample.flow.ts"]);
    expect(first.code).toBe(0);
    expect(readFileSync(outFile, "utf8")).toContain("export async function runSampleFlow(");

    const second = await execCli([flowFile, "--target", "ts", "--out", "sample.flow.ts"]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain("already exists");

    const forced = await execCli([
      flowFile,
      "--target",
      "ts",
      "--out",
      "sample.flow.ts",
      "--force",
    ]);
    expect(forced.code).toBe(0);
  });

  it("refuses path traversal and symlink targets for --out", async () => {
    const flowFile = join(dir, "sample.yaml");
    writeFileSync(flowFile, VALID_FLOW_YAML, "utf8");

    const traversal = await execCli([flowFile, "--target", "ts", "--out", "../escape.ts"]);
    expect(traversal.code).toBe(1);
    expect(traversal.stderr).toContain("traversal");

    const realTarget = join(dir, "real.ts");
    const linkPath = join(dir, "link.ts");
    writeFileSync(realTarget, "original", "utf8");
    symlinkSync(realTarget, linkPath);

    const symRes = await execCli([flowFile, "--target", "ts", "--out", "link.ts", "--force"]);
    expect(symRes.code).toBe(1);
    expect(symRes.stderr).toContain("symlink");
    expect(readFileSync(realTarget, "utf8")).toBe("original");
  });

  it("exits 1 on strict stability refusal, YAML parse errors, secret inputs in standalone targets, and unsafe secret sinks", async () => {
    const fragileFile = join(dir, "fragile.yaml");
    writeFileSync(fragileFile, LOW_STABILITY_YAML, "utf8");

    const strictRes = await execCli([fragileFile, "--target", "ts", "--strict-stability"]);
    expect(strictRes.code).toBe(1);
    expect(strictRes.stderr).toContain("low snapshot stability");

    const lenientRes = await execCli([fragileFile, "--target", "ts"]);
    expect(lenientRes.code).toBe(0);
    expect(lenientRes.stderr).toContain("warning:");

    const secretFile = join(dir, "secret.yaml");
    writeFileSync(secretFile, SECRET_FLOW_YAML, "utf8");
    const secretMcpRes = await execCli([secretFile, "--target", "mcp", "--json"]);
    expect(secretMcpRes.code).toBe(1);
    const secretMcpJson = JSON.parse(secretMcpRes.stdout);
    expect(secretMcpJson.ok).toBe(false);
    expect(secretMcpJson.code).toBe("secret-input-requires-daemon");
    expect(secretMcpJson.error).toContain("browxai run");
    expect(secretMcpJson.error).toContain("browxai serve --socket");

    const secretTsRes = await execCli([secretFile, "--target", "ts", "--json"]);
    expect(secretTsRes.code).toBe(1);
    const secretTsJson = JSON.parse(secretTsRes.stdout);
    expect(secretTsJson.ok).toBe(false);
    expect(secretTsJson.code).toBe("secret-input-requires-daemon");

    const unsafeFile = join(dir, "unsafe-secret.yaml");
    writeFileSync(unsafeFile, UNSAFE_SECRET_YAML, "utf8");
    const unsafeRes = await execCli([unsafeFile, "--target", "mcp", "--json"]);
    expect(unsafeRes.code).toBe(1);
    const unsafeJson = JSON.parse(unsafeRes.stdout);
    expect(unsafeJson.ok).toBe(false);
    expect(unsafeJson.code).toBe("secret-input-unsafe-sink");

    const badYamlFile = join(dir, "bad.yaml");
    writeFileSync(badYamlFile, 'name: "unclosed\n', "utf8");
    const badRes = await execCli([badYamlFile, "--target", "ts"]);
    expect(badRes.code).toBe(1);
    expect(badRes.stderr).toContain("YAML parse error");
  });
});
