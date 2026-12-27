import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VALIDATE_USAGE, parseValidateArgs, runValidateCli } from "./flow-validate.js";

const VALID_FLOW_YAML = `
name: sample-flow
description: Demo validation flow
recordedAgainst: "2026-10-01"
locators:
  submit_btn: '[data-testid="submit"]'
  status_box: 'role=status[name="Order status"]'
inputs:
  query: { type: string, required: true }
  limit: { type: number, default: 10 }
outputs:
  confirmed: { type: boolean, from: assert.check_1 }
steps:
  - id: open_1
    action: navigate
    value: "https://example.com/?q={{ query }}&limit={{ limit }}"
  - id: click_1
    action: click
    target: $submit_btn
    onError: retry
    retries: 3
    retryDelayMs: 500
  - id: check_1
    action: assert
    target: $status_box
    expect: { textIncludes: "{{ query }}" }
    onFail: continue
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
recordedAgainst: "2026-12-20"
locators:
  pw_box: '[data-testid="password"]'
inputs:
  pw: { type: secret, required: true }
  token: { type: secret, default: API_TOKEN }
steps:
  - id: open_1
    action: navigate
    value: "https://example.com/login"
  - id: fill_1
    action: fill
    target: $pw_box
    value: "{{ pw }}"
`;

const RAW_SECRET_DEFAULT_YAML = `
name: bad-secret-default
locators:
  pw_box: '[data-testid="password"]'
inputs:
  pw: { type: secret, default: "super-secret-plaintext-123" }
steps:
  - id: fill_1
    action: fill
    target: $pw_box
    value: "{{ pw }}"
`;

const UNSAFE_SECRET_SINK_YAML = `
name: unsafe-secret-sink
inputs:
  pw: { type: secret, required: true }
steps:
  - id: open_1
    action: navigate
    value: "https://example.com/?pw={{ pw }}"
`;

describe("parseValidateArgs", () => {
  it("parses positional path and flags in both split and = forms", () => {
    const basic = parseValidateArgs(["flow.yaml"]);
    expect(basic).toEqual({
      ok: true,
      help: false,
      value: {
        flowPath: "flow.yaml",
        strict: false,
        json: false,
      },
    });

    const full = parseValidateArgs([
      "--strict",
      "--json",
      "--max-age-days",
      "30",
      "--now=2026-12-25",
      "flow.yaml",
    ]);
    expect(full.ok).toBe(true);
    if (full.ok && !full.help) {
      expect(full.value.flowPath).toBe("flow.yaml");
      expect(full.value.strict).toBe(true);
      expect(full.value.json).toBe(true);
      expect(full.value.maxAgeDays).toBe(30);
      expect(full.value.now?.toISOString()).toBe("2026-12-25T00:00:00.000Z");
    }

    const alias = parseValidateArgs(["flow.yaml", "--strict-stability", "--max-age-days=0"]);
    expect(alias.ok).toBe(true);
    if (alias.ok && !alias.help) {
      expect(alias.value.strict).toBe(true);
      expect(alias.value.maxAgeDays).toBe(0);
    }
  });

  it("recognizes --help and -h in any position", () => {
    expect(parseValidateArgs(["--help"])).toEqual({ ok: true, help: true });
    expect(parseValidateArgs(["-h"])).toEqual({ ok: true, help: true });
    expect(parseValidateArgs(["flow.yaml", "--help"])).toEqual({ ok: true, help: true });
  });

  it("rejects missing file, unknown flags, extra args, invalid --max-age-days, and invalid --now", () => {
    expect(parseValidateArgs([]).ok).toBe(false);
    expect(parseValidateArgs(["flow.yaml", "--bogus"]).ok).toBe(false);
    expect(parseValidateArgs(["a.yaml", "b.yaml"]).ok).toBe(false);
    expect(parseValidateArgs(["flow.yaml", "--max-age-days"]).ok).toBe(false);
    expect(parseValidateArgs(["flow.yaml", "--max-age-days", "-5"]).ok).toBe(false);
    expect(parseValidateArgs(["flow.yaml", "--max-age-days", "1.5"]).ok).toBe(false);
    expect(parseValidateArgs(["flow.yaml", "--max-age-days", "abc"]).ok).toBe(false);
    expect(parseValidateArgs(["flow.yaml", "--now"]).ok).toBe(false);
    expect(parseValidateArgs(["flow.yaml", "--now", "2026-02-30"]).ok).toBe(false);
    expect(parseValidateArgs(["flow.yaml", "--now", "not-a-date"]).ok).toBe(false);
  });
});

