import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EVENTS_ENTRY, MANIFEST_ENTRY, writeArtifact, zipBuild } from "../replay/artifact.js";
import { MAX_FLAKE_RUNS } from "../replay/reexecute-flake.js";
import { REPLAY_SCHEMA_VERSION, type ReplayManifest } from "../replay/schema.js";
import { REPLAY_FLAKE_USAGE, parseReplayFlakeArgs, runReplayFlakeCli } from "./replay-flake.js";
import { runReplayCli } from "./replay-inspect.js";

function jsonl(records: readonly unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function baseManifest(
  overrides: Partial<Omit<ReplayManifest, "eventsDigest">> = {},
): Omit<ReplayManifest, "eventsDigest"> {
  return {
    schemaVersion: REPLAY_SCHEMA_VERSION,
    sessionId: "sess-flake-cli",
    clockOrigin: 1700000000000,
    tier: "reexecutable",
    browxaiVersion: "0.35.0",
    engine: "chromium",
    viewport: { width: 1280, height: 720 },
    userAgent: "Sensitive-UA/1.0 Never-Leak",
    counts: {},
    ...overrides,
  };
}

describe("parseReplayFlakeArgs", () => {
  it("parses 2 or more archive paths and flags in any order", () => {
    expect(parseReplayFlakeArgs(["a.browx", "b.browx"])).toEqual({
      ok: true,
      help: false,
      value: { paths: ["a.browx", "b.browx"], json: false, failOnFlake: false },
    });
    expect(
      parseReplayFlakeArgs(["--json", "a.browx", "--fail-on-flake", "b.browx", "c.browx"]),
    ).toEqual({
      ok: true,
      help: false,
      value: { paths: ["a.browx", "b.browx", "c.browx"], json: true, failOnFlake: true },
    });
  });

  it("recognizes --help and -h before -- and treats tokens after -- as positional paths", () => {
    expect(parseReplayFlakeArgs(["--help"])).toEqual({ ok: true, help: true });
    expect(parseReplayFlakeArgs(["-h"])).toEqual({ ok: true, help: true });
    expect(parseReplayFlakeArgs(["a.browx", "--help"])).toEqual({ ok: true, help: true });
    expect(parseReplayFlakeArgs(["--json", "--", "-a.browx", "-b.browx"])).toEqual({
      ok: true,
      help: false,
      value: { paths: ["-a.browx", "-b.browx"], json: true, failOnFlake: false },
    });
    expect(parseReplayFlakeArgs(["--", "--help", "-b.browx"])).toEqual({
      ok: true,
      help: false,
      value: { paths: ["--help", "-b.browx"], json: false, failOnFlake: false },
    });
  });

  it("rejects empty paths, fewer than 2 archives, more than MAX_FLAKE_RUNS, and unknown flags", () => {
    expect(parseReplayFlakeArgs([]).ok).toBe(false);
    expect(parseReplayFlakeArgs(["only-one.browx"]).ok).toBe(false);
    expect(parseReplayFlakeArgs(["", "b.browx"]).ok).toBe(false);
    expect(parseReplayFlakeArgs(["a.browx", "   "]).ok).toBe(false);
    expect(parseReplayFlakeArgs(["--", "", "b.browx"]).ok).toBe(false);
    expect(parseReplayFlakeArgs(["a.browx", "b.browx", "--bogus"]).ok).toBe(false);
    const tooMany = Array.from({ length: MAX_FLAKE_RUNS + 1 }, (_, i) => `run-${i}.browx`);
    expect(parseReplayFlakeArgs(tooMany).ok).toBe(false);
  });
});

describe("browxai replay flake CLI", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "browxai-replay-flake-cli-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function execReplay(rest: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runReplayCli(rest, {
      cwd: dir,
      stdout: (c) => out.push(c),
      stderr: (c) => err.push(c),
    });
    return { code, stdout: out.join(""), stderr: err.join("") };
  }

  async function writeSample(
    name: string,
    events: readonly unknown[],
    manifestOverrides: Partial<Omit<ReplayManifest, "eventsDigest">> = {},
  ) {
    return await writeArtifact({
      workspaceRoot: dir,
      path: name,
      manifest: baseManifest(manifestOverrides),
      events: jsonl(events),
    });
  }

  it("prints flake usage and exits 0 for --help and -h", async () => {
    const h1 = await execReplay(["flake", "--help"]);
    expect(h1.code).toBe(0);
    expect(h1.stdout).toBe(REPLAY_FLAKE_USAGE);
    expect(h1.stderr).toBe("");

    const h2 = await execReplay(["flake", "-h"]);
    expect(h2.code).toBe(0);
    expect(h2.stdout).toBe(REPLAY_FLAKE_USAGE);

    const h3 = await execReplay(["--help", "flake"]);
    expect(h3.code).toBe(0);
    expect(h3.stdout).toBe(REPLAY_FLAKE_USAGE);
  });

  it("exits 2 with usage on < 2 archives, > MAX_FLAKE_RUNS archives, or unknown flags", async () => {
    const zero = await execReplay(["flake"]);
    expect(zero.code).toBe(2);
    expect(zero.stderr).toContain("at least 2 .browx archives");
    expect(zero.stderr).toContain(REPLAY_FLAKE_USAGE);

    const one = await execReplay(["flake", "single.browx"]);
    expect(one.code).toBe(2);
    expect(one.stderr).toContain("at least 2 .browx archives");

    const badFlag = await execReplay(["flake", "a.browx", "b.browx", "--nope"]);
    expect(badFlag.code).toBe(2);
    expect(badFlag.stderr).toContain('unknown flag "--nope"');

    const tooMany = Array.from({ length: MAX_FLAKE_RUNS + 1 }, (_, i) => `r${i}.browx`);
    const overCap = await execReplay(["flake", ...tooMany]);
    expect(overCap.code).toBe(2);
    expect(overCap.stderr).toContain(`at most ${MAX_FLAKE_RUNS}`);
  });

  it("classifies deterministic multi-run archives with exit 0 and never leaks userAgent", async () => {
    const events = [
      { t: 10, type: "action/call", v: 1, payload: { tool: "click", args: { ref: "e1" } } },
      { t: 20, type: "action/result", v: 1, payload: { tool: "click", ok: true } },
    ];
    await writeSample("r0.browx", events, { sessionId: "run-0" });
    await writeSample("r1.browx", events, { sessionId: "run-1" });
    await writeSample("r2.browx", events, { sessionId: "run-2" });

    const human = await execReplay([
      "flake",
      "r0.browx",
      "r1.browx",
      "r2.browx",
      "--fail-on-flake",
    ]);
    expect(human.code).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("Runs analyzed: 3 (baseline: r0.browx)");
    expect(human.stdout).toContain(
      "Classification: deterministic (matching=3/3, diverging=0, totalDivergences=0)",
    );
    expect(human.stdout).not.toContain("Sensitive-UA/1.0");

    const jsonRes = await execReplay([
      "flake",
      "r0.browx",
      "r1.browx",
      "r2.browx",
      "--json",
      "--fail-on-flake",
    ]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    expect(jsonRes.stdout).not.toContain("Sensitive-UA/1.0");
    expect(jsonRes.stdout).not.toContain("userAgent");
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.classification).toBe("deterministic");
    expect(parsed.deterministic).toBe(true);
    expect(parsed.flaky).toBe(false);
    expect(parsed.runsAnalyzed).toBe(3);
    expect(parsed.flakyFindings).toEqual([]);
  });

  it("classifies flaky multi-run archives with exit 0 by default and exit 1 under --fail-on-flake", async () => {
    const stable = [
      {
        t: 10,
        type: "net/request",
        v: 1,
        payload: { requestId: "1", request: { method: "GET", url: "https://app.test/x" } },
      },
      {
        t: 20,
        type: "net/response",
        v: 1,
        payload: {
          requestId: "1",
          response: { url: "https://app.test/x", status: 200 },
          body: "ok",
        },
      },
      { t: 30, type: "action/call", v: 1, payload: { tool: "verify_text", args: {} } },
      { t: 40, type: "assert/result", v: 1, payload: { tool: "verify_text", ok: true } },
    ];
    const flakyOne = [
      {
        t: 10,
        type: "net/request",
        v: 1,
        payload: { requestId: "1", request: { method: "GET", url: "https://app.test/x" } },
      },
      {
        t: 20,
        type: "net/response",
        v: 1,
        payload: {
          requestId: "1",
          response: { url: "https://app.test/x", status: 503 },
          body: "err",
        },
      },
      { t: 30, type: "action/call", v: 1, payload: { tool: "verify_text", args: {} } },
      { t: 40, type: "assert/result", v: 1, payload: { tool: "verify_text", ok: false } },
    ];
    const flakyTwo = [
      {
        t: 10,
        type: "net/request",
        v: 1,
        payload: { requestId: "1", request: { method: "GET", url: "https://app.test/x" } },
      },
      {
        t: 20,
        type: "net/response",
        v: 1,
        payload: {
          requestId: "1",
          response: { url: "https://app.test/x", status: 200 },
          body: "ok",
        },
      },
      { t: 30, type: "action/call", v: 1, payload: { tool: "verify_text", args: {} } },
      { t: 40, type: "assert/result", v: 1, payload: { tool: "verify_text", ok: false } },
    ];
    await writeSample("r0.browx", stable, { sessionId: "s0" });
    await writeSample("r1.browx", flakyOne, { sessionId: "s1" });
    await writeSample("r2.browx", flakyTwo, { sessionId: "s2" });

    const ungated = await execReplay(["flake", "r0.browx", "r1.browx", "r2.browx"]);
    expect(ungated.code).toBe(0);
    expect(ungated.stderr).toBe("");
    expect(ungated.stdout).toContain(
      "Classification: flaky (matching=1/3, diverging=2, totalDivergences=3)",
    );
    expect(ungated.stdout).toContain("Flaky findings (2):");
    expect(ungated.stdout).toContain("[assert/assert-outcome#0] runs=[#1, #2] (x2)");
    expect(ungated.stdout).toContain("[network/network-status#0] runs=[#1] (x1)");

    const gatedHuman = await execReplay([
      "flake",
      "r0.browx",
      "r1.browx",
      "r2.browx",
      "--fail-on-flake",
    ]);
    expect(gatedHuman.code).toBe(1);
    expect(gatedHuman.stderr).toContain("Flaky replay detected across 3 run(s)");

    const gatedJson = await execReplay([
      "flake",
      "r0.browx",
      "r1.browx",
      "r2.browx",
      "--json",
      "--fail-on-flake",
    ]);
    expect(gatedJson.code).toBe(1);
    const parsed = JSON.parse(gatedJson.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("flake");
    expect(parsed.classification).toBe("flaky");
    expect(parsed.flaky).toBe(true);
    expect(parsed.summary.divergingRuns).toBe(2);
    expect(parsed.flakyFindings[0]).toMatchObject({
      category: "assert",
      kind: "assert-outcome",
      affectedRuns: [1, 2],
      occurrences: 2,
    });
  });

  it("refuses corrupt, tampered, symlinked, directory, missing, and oversized archives with exit 1", async () => {
    const good = await writeSample("good.browx", []);
    writeFileSync(join(dir, "corrupt.browx"), "not-a-zip");

    const corrupt = await execReplay(["flake", "good.browx", "corrupt.browx", "--json"]);
    expect(corrupt.code).toBe(1);
    expect(JSON.parse(corrupt.stdout)).toMatchObject({
      ok: false,
      code: "integrity-error",
      runIndex: 1,
      path: "corrupt.browx",
    });

    const tamperedManifest: ReplayManifest = { ...baseManifest(), eventsDigest: "0".repeat(64) };
    const tamperedZip = zipBuild([
      { name: MANIFEST_ENTRY, data: Buffer.from(JSON.stringify(tamperedManifest), "utf8") },
      {
        name: EVENTS_ENTRY,
        data: gzipSync(Buffer.from('{"t":1,"type":"action/call","v":1,"payload":{}}\n')),
        store: true,
      },
    ]);
    writeFileSync(join(dir, "tampered.browx"), tamperedZip);
    const tampered = await execReplay(["flake", "tampered.browx", "good.browx", "--json"]);
    expect(tampered.code).toBe(1);
    expect(JSON.parse(tampered.stdout)).toMatchObject({
      ok: false,
      code: "integrity-error",
      runIndex: 0,
    });

    const linkPath = join(dir, "link.browx");
    symlinkSync(good.path, linkPath);
    const linked = await execReplay(["flake", "good.browx", "link.browx"]);
    expect(linked.code).toBe(1);
    expect(linked.stderr).toContain("refusing to read symlink");

    mkdirSync(join(dir, "subdir.browx"));
    const dirErr = await execReplay(["flake", "good.browx", "subdir.browx"]);
    expect(dirErr.code).toBe(1);
    expect(dirErr.stderr).toContain("not a regular file");

    const missing = await execReplay(["flake", "good.browx", "missing.browx"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("could not read");

    const nullByte = await execReplay(["flake", "good.browx", "bad\0.browx"]);
    expect(nullByte.code).toBe(1);
    expect(nullByte.stderr).toContain("null byte");

    await writeSample("good-2.browx", []);
    const out: string[] = [];
    const err: string[] = [];
    const oversizedCode = await runReplayFlakeCli(["good.browx", "good-2.browx"], {
      cwd: dir,
      maxArchiveBytes: 16,
      stdout: (c) => out.push(c),
      stderr: (c) => err.push(c),
    });
    expect(oversizedCode).toBe(1);
    expect(err.join("")).toContain("exceeds archive size limit");
  });

  it("rejects empty paths and duplicate resolved archive paths with exit 2", async () => {
    await writeSample("dup.browx", []);
    const emptyArg = await execReplay(["flake", "", "dup.browx"]);
    expect(emptyArg.code).toBe(2);
    expect(emptyArg.stderr).toContain("non-empty");

    const dupSame = await execReplay(["flake", "dup.browx", "dup.browx"]);
    expect(dupSame.code).toBe(2);
    expect(dupSame.stderr).toContain("duplicate archive path");

    const dupNormalized = await execReplay(["flake", "dup.browx", "./dup.browx"]);
    expect(dupNormalized.code).toBe(2);
    expect(dupNormalized.stderr).toContain("duplicate archive path");
  });

  it("supports -- for dash-prefixed filenames and -- flake for inspecting a file named flake", async () => {
    await writeSample("-a.browx", [
      { t: 10, type: "action/call", v: 1, payload: { tool: "click", args: {} } },
      { t: 20, type: "action/result", v: 1, payload: { tool: "click", ok: true } },
    ]);
    await writeSample("-b.browx", [
      { t: 10, type: "action/call", v: 1, payload: { tool: "click", args: {} } },
      { t: 20, type: "action/result", v: 1, payload: { tool: "click", ok: true } },
    ]);
    const dashed = await execReplay(["flake", "--json", "--", "-a.browx", "-b.browx"]);
    expect(dashed.code).toBe(0);
    expect(JSON.parse(dashed.stdout)).toMatchObject({
      ok: true,
      deterministic: true,
      paths: ["-a.browx", "-b.browx"],
    });

    const inspectLiteralFlake = await execReplay(["--", "flake"]);
    expect(inspectLiteralFlake.code).toBe(1);
    expect(inspectLiteralFlake.stderr).toContain('could not read "flake"');
    expect(inspectLiteralFlake.stderr).not.toContain("at least 2 .browx archives");
  });

  it("dispatches leading flags before flake and still inspects a file named ./flake.browx", async () => {
    await writeSample("a.browx", [
      { t: 10, type: "action/call", v: 1, payload: { tool: "verify_text", args: {} } },
      { t: 20, type: "assert/result", v: 1, payload: { tool: "verify_text", ok: true } },
    ]);
    await writeSample("b.browx", [
      { t: 10, type: "action/call", v: 1, payload: { tool: "verify_text", args: {} } },
      { t: 20, type: "assert/result", v: 1, payload: { tool: "verify_text", ok: false } },
    ]);

    const leadingJson = await execReplay(["--json", "flake", "a.browx", "b.browx"]);
    expect(leadingJson.code).toBe(0);
    expect(JSON.parse(leadingJson.stdout)).toMatchObject({ ok: true, flaky: true });

    const leadingGate = await execReplay(["--fail-on-flake", "flake", "a.browx", "b.browx"]);
    expect(leadingGate.code).toBe(1);
    expect(leadingGate.stderr).toContain("Flaky replay detected");

    await writeSample("flake.browx", []);
    const inspectNamed = await execReplay(["--json", "./flake.browx"]);
    expect(inspectNamed.code).toBe(0);
    expect(JSON.parse(inspectNamed.stdout).archive.path).toBe("./flake.browx");
  });
});
