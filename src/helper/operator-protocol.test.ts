import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:net";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_FRAME_BYTES,
  OPERATOR_PROTOCOL_VERSION,
  checkAnswer,
  checkOperatorSocket,
  handshakeProof,
  isInvalidRemember,
  proofMatches,
  takeOperatorEnv,
  type AnswerRules,
} from "./operator-protocol.js";
import { cut, dedupeKey, requestFrame } from "./operator-frames.js";
import {
  consumeOperatorChunk,
  encodeOperatorFrame,
  verifyWelcomeAndBuildAuth,
} from "./operator-channel-helpers.js";
import { abortReason } from "./abort-reason.js";
import { notificationPrompt, permissionPrompt } from "./operator-prompts.js";
import { openOperatorTransport } from "./operator-dial.js";

describe("takeOperatorEnv", () => {
  it.each([
    [
      "returns both values, trimmed, and removes them from the environment",
      {
        BROWX_OPERATOR_SOCKET: " /run/x/d.sock ",
        BROWX_OPERATOR_TOKEN: "t".repeat(32),
        KEEP: "1",
      },
      { socketPath: "/run/x/d.sock", token: "t".repeat(32) },
      { KEEP: "1" },
    ],
    [
      "treats blank values as unset and still removes them",
      { BROWX_OPERATOR_SOCKET: "  ", BROWX_OPERATOR_TOKEN: "" },
      { socketPath: undefined, token: undefined },
      {},
    ],
  ] as Array<[string, NodeJS.ProcessEnv, unknown, NodeJS.ProcessEnv]>)(
    "%s",
    (_label, env, taken, left) => {
      expect(takeOperatorEnv(env)).toEqual(taken);
      expect(env).toEqual(left);
    },
  );
});

describe.skipIf(process.platform === "win32")("checkOperatorSocket (POSIX)", () => {
  const cleanup: Array<() => void> = [];
  afterEach(() => {
    for (const c of cleanup.splice(0)) c();
  });

  function layout(opts: { dirMode?: number; sockMode?: number | null } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "bx-pc-"));
    chmodSync(dir, opts.dirMode ?? 0o700);
    const path = join(dir, "d.sock");
    let server: Server | undefined;
    const ready = (async () => {
      if (opts.sockMode === null) return;
      server = createServer();
      await new Promise<void>((r) => server!.listen(path, r));
      chmodSync(path, opts.sockMode ?? 0o600);
    })();
    cleanup.push(() => {
      server?.close();
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    });
    return { dir, path, ready };
  }

  it.each([
    ["accepts a 0600 socket in a 0700 directory", {}, { state: "ok" }],
    ["reports a missing socket as missing, not unsafe", { sockMode: null }, { state: "missing" }],
    [
      "refuses a directory that is not 0700",
      { dirMode: 0o750 },
      { state: "unsafe", reason: expect.stringContaining("0700") },
    ],
    [
      "refuses a socket that is not 0600",
      { sockMode: 0o660 },
      { state: "unsafe", reason: expect.stringContaining("0600") },
    ],
  ] as Array<[string, { dirMode?: number; sockMode?: number | null }, Record<string, unknown>]>)(
    "%s, and never puts the path in the result",
    async (_label, opts, expected) => {
      const l = layout(opts);
      await l.ready;
      const r = checkOperatorSocket(l.path);
      expect(r).toMatchObject(expected);
      expect(JSON.stringify(r)).not.toContain(l.dir);
    },
  );

  it("refuses a path that is not a socket", async () => {
    const l = layout({ sockMode: null });
    await l.ready;
    writeFileSync(l.path, "x", { mode: 0o600 });
    expect(checkOperatorSocket(l.path)).toMatchObject({ state: "unsafe" });
  });

  it("refuses a socket directory that is a symlink", async () => {
    const real = layout();
    await real.ready;
    const holder = mkdtempSync(join(tmpdir(), "bx-pc-"));
    cleanup.push(() => rmSync(holder, { recursive: true, force: true }));
    const link = join(holder, "link");
    symlinkSync(real.dir, link);
    expect(checkOperatorSocket(join(link, "d.sock"))).toMatchObject({ state: "unsafe" });
  });

  it.each([
    [
      "reports a missing directory as missing, so a restarting daemon can come back",
      join(tmpdir(), "bx-pc-nope-dir", "d.sock"),
      { state: "missing" },
    ],
    ["refuses a relative path", "d.sock", { state: "unsafe" }],
  ])("%s", (_label, path, expected) => {
    expect(checkOperatorSocket(path)).toMatchObject(expected);
  });
});

