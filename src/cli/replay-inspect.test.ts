import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AssetStore,
  EVENTS_ENTRY,
  MANIFEST_ENTRY,
  sha256,
  writeArtifact,
  zipBuild,
} from "../replay/artifact.js";
import { REPLAY_SCHEMA_VERSION, type ReplayManifest } from "../replay/schema.js";
import { REPLAY_USAGE, parseReplayArgs, runReplayCli } from "./replay-inspect.js";

function jsonl(records: readonly unknown[]): string {
  return records.map((r) => (typeof r === "string" ? r : JSON.stringify(r))).join("\n") + "\n";
}

function baseManifest(
  overrides: Partial<Omit<ReplayManifest, "eventsDigest">> = {},
): Omit<ReplayManifest, "eventsDigest"> {
  return {
    schemaVersion: REPLAY_SCHEMA_VERSION,
    sessionId: "sess-replay-1",
    clockOrigin: 1700000000000,
    tier: "replay",
    browxaiVersion: "0.26.0",
    engine: "chromium",
    viewport: { width: 1280, height: 720 },
    userAgent: "Sensitive-UA/1.0 Should-Not-Leak",
    counts: {},
    ...overrides,
  };
}

describe("parseReplayArgs", () => {
  it("parses positional archive path and flags in any order", () => {
    expect(parseReplayArgs(["session.browx"])).toEqual({
      ok: true,
      help: false,
      value: { archivePath: "session.browx", json: false, requireReexecutable: false },
    });

    expect(parseReplayArgs(["--json", "--require-reexecutable", "dir/a.browx"])).toEqual({
      ok: true,
      help: false,
      value: { archivePath: "dir/a.browx", json: true, requireReexecutable: true },
    });

    expect(parseReplayArgs(["a.browx", "--require-reexecutable"])).toEqual({
      ok: true,
      help: false,
      value: { archivePath: "a.browx", json: false, requireReexecutable: true },
    });
  });

  it("recognizes --help and -h before -- and supports -- for dash-prefixed paths", () => {
    expect(parseReplayArgs(["--help"])).toEqual({ ok: true, help: true });
    expect(parseReplayArgs(["-h"])).toEqual({ ok: true, help: true });
    expect(parseReplayArgs(["session.browx", "--help"])).toEqual({ ok: true, help: true });
    expect(parseReplayArgs(["--json", "-h"])).toEqual({ ok: true, help: true });
    expect(parseReplayArgs(["--json", "--", "-a.browx"])).toEqual({
      ok: true,
      help: false,
      value: { archivePath: "-a.browx", json: true, requireReexecutable: false },
    });
    expect(parseReplayArgs(["--", "--help"])).toEqual({
      ok: true,
      help: false,
      value: { archivePath: "--help", json: false, requireReexecutable: false },
    });
  });

  it("rejects missing or empty archive path, unknown flags, and extra positional args", () => {
    expect(parseReplayArgs([]).ok).toBe(false);
    expect(parseReplayArgs(["--json"]).ok).toBe(false);
    expect(parseReplayArgs([""]).ok).toBe(false);
    expect(parseReplayArgs(["--", "   "]).ok).toBe(false);
    expect(parseReplayArgs(["a.browx", "--bogus"]).ok).toBe(false);
    expect(parseReplayArgs(["a.browx", "b.browx"]).ok).toBe(false);
  });
});

