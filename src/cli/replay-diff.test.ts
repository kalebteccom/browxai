import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EVENTS_ENTRY, MANIFEST_ENTRY, writeArtifact, zipBuild } from "../replay/artifact.js";
import { REPLAY_SCHEMA_VERSION, type ReplayManifest } from "../replay/schema.js";
import { REPLAY_DIFF_USAGE, parseReplayDiffArgs, runReplayDiffCli } from "./replay-diff.js";
import { runReplayCli } from "./replay-inspect.js";

function jsonl(records: readonly unknown[]): string {
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

function baseManifest(
  overrides: Partial<Omit<ReplayManifest, "eventsDigest">> = {},
): Omit<ReplayManifest, "eventsDigest"> {
  return {
    schemaVersion: REPLAY_SCHEMA_VERSION,
    sessionId: "sess-diff-cli",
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

describe("parseReplayDiffArgs", () => {
  it("parses baseline, candidate, and flags in any order", () => {
    expect(parseReplayDiffArgs(["a.browx", "b.browx"])).toEqual({
      ok: true,
      help: false,
      value: {
        baselinePath: "a.browx",
        candidatePath: "b.browx",
        json: false,
        failOnDivergence: false,
      },
    });
    expect(parseReplayDiffArgs(["--json", "a.browx", "--fail-on-divergence", "b.browx"])).toEqual({
      ok: true,
      help: false,
      value: {
        baselinePath: "a.browx",
        candidatePath: "b.browx",
        json: true,
        failOnDivergence: true,
      },
    });
  });

  it("recognizes --help and -h before -- and supports -- for dash-prefixed paths", () => {
    expect(parseReplayDiffArgs(["--help"])).toEqual({ ok: true, help: true });
    expect(parseReplayDiffArgs(["-h"])).toEqual({ ok: true, help: true });
    expect(parseReplayDiffArgs(["a.browx", "--help"])).toEqual({ ok: true, help: true });
    expect(parseReplayDiffArgs(["--json", "--", "-a.browx", "--help"])).toEqual({
      ok: true,
      help: false,
      value: {
        baselinePath: "-a.browx",
        candidatePath: "--help",
        json: true,
        failOnDivergence: false,
      },
    });
  });

  it("rejects missing or empty paths, unknown flags, and extra positional args", () => {
    expect(parseReplayDiffArgs([]).ok).toBe(false);
    expect(parseReplayDiffArgs(["only-one.browx"]).ok).toBe(false);
    expect(parseReplayDiffArgs(["", "b.browx"]).ok).toBe(false);
    expect(parseReplayDiffArgs(["a.browx", "   "]).ok).toBe(false);
    expect(parseReplayDiffArgs(["a.browx", "b.browx", "--bogus"]).ok).toBe(false);
    expect(parseReplayDiffArgs(["a.browx", "b.browx", "c.browx"]).ok).toBe(false);
  });
});

describe("browxai replay diff CLI", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "browxai-replay-diff-cli-"));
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

  it("prints diff usage and exits 0 for --help and -h", async () => {
    const h1 = await execReplay(["diff", "--help"]);
    expect(h1.code).toBe(0);
    expect(h1.stdout).toBe(REPLAY_DIFF_USAGE);
    expect(h1.stderr).toBe("");

    const h2 = await execReplay(["diff", "-h"]);
    expect(h2.code).toBe(0);
    expect(h2.stdout).toBe(REPLAY_DIFF_USAGE);

    const h3 = await execReplay(["--help", "diff"]);
    expect(h3.code).toBe(0);
    expect(h3.stdout).toBe(REPLAY_DIFF_USAGE);
  });

  it("exits 2 with usage on CLI usage errors", async () => {
    const missing = await execReplay(["diff"]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("missing <baseline.browx>");
    expect(missing.stderr).toContain(REPLAY_DIFF_USAGE);

    const oneArg = await execReplay(["diff", "a.browx"]);
    expect(oneArg.code).toBe(2);
    expect(oneArg.stderr).toContain("missing <candidate.browx>");

    const badFlag = await execReplay(["diff", "a.browx", "b.browx", "--nope"]);
    expect(badFlag.code).toBe(2);
    expect(badFlag.stderr).toContain('unknown flag "--nope"');
  });

  it("reports identical archives with exit 0 in human and JSON modes without leaking userAgent", async () => {
    const events = [
      { t: 10, type: "action/call", v: 1, payload: { tool: "click", args: { ref: "e1" } } },
      { t: 20, type: "action/result", v: 1, payload: { tool: "click", ok: true } },
    ];
    await writeSample("base.browx", events, { sessionId: "base-1" });
    await writeSample("cand.browx", events, { sessionId: "cand-1" });

    const human = await execReplay(["diff", "base.browx", "cand.browx", "--fail-on-divergence"]);
    expect(human.code).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("Result: deterministic=yes, identical=yes");
    expect(human.stdout).not.toContain("Sensitive-UA/1.0");

    const jsonRes = await execReplay([
      "diff",
      "base.browx",
      "cand.browx",
      "--json",
      "--fail-on-divergence",
    ]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    expect(jsonRes.stdout).not.toContain("Sensitive-UA/1.0");
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.deterministic).toBe(true);
    expect(parsed.identical).toBe(true);
    expect(parsed.metadataDiff).toEqual([]);
    expect(parsed.diff.divergences).toEqual([]);
  });

  it("reports divergent archives with exit 0 by default and exit 1 under --fail-on-divergence", async () => {
    await writeSample("base.browx", [
      { t: 10, type: "action/call", v: 1, payload: { tool: "verify_text", args: {} } },
      { t: 20, type: "assert/result", v: 1, payload: { tool: "verify_text", ok: true } },
    ]);
    await writeSample("cand.browx", [
      { t: 10, type: "action/call", v: 1, payload: { tool: "verify_text", args: {} } },
      { t: 20, type: "assert/result", v: 1, payload: { tool: "verify_text", ok: false } },
    ]);

    const ungated = await execReplay(["diff", "base.browx", "cand.browx"]);
    expect(ungated.code).toBe(0);
    expect(ungated.stderr).toBe("");
    expect(ungated.stdout).toContain("Result: deterministic=no, identical=no");
    expect(ungated.stdout).toContain("assert/assert-outcome");

    const gatedHuman = await execReplay([
      "diff",
      "base.browx",
      "cand.browx",
      "--fail-on-divergence",
    ]);
    expect(gatedHuman.code).toBe(1);
    expect(gatedHuman.stdout).toContain("Behavioral divergences (1):");
    expect(gatedHuman.stderr).toContain("Archives diverged");

    const gatedJson = await execReplay([
      "diff",
      "base.browx",
      "cand.browx",
      "--json",
      "--fail-on-divergence",
    ]);
    expect(gatedJson.code).toBe(1);
    const parsed = JSON.parse(gatedJson.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("divergence");
    expect(parsed.deterministic).toBe(false);
    expect(parsed.diff.summary.divergenceCount).toBe(1);
  });

  it("exits 1 on corrupt archives and tampered digests", async () => {
    await writeSample("good.browx", []);
    const corruptPath = join(dir, "corrupt.browx");
    writeFileSync(corruptPath, "not-a-zip");

    const corruptRes = await execReplay(["diff", "good.browx", "corrupt.browx", "--json"]);
    expect(corruptRes.code).toBe(1);
    const corruptParsed = JSON.parse(corruptRes.stdout);
    expect(corruptParsed).toMatchObject({ ok: false, code: "integrity-error", which: "candidate" });

    const tamperedManifest: ReplayManifest = {
      ...baseManifest(),
      eventsDigest: "0".repeat(64),
    };
    const tamperedZip = zipBuild([
      { name: MANIFEST_ENTRY, data: Buffer.from(JSON.stringify(tamperedManifest), "utf8") },
      {
        name: EVENTS_ENTRY,
        data: gzipSync(Buffer.from('{"t":1,"type":"action/call","v":1,"payload":{}}\n')),
        store: true,
      },
    ]);
    writeFileSync(join(dir, "tampered.browx"), tamperedZip);

    const tamperRes = await execReplay(["diff", "tampered.browx", "good.browx", "--json"]);
    expect(tamperRes.code).toBe(1);
    const tamperParsed = JSON.parse(tamperRes.stdout);
    expect(tamperParsed).toMatchObject({ ok: false, code: "integrity-error", which: "baseline" });
  });

  it("refuses symlinked archives and missing files with exit 1", async () => {
    const real = await writeSample("real.browx", []);
    const linkPath = join(dir, "link.browx");
    symlinkSync(real.path, linkPath);

    const linkBase = await execReplay(["diff", "link.browx", "real.browx", "--json"]);
    expect(linkBase.code).toBe(1);
    expect(JSON.parse(linkBase.stdout)).toMatchObject({
      ok: false,
      code: "read-error",
      which: "baseline",
    });
    expect(JSON.parse(linkBase.stdout).error).toContain("refusing to read symlink");

    const linkCand = await execReplay(["diff", "real.browx", "link.browx"]);
    expect(linkCand.code).toBe(1);
    expect(linkCand.stderr).toContain("candidate: refusing to read symlink");

    const directMissing = await runReplayDiffCli(["missing.browx", "real.browx", "--json"], {
      cwd: dir,
      stdout: () => undefined,
      stderr: () => undefined,
    });
    expect(directMissing).toBe(1);
  });

  it("dispatches leading flags before diff and still inspects a file named ./diff", async () => {
    await writeSample("base.browx", [
      { t: 10, type: "action/call", v: 1, payload: { tool: "verify_text", args: {} } },
      { t: 20, type: "assert/result", v: 1, payload: { tool: "verify_text", ok: true } },
    ]);
    await writeSample("cand.browx", [
      { t: 10, type: "action/call", v: 1, payload: { tool: "verify_text", args: {} } },
      { t: 20, type: "assert/result", v: 1, payload: { tool: "verify_text", ok: false } },
    ]);

    const leadingJson = await execReplay(["--json", "diff", "base.browx", "cand.browx"]);
    expect(leadingJson.code).toBe(0);
    expect(JSON.parse(leadingJson.stdout)).toMatchObject({ ok: true, deterministic: false });

    const leadingGate = await execReplay([
      "--fail-on-divergence",
      "diff",
      "base.browx",
      "cand.browx",
    ]);
    expect(leadingGate.code).toBe(1);
    expect(leadingGate.stderr).toContain("Archives diverged");

    const writtenDiff = await writeSample("diff.browx", []);
    const inspectNamed = await execReplay(["--json", "./diff.browx"]);
    expect(inspectNamed.code).toBe(0);
    expect(JSON.parse(inspectNamed.stdout).archive.path).toBe("./diff.browx");
    const inspectBare = await execReplay(["./diff"]);
    expect(inspectBare.code).toBe(1);
    expect(inspectBare.stderr).toContain("could not read");
    expect(writtenDiff.path).toContain("diff.browx");
  });
});