describe("checkOperatorSocket (Windows named pipes)", () => {
  it("validates Windows named pipes on win32 without leaking paths in unsafe reasons", () => {
    const valid = "\\\\.\\pipe\\browxai-operator-0123456789abcdef-0123456789abcdef0123456789abcdef";
    expect(checkOperatorSocket(valid, { platform: "win32" })).toEqual({ state: "ok" });

    for (const bad of [
      "C:\\temp\\op.sock",
      "\\\\server\\pipe\\browxai-operator",
      "\\\\.\\pipe\\",
      "\\\\.\\pipe\\a\\b",
      "\\\\.\\pipe\\..",
      "\\\\.\\pipe\\bad\x00name",
    ]) {
      const res = checkOperatorSocket(bad, { platform: "win32" });
      expect(res.state, bad).toBe("unsafe");
      expect(JSON.stringify(res)).not.toContain(bad);
    }
  });
});

describe("handshake proofs", () => {
  const token = "k".repeat(32);

  it("matches only the same token, role and nonces", () => {
    const p = handshakeProof(token, "daemon", "aa", "bb");
    expect(proofMatches(p, handshakeProof(token, "daemon", "aa", "bb"))).toBe(true);
    expect(proofMatches(p, handshakeProof("z".repeat(32), "daemon", "aa", "bb"))).toBe(false);
    expect(proofMatches(p, handshakeProof(token, "browxai", "aa", "bb"))).toBe(false);
    expect(proofMatches(p, handshakeProof(token, "daemon", "aa", "bc"))).toBe(false);
  });

  it("rejects non-strings, bad hex and wrong lengths without throwing", () => {
    const p = handshakeProof(token, "daemon", "aa", "bb");
    for (const bad of [
      undefined,
      null,
      5,
      {},
      "",
      "zz",
      p.slice(2),
      p + "00",
      p.toUpperCase(),
      ` ${p.slice(1)}`,
    ]) {
      expect(proofMatches(p, bad)).toBe(false);
    }
  });
});