describe("runReplayCli", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "browxai-replay-cli-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function execCli(rest: string[]) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runReplayCli(rest, {
      cwd: dir,
      stdout: (c) => out.push(c),
      stderr: (c) => err.push(c),
    });
    return { code, stdout: out.join(""), stderr: err.join("") };
  }

  it("prints usage and exits 0 for --help and -h", async () => {
    const helpRes = await execCli(["--help"]);
    expect(helpRes.code).toBe(0);
    expect(helpRes.stdout).toBe(REPLAY_USAGE);
    expect(helpRes.stderr).toBe("");

    const shortRes = await execCli(["-h"]);
    expect(shortRes.code).toBe(0);
    expect(shortRes.stdout).toBe(REPLAY_USAGE);
  });

  it("exits 2 with usage on CLI usage errors", async () => {
    const missing = await execCli([]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain("missing <archive.browx>");
    expect(missing.stderr).toContain(REPLAY_USAGE);

    const badFlag = await execCli(["a.browx", "--nope"]);
    expect(badFlag.code).toBe(2);
    expect(badFlag.stderr).toContain('unknown flag "--nope"');
    expect(badFlag.stderr).toContain(REPLAY_USAGE);

    const extra = await execCli(["a.browx", "b.browx"]);
    expect(extra.code).toBe(2);
    expect(extra.stderr).toContain("unexpected extra argument");
  });

  it("inspects a replay-tier archive and fails --require-reexecutable cleanly", async () => {
    const eventsText = jsonl([
      {
        t: 10,
        type: "action/call",
        v: 1,
        payload: { tool: "navigate", args: { url: "https://example.com" } },
      },
      { t: 25, type: "action/result", v: 1, payload: { tool: "navigate", ok: true } },
      { t: 30, type: "console/message", v: 1, payload: { type: "info", text: "loaded" } },
    ]);
    const written = await writeArtifact({
      workspaceRoot: dir,
      path: "replay-tier.browx",
      manifest: baseManifest({ tier: "replay" }),
      events: eventsText,
    });

    const human = await execCli(["replay-tier.browx"]);
    expect(human.code).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("Archive: replay-tier.browx (integrity verified)");
    expect(human.stdout).toContain("Tier: replay | Engine: chromium");
    expect(human.stdout).toContain("Viewport: 1280x720");
    expect(human.stdout).toContain(`Events digest: ${written.eventsDigest}`);
    expect(human.stdout).toContain("Re-execution readiness: not ready");
    expect(human.stdout).toContain('tier "reexecutable" is required');
    expect(human.stdout).not.toContain("Sensitive-UA/1.0");

    const jsonRes = await execCli(["replay-tier.browx", "--json"]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stdout).not.toContain("Sensitive-UA/1.0");
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.archive.integrityVerified).toBe(true);
    expect(parsed.archive.eventsDigest).toBe(written.eventsDigest);
    expect(parsed.archive.tier).toBe("replay");
    expect(parsed.archive.userAgent).toBeUndefined();
    expect(parsed.readiness.ready).toBe(false);
    expect(parsed.readiness.blockingReasons.length).toBeGreaterThan(0);
    expect(parsed.summary.actions).toEqual({ total: 1, ok: 1, failed: 0, withRedactedArgs: 0 });

    const reqHuman = await execCli(["replay-tier.browx", "--require-reexecutable"]);
    expect(reqHuman.code).toBe(1);
    expect(reqHuman.stdout).toContain("Re-execution readiness: not ready");
    expect(reqHuman.stderr).toContain('tier "reexecutable" is required');

    const reqJson = await execCli(["replay-tier.browx", "--json", "--require-reexecutable"]);
    expect(reqJson.code).toBe(1);
    const reqParsed = JSON.parse(reqJson.stdout);
    expect(reqParsed.ok).toBe(false);
    expect(reqParsed.code).toBe("not-reexecutable");
    expect(reqParsed.requireReexecutable).toBe(true);
    expect(reqParsed.readiness.ready).toBe(false);
  });

  it("inspects a reexecutable-tier archive with assets, redacted/missing bodies, WS, console, malformed lines, and truncation", async () => {
    const assets = new AssetStore();
    const htmlDigest = assets.add("<html><body>ok</body></html>");

    const eventsText = jsonl([
      {
        t: 5,
        type: "net/request",
        v: 1,
        payload: { requestId: "r1", request: { method: "GET", url: "https://example.com/" } },
      },
      {
        t: 10,
        type: "net/response",
        v: 1,
        payload: { requestId: "r1", response: { status: 200, headers: {} }, bodyAsset: htmlDigest },
      },
      {
        t: 15,
        type: "net/request",
        v: 1,
        payload: {
          requestId: "r2",
          request: { method: "GET", url: "https://example.com/api/inline" },
        },
      },
      {
        t: 20,
        type: "net/response",
        v: 1,
        payload: { requestId: "r2", response: { status: 200, headers: {} }, body: '{"ok":true}' },
      },
      {
        t: 25,
        type: "net/request",
        v: 1,
        payload: {
          requestId: "r3",
          request: { method: "POST", url: "https://example.com/api/secret" },
        },
      },
      {
        t: 30,
        type: "net/response",
        v: 1,
        payload: {
          requestId: "r3",
          response: { status: 200, headers: {} },
          body: { redacted: true, reason: "body-rule" },
        },
      },
      {
        t: 35,
        type: "net/request",
        v: 1,
        payload: {
          requestId: "r4",
          request: { method: "GET", url: "https://example.com/api/missing" },
        },
      },
      {
        t: 40,
        type: "net/response",
        v: 1,
        payload: { requestId: "r4", response: { status: 200, headers: {} } },
      },
      {
        t: 45,
        type: "action/call",
        v: 1,
        payload: { tool: "fill", args: { ref: "e1", value: { redacted: true, reason: "secret" } } },
      },
      { t: 50, type: "action/result", v: 1, payload: { tool: "fill", ok: true } },
      { t: 55, type: "action/call", v: 1, payload: { tool: "verify_text", args: { text: "ok" } } },
      {
        t: 60,
        type: "assert/result",
        v: 1,
        payload: { tool: "verify_text", ok: true, expected: "ok", actual: "ok" },
      },
      { t: 65, type: "ws/open", v: 1, payload: { url: "wss://example.com/live" } },
      { t: 70, type: "ws/frame", v: 1, payload: { url: "wss://example.com/live", dir: "recv" } },
      { t: 75, type: "ws/close", v: 1, payload: { url: "wss://example.com/live" } },
      { t: 80, type: "console/message", v: 1, payload: { type: "error", text: "boom" } },
      { t: 85, type: "console/message", v: 1, payload: { type: "warning", text: "careful" } },
      { t: 90, type: "page/error", v: 1, payload: { text: "ReferenceError" } },
      "{not-valid-json-line",
    ]);

    const written = await writeArtifact({
      workspaceRoot: dir,
      path: "reexec.browx",
      manifest: baseManifest({
        sessionId: "sess-reexec-9",
        tier: "reexecutable",
        truncated: { at: 95, reason: "event-cap", droppedEvents: 3 },
      }),
      events: eventsText,
      assets,
      screenshots: [new Uint8Array([0x52, 0x49, 0x46, 0x46])],
      video: new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]),
    });

    const jsonRes = await execCli([written.path, "--json", "--require-reexecutable"]);
    expect(jsonRes.code).toBe(0);
    expect(jsonRes.stderr).toBe("");
    expect(jsonRes.stdout).not.toContain("Sensitive-UA/1.0");
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.archive.sessionId).toBe("sess-reexec-9");
    expect(parsed.archive.tier).toBe("reexecutable");
    expect(parsed.archive.truncated).toEqual({ at: 95, reason: "event-cap", droppedEvents: 3 });
    expect(parsed.events.total).toBe(18);
    expect(parsed.events.malformed).toBe(1);
    expect(parsed.events.assets).toBe(1);
    expect(parsed.events.screenshots).toBe(1);
    expect(parsed.events.hasVideo).toBe(true);
    expect(parsed.readiness.ready).toBe(true);
    expect(parsed.readiness.blockingReasons).toEqual([]);
    expect(parsed.readiness.warnings.length).toBeGreaterThan(0);
    expect(parsed.readiness.caveats.length).toBeGreaterThan(0);
    expect(parsed.summary.actions).toEqual({ total: 1, ok: 1, failed: 0, withRedactedArgs: 1 });
    expect(parsed.summary.assertions).toEqual({ total: 1, ok: 1, failed: 0 });
    expect(parsed.summary.network).toMatchObject({
      totalRequests: 4,
      responses: 4,
      inlineBodies: 1,
      assetBodies: 1,
      redactedBodies: 1,
      missingBodies: 1,
      missingAssets: 0,
    });
    expect(parsed.summary.websockets).toEqual({
      openCount: 1,
      frameCount: 1,
      sentFrames: 0,
      recvFrames: 1,
      sseFrames: 0,
      closeCount: 1,
    });
    expect(parsed.summary.console).toMatchObject({ total: 2, errors: 1, warnings: 1 });
    expect(parsed.summary.pageErrors).toBe(1);

    const human = await execCli([written.path, "--require-reexecutable"]);
    expect(human.code).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain("Re-execution readiness: ready");
    expect(human.stdout).toContain("Truncated: event-cap at t=95ms (3 dropped)");
    expect(human.stdout).toContain("Bodies: inline=1, asset=1, redacted=1, missing=1");
  });

  it("exits 1 on tampered eventsDigest and corrupt archives", async () => {
    const tamperedManifest: ReplayManifest = {
      ...baseManifest({ tier: "reexecutable" }),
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
    const tamperedPath = join(dir, "tampered.browx");
    writeFileSync(tamperedPath, tamperedZip);

    const tamperJson = await execCli([tamperedPath, "--json"]);
    expect(tamperJson.code).toBe(1);
    const tamperParsed = JSON.parse(tamperJson.stdout);
    expect(tamperParsed.ok).toBe(false);
    expect(tamperParsed.code).toBe("integrity-error");
    expect(tamperParsed.error).toContain("digest mismatch");

    const tamperHuman = await execCli([tamperedPath]);
    expect(tamperHuman.code).toBe(1);
    expect(tamperHuman.stderr).toContain("digest mismatch");

    const corruptPath = join(dir, "corrupt.browx");
    writeFileSync(corruptPath, "not-a-zip-archive");
    const corruptRes = await execCli([corruptPath, "--json"]);
    expect(corruptRes.code).toBe(1);
    expect(JSON.parse(corruptRes.stdout).code).toBe("integrity-error");
  });

  it("exits 1 on missing file and refuses symlinked archives", async () => {
    const missing = await execCli(["does-not-exist.browx"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("could not read");

    const missingJson = await execCli(["does-not-exist.browx", "--json"]);
    expect(missingJson.code).toBe(1);
    expect(JSON.parse(missingJson.stdout)).toMatchObject({ ok: false, code: "read-error" });

    const target = await writeArtifact({
      workspaceRoot: dir,
      path: "real.browx",
      manifest: baseManifest({ tier: "reexecutable" }),
      events: "",
    });
    const linkPath = join(dir, "link.browx");
    symlinkSync(target.path, linkPath);

    const linkRes = await execCli([linkPath, "--json"]);
    expect(linkRes.code).toBe(1);
    const linkParsed = JSON.parse(linkRes.stdout);
    expect(linkParsed.ok).toBe(false);
    expect(linkParsed.code).toBe("read-error");
    expect(linkParsed.error).toContain("refusing to read symlink");
  });

  it("handles prototype-colliding event types like toString and __proto__ safely", async () => {
    const eventsText = jsonl([
      { t: 1, type: "toString", v: 1, payload: {} },
      { t: 2, type: "toString", v: 1, payload: {} },
      { t: 3, type: "__proto__", v: 1, payload: {} },
      { t: 4, type: "constructor", v: 1, payload: {} },
    ]);
    const written = await writeArtifact({
      workspaceRoot: dir,
      path: "proto-keys.browx",
      manifest: baseManifest({ tier: "reexecutable" }),
      events: eventsText,
    });

    const jsonRes = await execCli([written.path, "--json"]);
    expect(jsonRes.code).toBe(0);
    const parsed = JSON.parse(jsonRes.stdout);
    expect(parsed.events.byType.toString).toBe(2);
    expect(parsed.events.byType.constructor).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(parsed.events.byType, "__proto__")).toBe(true);
    expect(parsed.events.byType["__proto__"]).toBe(1);

    const human = await execCli([written.path]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain("__proto__=1");
    expect(human.stdout).toContain("toString=2");
    expect(human.stdout).toContain("constructor=1");
  });

  it("rejects crafted manifests with malformed viewport or truncated fields as integrity-error", async () => {
    const eventsBytes = Buffer.from("", "utf8");
    const digest = sha256(eventsBytes);
    const cases = [
      { name: "bad-viewport.browx", extra: { viewport: "bad" } },
      { name: "bad-truncated.browx", extra: { truncated: "bad" } },
      {
        name: "bad-trunc-reason.browx",
        extra: { truncated: { reason: "unknown", at: 1, droppedEvents: 0 } },
      },
    ];
    for (const c of cases) {
      const manifestObj = {
        ...baseManifest({ tier: "reexecutable" }),
        eventsDigest: digest,
        ...c.extra,
      };
      const zip = zipBuild([
        { name: MANIFEST_ENTRY, data: Buffer.from(JSON.stringify(manifestObj), "utf8") },
        { name: EVENTS_ENTRY, data: gzipSync(eventsBytes), store: true },
      ]);
      const p = join(dir, c.name);
      writeFileSync(p, zip);
      const res = await execCli([p, "--json"]);
      expect(res.code).toBe(1);
      const parsed = JSON.parse(res.stdout);
      expect(parsed.ok).toBe(false);
      expect(parsed.code).toBe("integrity-error");
    }
  });

  it("classifies out-of-range corrupt zip offsets (RangeError) as integrity-error", async () => {
    const badEocd = Buffer.alloc(22);
    badEocd.writeUInt32LE(0x06054b50, 0);
    badEocd.writeUInt16LE(1, 10);
    badEocd.writeUInt32LE(0x7fffffff, 16);
    const badZipPath = join(dir, "oob-offset.browx");
    writeFileSync(badZipPath, badEocd);

    const res = await execCli([badZipPath, "--json"]);
    expect(res.code).toBe(1);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe("integrity-error");
  });
});