describe("runValidateCli", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "browxai-validate-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function execCli(rest: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runValidateCli(rest, {
      cwd: dir,
      stdout: (c) => out.push(c),
      stderr: (c) => err.push(c),
    });
    return { code, stdout: out.join(""), stderr: err.join("") };
  }

  it("prints usage and exits 0 for --help and -h", async () => {
    const helpRes = await execCli(["--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toBe(VALIDATE_USAGE);
    expect(helpRes.stderr).toBe("");

    const shortRes = await execCli(["-h"]);
    expect(shortRes.code).toBe(0);
    expect(shortRes.stdout).toBe(VALIDATE_USAGE);
  });

  it("exits 2 with usage on CLI argument errors", async () => {
    const missing = await execCli([]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain(VALIDATE_USAGE);

    const badAge = await execCli(["flow.yaml", "--max-age-days", "nope"]);
    expect(badAge.code).toBe(2);
    expect(badAge.stderr).toContain("invalid --max-age-days");
    expect(badAge.stderr).toContain(VALIDATE_USAGE);
  });

  it("validates a valid flow in human-readable and --json modes with full summary", async () => {
    const flowFile = join(dir, "sample.yaml");
    writeFileSync(flowFile, VALID_FLOW_YAML, "utf8");

    const human = await execCli([flowFile, "--now", "2026-10-15", "--max-age-days", "90"]);
    expect(human.code).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("Flow: sample-flow (valid)");
    expect(human.stdout).toContain("Steps: 3");
    expect(human.stdout).toContain("Required capabilities: navigation, action, read");
    expect(human.stdout).toContain("Inputs (2):");
    expect(human.stdout).toContain("Outputs (1): confirmed (boolean <- assert.check_1)");
    expect(human.stdout).toContain("Locator stability: total=2, high=1, medium=1, low=0");
    expect(human.stdout).toContain("Staleness: fresh (recordedAgainst=2026-10-01, 14d old");
    expect(human.stdout).toContain("click_1 (retry: retries=3, delay=500ms)");
    expect(human.stdout).toContain("check_1 (continue)");

    const jsonRes = await execCli([
      flowFile,
      "--json",
      "--now",
      "2026-10-15",
      "--max-age-days",
      "90",
    ]);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.flow).toBe("sample-flow");
    expect(parsed.stepCount).toBe(3);
    expect(parsed.requiredCapabilities).toEqual(["navigation", "action", "read"]);
    expect(parsed.inputs).toEqual([
      { name: "query", type: "string", required: true, secret: false, hasDefault: false },
      { name: "limit", type: "number", required: false, secret: false, hasDefault: true },
    ]);
    expect(parsed.secretInputs).toEqual({
      count: 0,
      names: [],
      aliasOnly: true,
      executionMode: "any",
      standaloneCompileSupported: true,
    });
    expect(parsed.outputs).toEqual([
      { name: "confirmed", type: "boolean", from: "assert.check_1" },
    ]);
    expect(parsed.stability.summary).toEqual({
      total: 2,
      high: 1,
      medium: 1,
      low: 0,
      unverifiedDurability: 2,
    });
    expect(parsed.staleness.status).toBe("fresh");
    expect(parsed.staleness.ageDays).toBe(14);
    expect(parsed.nonAbortFailurePolicies).toEqual([
      { stepId: "click_1", mode: "retry", retries: 3, retryDelayMs: 500 },
      { stepId: "check_1", mode: "continue" },
    ]);
  });

  it("emits non-blocking staleness warnings based on --max-age-days and --now", async () => {
    const flowFile = join(dir, "sample.yaml");
    writeFileSync(flowFile, VALID_FLOW_YAML, "utf8");

    const staleRes = await execCli([
      flowFile,
      "--json",
      "--now",
      "2026-12-25",
      "--max-age-days",
      "30",
    ]);
    expect(staleRes.code).toBe(0);
    const parsed = JSON.parse(staleRes.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.staleness.status).toBe("stale");
    expect(parsed.staleness.ageDays).toBe(85);
    expect(parsed.staleness.maxAgeDays).toBe(30);
    expect(parsed.staleness.warning).toContain("[flow-stale]");
    expect(parsed.warnings.some((w: string) => w.includes("[flow-stale]"))).toBe(true);
  });

  it("refuses low-stability flows under --strict and accepts them with warnings otherwise", async () => {
    const fragileFile = join(dir, "fragile.yaml");
    writeFileSync(fragileFile, LOW_STABILITY_YAML, "utf8");

    const strictRes = await execCli([fragileFile, "--strict", "--json"]);
    expect(strictRes.code).toBe(1);
    const strictJson = JSON.parse(strictRes.stdout);
    expect(strictJson.ok).toBe(false);
    expect(strictJson.code).toBe("low-stability-locator");
    expect(strictJson.issues.length).toBeGreaterThan(0);

    const lenientRes = await execCli([fragileFile, "--json"]);
    expect(lenientRes.code).toBe(0);
    const lenientJson = JSON.parse(lenientRes.stdout);
    expect(lenientJson.ok).toBe(true);
    expect(lenientJson.stability.summary.low).toBe(1);
    expect(lenientJson.warnings.some((w: string) => w.includes("[low-stability-locator]"))).toBe(
      true,
    );
  });

  it("reports secret input posture without leaking secret values and rejects invalid defaults or unsafe sinks", async () => {
    const secretFile = join(dir, "secret.yaml");
    writeFileSync(secretFile, SECRET_FLOW_YAML, "utf8");

    const res = await execCli([secretFile, "--json", "--now", "2026-12-25"]);
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain("API_TOKEN");
    const parsed = JSON.parse(res.stdout);
    expect(parsed.requiredCapabilities).toEqual(["navigation", "action", "read", "secrets"]);
    expect(parsed.secretInputs).toEqual({
      count: 2,
      names: ["pw", "token"],
      aliasOnly: true,
      executionMode: "daemon-only",
      standaloneCompileSupported: false,
      requiredCapability: "secrets",
      sinkPolicy: "sole-value fill only",
    });

    const rawSecretFile = join(dir, "raw-secret.yaml");
    writeFileSync(rawSecretFile, RAW_SECRET_DEFAULT_YAML, "utf8");
    const rawRes = await execCli([rawSecretFile, "--json"]);
    expect(rawRes.code).toBe(1);
    expect(rawRes.stdout).not.toContain("super-secret-plaintext-123");
    expect(rawRes.stderr).not.toContain("super-secret-plaintext-123");
    expect(JSON.parse(rawRes.stdout).code).toBe("invalid-secret-alias");

    const unsafeFile = join(dir, "unsafe.yaml");
    writeFileSync(unsafeFile, UNSAFE_SECRET_SINK_YAML, "utf8");
    const unsafeRes = await execCli([unsafeFile, "--json"]);
    expect(unsafeRes.code).toBe(1);
    expect(JSON.parse(unsafeRes.stdout).code).toBe("secret-input-unsafe-sink");
  });

  it("exits 1 on missing file and invalid YAML syntax", async () => {
    const missing = await execCli(["does-not-exist.yaml"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("could not read");

    const badYaml = join(dir, "bad.yaml");
    writeFileSync(badYaml, 'name: "unclosed\n', "utf8");
    const parseErr = await execCli([badYaml, "--json"]);
    expect(parseErr.code).toBe(1);
    const parsed = JSON.parse(parseErr.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("yaml-parse-error");
  });
});