describe("checkAnswer", () => {
  const approval: AnswerRules = {
    answers: ["approve", "deny"],
    grantable: "navigate_off_allowlist",
  };
  const plainApproval: AnswerRules = { answers: ["approve", "deny"] };
  const human = (humanKind: AnswerRules["humanKind"], choiceCount = 0): AnswerRules => ({
    answers: ["done", "abort"],
    humanKind,
    choiceCount,
  });

  const grant = { scope: "session", ttlSeconds: 60 };
  const invalid = { ok: false, code: "invalid-answer" };
  const noGrant = { ok: false, code: "grant-not-allowed" };

  it.each<[string, AnswerRules, Record<string, unknown>, Record<string, unknown>]>([
    ["approval accepts approve", approval, { decision: "approve" }, { ok: true }],
    ["approval accepts deny", approval, { decision: "deny" }, { ok: true }],
    ["approval refuses a human decision", approval, { decision: "done" }, invalid],
    ["approval refuses an unknown decision", approval, { decision: "yes" }, { ok: false }],
    ["approval refuses a missing decision", approval, {}, { ok: false }],
    ["approval refuses a value", approval, { decision: "approve", value: true }, { ok: false }],
    ["human accepts done", human("acknowledge"), { decision: "done" }, { ok: true }],
    ["human accepts abort", human("acknowledge"), { decision: "abort" }, { ok: true }],
    ["human refuses approve", human("acknowledge"), { decision: "approve" }, { ok: false }],
    [
      "acknowledge refuses a value",
      human("acknowledge"),
      { decision: "done", value: 1 },
      { ok: false },
    ],
    [
      "confirm takes a boolean",
      human("confirm"),
      { decision: "done", value: true },
      { ok: true, value: true },
    ],
    [
      "confirm refuses a string",
      human("confirm"),
      { decision: "done", value: "yes" },
      { ok: false },
    ],
    ["confirm needs a value", human("confirm"), { decision: "done" }, { ok: false }],
    [
      "choose takes an index in range",
      human("choose", 2),
      { decision: "done", value: 1 },
      { ok: true },
    ],
    [
      "choose refuses an index past the end",
      human("choose", 2),
      { decision: "done", value: 2 },
      { ok: false },
    ],
    [
      "choose refuses a fractional index",
      human("choose", 2),
      { decision: "done", value: 0.5 },
      { ok: false },
    ],
    ["input takes a string", human("input"), { decision: "done", value: "x" }, { ok: true }],
    ["input refuses a number", human("input"), { decision: "done", value: 3 }, { ok: false }],
    ["a grant on a deny is refused", approval, { decision: "deny", grant }, noGrant],
    [
      "a grant on a plain approval is refused",
      plainApproval,
      { decision: "approve", grant },
      noGrant,
    ],
    [
      "a grant on a human request is refused",
      human("acknowledge"),
      { decision: "done", grant },
      noGrant,
    ],
  ])("%s", (_label, rules, answer, expected) => {
    const got = checkAnswer(rules, answer);
    if (expected.ok === false && "code" in expected) expect(got).toEqual(expected);
    else expect(got).toMatchObject(expected);
  });

  it("parses a session or workspace grant on an approve of a grantable request", () => {
    for (const scope of ["session", "workspace"] as const) {
      expect(
        checkAnswer(approval, { decision: "approve", grant: { scope, ttlSeconds: 900 } }),
      ).toEqual({
        ok: true,
        decision: "approve",
        value: undefined,
        grant: { scope, ttlSeconds: 900 },
      });
    }
  });

  it("refuses a global grant, an unknown scope and a missing scope", () => {
    for (const scope of ["global", "*", "all", "", undefined, 1]) {
      expect(
        checkAnswer(approval, { decision: "approve", grant: { scope, ttlSeconds: 60 } }),
      ).toEqual({ ok: false, code: "invalid-answer" });
    }
  });

  it("refuses a grant with a bad ttl", () => {
    for (const ttlSeconds of [0, -1, 86_401, 1.5, "60", undefined, Infinity, NaN]) {
      expect(
        checkAnswer(approval, { decision: "approve", grant: { scope: "session", ttlSeconds } }),
      ).toEqual({ ok: false, code: "invalid-answer" });
    }
    expect(
      checkAnswer(approval, {
        decision: "approve",
        grant: { scope: "workspace", ttlSeconds: 86_400 },
      }),
    ).toMatchObject({ ok: true });
  });
});

describe("rememberable requests and remember answer validation (RFC 0025 section 3.6)", () => {
  const rememberableRules: AnswerRules = { answers: ["approve", "deny"], rememberable: true };
  const plainRules: AnswerRules = { answers: ["approve", "deny"] };

  it("requestFrame sets rememberable on frame and rules only when offered", () => {
    const offered = requestFrame(
      "req_rem",
      {
        session: "s",
        timeoutMs: 90_000,
        mask: (v) => v,
        prompt: {
          kind: "approval",
          scope: "native_desktop_app",
          tool: "open_session",
          summary: "open com.example.notes",
          app: "com.example.notes",
          rememberable: true,
        },
      },
      0,
    );
    expect(offered.frame.rememberable).toBe(true);
    expect(offered.rules.rememberable).toBe(true);
    expect(offered.frame.grantScopes).toBeUndefined();

    const notOffered = requestFrame(
      "req_plain",
      {
        session: "s",
        timeoutMs: 90_000,
        mask: (v) => v,
        prompt: {
          kind: "approval",
          scope: "native_desktop_app",
          tool: "open_session",
          summary: "open com.apple.Terminal",
          app: "com.apple.Terminal",
          category: "terminal",
        },
      },
      0,
    );
    expect(notOffered.frame.rememberable).toBeUndefined();
    expect(notOffered.rules.rememberable).toBeUndefined();
  });

  it("accepts approve with saved, failed, or omitted remember on a rememberable request", () => {
    expect(checkAnswer(rememberableRules, { decision: "approve", remember: "saved" })).toEqual({
      ok: true,
      decision: "approve",
      value: undefined,
      remember: "saved",
    });
    expect(checkAnswer(rememberableRules, { decision: "approve", remember: "failed" })).toEqual({
      ok: true,
      decision: "approve",
      value: undefined,
      remember: "failed",
    });
    expect(checkAnswer(rememberableRules, { decision: "approve" })).toEqual({
      ok: true,
      decision: "approve",
      value: undefined,
    });
  });

  it("rejects remember on a deny, on a non-rememberable request, and on unknown values", () => {
    // On a deny
    expect(checkAnswer(rememberableRules, { decision: "deny", remember: "saved" })).toEqual({
      ok: false,
      code: "invalid-answer",
    });
    expect(checkAnswer(rememberableRules, { decision: "deny", remember: "failed" })).toEqual({
      ok: false,
      code: "invalid-answer",
    });
    // On a request that did not offer rememberable
    expect(checkAnswer(plainRules, { decision: "approve", remember: "saved" })).toEqual({
      ok: false,
      code: "invalid-answer",
    });
    expect(checkAnswer(plainRules, { decision: "approve", remember: "failed" })).toEqual({
      ok: false,
      code: "invalid-answer",
    });
    // On values outside "saved" | "failed"
    for (const bad of ["yes", "always", "", true, false, null, 1, {}]) {
      expect(checkAnswer(rememberableRules, { decision: "approve", remember: bad })).toEqual({
        ok: false,
        code: "invalid-answer",
      });
    }
  });

  it("isInvalidRemember isolates remember failures from grant/value/decision errors", () => {
    const bothRules: AnswerRules = {
      answers: ["approve", "deny"],
      grantable: "navigate_off_allowlist",
      rememberable: true,
    };
    expect(isInvalidRemember(rememberableRules, { decision: "approve", remember: "bogus" })).toBe(
      true,
    );
    expect(isInvalidRemember(rememberableRules, { decision: "deny", remember: "saved" })).toBe(
      true,
    );
    expect(isInvalidRemember(plainRules, { decision: "approve", remember: "saved" })).toBe(true);
    // Valid remember paired with invalid grant or grant-not-allowed must NOT trigger deny.
    expect(
      isInvalidRemember(bothRules, {
        decision: "approve",
        remember: "saved",
        grant: { scope: "global", ttlSeconds: 60 },
      }),
    ).toBe(false);
    expect(
      isInvalidRemember(rememberableRules, {
        decision: "approve",
        remember: "saved",
        grant: { scope: "session", ttlSeconds: 60 },
      }),
    ).toBe(false);
    // Invalid value or unknown decision paired with remember must NOT trigger deny.
    expect(
      isInvalidRemember(rememberableRules, {
        decision: "approve",
        value: true,
        remember: "bogus",
      }),
    ).toBe(false);
    expect(isInvalidRemember(rememberableRules, { decision: "done", remember: "bogus" })).toBe(
      false,
    );
  });

  it("normalizes -0 to +0 for choose answers", () => {
    const got = checkAnswer(
      { answers: ["done", "abort"], humanKind: "choose", choiceCount: 2 },
      {
        decision: "done",
        value: -0,
      },
    );
    expect(got.ok).toBe(true);
    if (got.ok) expect(Object.is(got.value, 0)).toBe(true);
  });
});

describe("hardened framing, prompts, dedupe, abortReason, and dial teardown", () => {
  it("cut() never splits UTF-16 surrogate pairs", () => {
    const s = "ab😀cd"; // indices: 0='a', 1='b', 2..3='😀', 4='c', 5='d'
    const res = cut(s, 4); // end would be 3 (inside surrogate pair), must step back to 2
    expect(res).toBe("ab…");
    expect(res).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it("dedupeKey() hashes un-truncated session and summary identity", () => {
    const mkAsk = (session: string, summary: string) => ({
      session,
      timeoutMs: 1_000,
      mask: <T>(v: T): T => v,
      prompt: {
        kind: "approval" as const,
        scope: "notification",
        tool: "notification_construct",
        summary,
      },
    });
    const prefix = "a".repeat(1_200);
    const a1 = mkAsk("s", `${prefix}-one`);
    const a2 = mkAsk("s", `${prefix}-two`);
    const f1 = requestFrame("r1", a1, 0).frame;
    const f2 = requestFrame("r2", a2, 0).frame;
    expect(f1.summary).toBe(f2.summary);
    const k1 = dedupeKey("page", f1, a1);
    const k2 = dedupeKey("page", f2, a2);
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(k2).toMatch(/^[0-9a-f]{64}$/);
    expect(k1).not.toBe(k2);

    const sPrefix = "s".repeat(200);
    const sa1 = mkAsk(`${sPrefix}-1`, "same");
    const sa2 = mkAsk(`${sPrefix}-2`, "same");
    expect(dedupeKey("page", requestFrame("r1", sa1, 0).frame, sa1)).not.toBe(
      dedupeKey("page", requestFrame("r2", sa2, 0).frame, sa2),
    );
    expect(dedupeKey("hook", f1, a1)).toBeNull();
    expect(dedupeKey("human", f1, a1)).toBeNull();
  });

  it("requestFrame() replaces lone surrogates in every text field and keeps whole pairs", () => {
    const mask = <T>(v: T): T => v;
    const human = requestFrame(
      "req_h",
      {
        session: "s\ud83d",
        timeoutMs: 1_000,
        mask,
        prompt: {
          kind: "human",
          humanKind: "choose",
          prompt: "pick \ud83d or 😀",
          choices: ["a\ude00", "😀"],
        },
      },
      0,
    ).frame;
    expect(human.session).toBe("s\ufffd");
    expect(human.prompt).toBe("pick \ufffd or 😀");
    expect(human.choices).toEqual(["a\ufffd", "😀"]);
    const approval = requestFrame(
      "req_a",
      {
        session: "s",
        timeoutMs: 1_000,
        mask,
        prompt: {
          kind: "approval",
          scope: "native_secret_type",
          tool: "fill",
          summary: "x\udc00y",
        },
      },
      0,
    ).frame;
    expect(approval.summary).toBe("x\ufffdy");
  });

  it("requestFrame() guards non-finite/non-positive timeoutMs and expiryDays", () => {
    const { frame } = requestFrame(
      "req_guard",
      {
        session: "s",
        timeoutMs: Number.NaN,
        mask: (v) => v,
        prompt: {
          kind: "approval",
          scope: "native_desktop_app",
          tool: "open_session",
          summary: "open app",
          rememberable: true,
          expiryDays: Number.POSITIVE_INFINITY,
        },
      },
      1_000,
    );
    expect(frame.expiresAt).toBe(1_000);
    expect(frame.expiryDays).toBeUndefined();
  });

  it("abortReason() strips invisible/bidi/tag controls and keeps surrogates intact", () => {
    const injected =
      "ok\u00ad\u061c\u200b\u200c\u200d\u200e\u200f\u202e\u2060\u2064\u2066\u2069\ufeff\u{e0041}\u{e007f}go";
    expect(abortReason(injected)).toBe("ok go");
    const longEmoji = "a".repeat(199) + "😀b";
    const cutReason = abortReason(longEmoji);
    expect(cutReason.length).toBeLessThanOrEqual(200);
    expect(cutReason).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(abortReason("a".repeat(199) + " b")).toBe("a".repeat(199));
  });

  it("permissionPrompt and notificationPrompt preserve long origins, suffixes, and strip controls", () => {
    const origin220 = `https://${"sub.".repeat(50)}example.com:8443`;
    expect(origin220.length).toBeGreaterThan(200);
    expect(origin220.length).toBeLessThan(300);
    expect(permissionPrompt("camera", origin220)).toMatchObject({
      summary: `grant ${origin220} the camera permission`,
    });
    expect(notificationPrompt({ title: "Hi", origin: origin220 })).toMatchObject({
      summary: `from ${origin220}, show a notification titled "Hi"`,
    });

    const origin340 = `https://${"x".repeat(320)}.example.net:9443`;
    const pLong = permissionPrompt("mic", origin340);
    expect(pLong.kind === "approval" && pLong.summary).toContain("…");
    expect(pLong.kind === "approval" && pLong.summary).toContain(".example.net:9443");
    const nLong = notificationPrompt({ title: "t\u202e\u{e0058}x", origin: origin340 });
    expect(nLong.kind === "approval" && nLong.summary).toContain(".example.net:9443");
    expect(nLong.kind === "approval" && nLong.summary).not.toContain("\u202e");
    expect(nLong.kind === "approval" && nLong.summary).not.toContain("\u{e0058}");

    expect(permissionPrompt("camera", "")).toMatchObject({
      summary: "grant the page the camera permission",
    });
    expect(notificationPrompt({ title: "Hi", origin: "" })).toMatchObject({
      summary: 'from the page, show a notification titled "Hi"',
    });
  });

  it("consumeOperatorChunk enforces UTF-8 byte limits and multi-line cursor parsing", () => {
    const state = { buf: "" };
    const lines: string[] = [];
    // 22_000 * 3 bytes = 66_000 bytes > 65_536 even though string length is 22_000.
    const multiByte = "中".repeat(22_000);
    expect(
      consumeOperatorChunk(state, multiByte, (l) => {
        lines.push(l);
        return true;
      }),
    ).toBe("overflow");
    expect(state.buf).toBe("");
    expect(lines).toEqual([]);

    const state2 = { buf: "a" };
    expect(
      consumeOperatorChunk(state2, `b\ncd\ne`, (l) => {
        lines.push(l);
        return true;
      }),
    ).toBe("ok");
    expect(lines).toEqual(["ab", "cd"]);
    expect(state2.buf).toBe("e");
  });

  it("encodeOperatorFrame locks protocol version and accounts for trailing newline", () => {
    const wire = encodeOperatorFrame({ v: 99, type: "ping" });
    expect(wire).not.toBeNull();
    expect(JSON.parse(wire!)).toEqual({ v: OPERATOR_PROTOCOL_VERSION, type: "ping" });
    const overhead = Buffer.byteLength(
      JSON.stringify({ v: OPERATOR_PROTOCOL_VERSION, x: "" }),
      "utf8",
    );
    const exactMax = "a".repeat(MAX_FRAME_BYTES - overhead - 1);
    expect(encodeOperatorFrame({ x: exactMax })).not.toBeNull();
    expect(encodeOperatorFrame({ x: exactMax + "a" })).toBeNull();
  });

  it("verifyWelcomeAndBuildAuth rejects empty and control-char nonces", () => {
    const token = "t".repeat(32);
    for (const nonce of ["", "abc\ndef", "abc\x00def", "abc\x7fdef"]) {
      expect(verifyWelcomeAndBuildAuth(token, "aa", { type: "welcome", nonce })).toEqual({
        kind: "malformed",
      });
    }
  });

  it.skipIf(process.platform === "win32")(
    "openOperatorTransport destroys a stream safely without throwing when closed mid-dial",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "bx-dial-"));
      chmodSync(dir, 0o700);
      const sockPath = join(dir, "d.sock");
      const srv = createServer();
      await new Promise<void>((r) => srv.listen(sockPath, r));
      chmodSync(sockPath, 0o600);
      let connected = false;
      let failed = false;
      try {
        openOperatorTransport(sockPath, undefined, {
          isClosed: () => true,
          onConnected: () => {
            connected = true;
          },
          onDialFailed: () => {
            failed = true;
          },
        });
        await new Promise((r) => setTimeout(r, 40));
        expect(connected).toBe(false);
        expect(failed).toBe(false);
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
