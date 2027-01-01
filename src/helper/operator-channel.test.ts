import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OPERATOR_DOWNGRADED,
  openOperatorChannel,
  operatorChannelWanted,
  operatorCombinationWarnings,
  type OperatorAsk,
  type OperatorChannel,
} from "./operator-channel.js";
import { startFakeDaemon, type FakeDaemon } from "./__fixtures__/operator-daemon.js";
import { resolveCapabilities } from "../util/capabilities.js";
import { notificationPrompt } from "./operator-prompts.js";
import "../tools/tool-metadata.js";

const ON = resolveCapabilities({
  BROWX_CAPABILITIES: "read,navigation,action,human,operator-channel",
});
const OFF = resolveCapabilities({});

const identity = <T>(v: T): T => v;

function approvalAsk(over: Partial<OperatorAsk> = {}): OperatorAsk {
  return {
    session: "default",
    timeoutMs: 5_000,
    mask: identity,
    prompt: {
      kind: "approval",
      scope: "navigate_off_allowlist",
      tool: "navigate",
      summary: "navigate to https://pay.example.net/checkout (off the allowed-origins list)",
      grantable: "navigate_off_allowlist",
    },
    ...over,
  };
}

function humanAsk(
  humanKind: "acknowledge" | "confirm" | "choose" | "input",
  extra: { choices?: string[] } = {},
): OperatorAsk {
  return {
    session: "default",
    timeoutMs: 5_000,
    mask: identity,
    prompt: { kind: "human", humanKind, prompt: "Which account?", ...extra },
  };
}

let daemon: FakeDaemon;
let channel: OperatorChannel | null = null;
const logged: string[] = [];

function open(d: FakeDaemon = daemon): OperatorChannel {
  channel = openOperatorChannel(ON, {
    BROWX_OPERATOR_SOCKET: d.socketPath,
    BROWX_OPERATOR_TOKEN: d.token,
  });
  if (!channel) throw new Error("the channel did not open");
  return channel;
}

async function until(cond: () => boolean, ms = 3_000): Promise<void> {
  await vi.waitFor(
    () => {
      if (!cond()) throw new Error("condition not met in time");
    },
    { timeout: ms, interval: 10 },
  );
}

beforeEach(async () => {
  logged.length = 0;
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    logged.push(String(chunk));
    return true;
  });
  daemon = await startFakeDaemon();
});

afterEach(async () => {
  channel?.close();
  channel = null;
  await daemon.close();
  vi.restoreAllMocks();
});

describe("openOperatorChannel — the gate", () => {
  it("opens nothing with the capability off, removes the variables, and warns by name", async () => {
    const env: NodeJS.ProcessEnv = {
      BROWX_OPERATOR_SOCKET: daemon.socketPath,
      BROWX_OPERATOR_TOKEN: daemon.token,
    };
    expect(openOperatorChannel(OFF, env)).toBeNull();
    expect(env.BROWX_OPERATOR_SOCKET).toBeUndefined();
    expect(env.BROWX_OPERATOR_TOKEN).toBeUndefined();
    // Negative window: confirm no background socket connection opens within 150 ms with the capability off.
    await new Promise((r) => setTimeout(r, 150));
    expect(daemon.connections).toBe(0);
    const out = logged.join("");
    expect(out).toContain("operator-channel capability is off");
    expect(out).not.toContain(daemon.socketPath);
    expect(out).not.toContain(daemon.token);
  });

  it("refuses to start when a variable is missing, naming the variable and not a value", async () => {
    for (const env of [
      { BROWX_OPERATOR_SOCKET: daemon.socketPath },
      { BROWX_OPERATOR_TOKEN: daemon.token },
      {},
    ]) {
      expect(() => openOperatorChannel(ON, { ...env })).toThrow(
        /BROWX_OPERATOR_SOCKET and BROWX_OPERATOR_TOKEN must both be set/,
      );
    }
    // Negative window: confirm no background socket connection opens within 150 ms after rejecting missing env vars.
    await new Promise((r) => setTimeout(r, 150));
    expect(daemon.connections).toBe(0);
  });

  it.each<[string, () => { socket: string; token: string }, RegExp]>([
    [
      "refuses to start on a directory that is not 0700, without naming it",
      () => {
        chmodSync(daemon.dir, 0o750);
        return { socket: daemon.socketPath, token: daemon.token };
      },
      /refusing to start the channel/,
    ],
    [
      "refuses to start on a socket that is not 0600",
      () => {
        chmodSync(daemon.socketPath, 0o666);
        return { socket: daemon.socketPath, token: daemon.token };
      },
      /refusing to start the channel.*0600/,
    ],
    [
      "refuses a short token, without echoing it",
      () => ({ socket: daemon.socketPath, token: "short" }),
      /shorter than/,
    ],
  ])("%s", (_label, unsafe, expected) => {
    const env = unsafe();
    let message = "";
    try {
      openOperatorChannel(ON, {
        BROWX_OPERATOR_SOCKET: env.socket,
        BROWX_OPERATOR_TOKEN: env.token,
      });
    } catch (e) {
      message = (e as Error).message;
    }
    chmodSync(daemon.dir, 0o700);
    expect(message).toMatch(expected);
    expect(message).not.toContain(daemon.dir);
    expect(message).not.toContain(env.token + "\n");
    expect(message).not.toContain(daemon.token);
    expect(daemon.connections).toBe(0);
  });
});

describe("openOperatorChannel: the start-time ceiling decides", () => {
  const WITH_CHANNEL = ["read", "navigation", "action", "human", "operator-channel"];
  const WITHOUT_CHANNEL = ["read", "navigation", "action", "human"];
  const handedOver = (): NodeJS.ProcessEnv => ({
    BROWX_OPERATOR_SOCKET: daemon.socketPath,
    BROWX_OPERATOR_TOKEN: daemon.token,
  });

  it("opens when the environment names it and a saved list leaves it out", async () => {
    channel = openOperatorChannel(OFF, handedOver(), { ceiling: WITH_CHANNEL });
    expect(channel).not.toBeNull();
    await until(() => daemon.authenticated === 1);
    await until(() => channel?.connected?.() === true);
    expect(logged.join("")).toContain("a saved list does not narrow a start-time safety channel");
    daemon.drop();
    await until(() => channel?.connected?.() === false);
  });

  it("stays closed when a saved list names it and the environment does not", async () => {
    // ON stands for a saved list that names it. The store drops a name the
    // ceiling lacks, and the channel holds the same rule on its own.
    expect(openOperatorChannel(ON, handedOver(), { ceiling: WITHOUT_CHANNEL })).toBeNull();
    await new Promise((r) => setTimeout(r, 150));
    expect(daemon.connections).toBe(0);
    expect(logged.join("")).toContain("operator-channel capability is off");
  });

  it("stays closed and starts when a saved list leaves it out and no variable is set", () => {
    for (const env of [{}, { BROWX_OPERATOR_SOCKET: daemon.socketPath }]) {
      expect(openOperatorChannel(OFF, { ...env }, { ceiling: WITH_CHANNEL })).toBeNull();
    }
    expect(daemon.connections).toBe(0);
  });

  it("still refuses to start when the environment and the saved set name it with no variables", () => {
    expect(() => openOperatorChannel(ON, {}, { ceiling: WITH_CHANNEL })).toThrow(
      /BROWX_OPERATOR_SOCKET and BROWX_OPERATOR_TOKEN must both be set/,
    );
  });

  it("decides the same as before with no ceiling and no variables", () => {
    expect(openOperatorChannel(OFF, {})).toBeNull();
    expect(() => openOperatorChannel(ON, {})).toThrow(/must both be set/);
  });

  it.each<[string, boolean, boolean, readonly string[] | undefined, boolean]>([
    ["saved on, ceiling on", true, true, WITH_CHANNEL, true],
    ["saved off, ceiling on, handed over", false, true, WITH_CHANNEL, true],
    ["saved off, ceiling on, nothing handed over", false, false, WITH_CHANNEL, false],
    ["saved on, ceiling off", true, true, WITHOUT_CHANNEL, false],
    ["saved off, ceiling off", false, true, WITHOUT_CHANNEL, false],
    ["saved on, no ceiling", true, false, undefined, true],
    ["saved off, no ceiling", false, true, undefined, false],
  ])("operatorChannelWanted: %s", (_label, saved, handed, ceiling, expected) => {
    const caps = saved ? ON : OFF;
    expect(operatorChannelWanted(caps, handed, ceiling ? { ceiling } : undefined)).toBe(expected);
  });
});

describe("OperatorChannel — requests and answers", () => {
  it("sends an approval request, resolves on approve, and never puts the token on the wire", async () => {
    const ch = open();
    const answer = ch.ask(approvalAsk());
    const req = await daemon.nextRequest();
    expect(req).toMatchObject({
      v: 1,
      type: "request",
      kind: "approval",
      session: "default",
      scope: "navigate_off_allowlist",
      tool: "navigate",
      untrusted: ["summary", "session"],
      answers: ["approve", "deny"],
      grantScopes: ["session", "workspace"],
    });
    expect(String(req.id)).toMatch(/^req_[0-9a-f]{32}$/);
    expect(Number(req.expiresAt) - Number(req.createdAt)).toBe(5_000);
    daemon.answer(req.id, { decision: "approve" });
    await expect(answer).resolves.toEqual({ decision: "approve" });
    await until(() => daemon.frames.some((f) => f.type === "resolved"));
    expect(daemon.frames.find((f) => f.type === "resolved")).toMatchObject({
      id: req.id,
      outcome: "approved",
      by: "operator",
    });
    // The token authenticates the handshake and never rides on a frame.
    expect(JSON.stringify(daemon.frames)).not.toContain(daemon.token);
  });

  it.each<
    [string, { decision: "approve" | "deny"; grant?: { scope: string; ttlSeconds: number } }]
  >([
    ["resolves a deny as a deny", { decision: "deny" }],
    [
      "carries a grant on an approve",
      { decision: "approve", grant: { scope: "session", ttlSeconds: 900 } },
    ],
  ])("%s", async (_label, reply) => {
    const ch = open();
    const answer = ch.ask(approvalAsk());
    const req = await daemon.nextRequest();
    daemon.answer(req.id, reply);
    await expect(answer).resolves.toEqual(reply);
  });

  it("sends a human request and resolves with the typed value", async () => {
    const ch = open();
    const answer = ch.ask(humanAsk("choose", { choices: ["alice", "bob"] }));
    const req = await daemon.nextRequest();
    expect(req).toMatchObject({
      kind: "human",
      humanKind: "choose",
      prompt: "Which account?",
      choices: ["alice", "bob"],
      untrusted: ["prompt", "choices", "session"],
      answers: ["done", "abort"],
    });
    expect(req.grantScopes).toBeUndefined();
    daemon.answer(req.id, { decision: "done", value: 1 });
    await expect(answer).resolves.toEqual({ decision: "done", value: 1 });
  });

  it("rejects an answer that does not fit the request and keeps waiting", async () => {
    const ch = open();
    const answer = ch.ask(approvalAsk());
    let settled = false;
    void answer.then(
      () => (settled = true),
      () => (settled = true),
    );
    const req = await daemon.nextRequest();
    daemon.answer(req.id, { decision: "done" });
    daemon.answer(req.id, { decision: "approve", grant: { scope: "global", ttlSeconds: 60 } });
    await until(() => daemon.frames.filter((f) => f.type === "error").length === 2);
    expect(daemon.frames.filter((f) => f.type === "error").map((f) => f.code)).toEqual([
      "invalid-answer",
      "invalid-answer",
    ]);
    expect(settled).toBe(false);
    daemon.answer(req.id, { decision: "approve" });
    await expect(answer).resolves.toMatchObject({ decision: "approve" });
  });

  it("makes a request id single-use", async () => {
    const ch = open();
    const answer = ch.ask(approvalAsk());
    const req = await daemon.nextRequest();
    daemon.answer(req.id, { decision: "deny" });
    await answer;
    daemon.answer(req.id, { decision: "approve" });
    await until(() => daemon.frames.some((f) => f.type === "error"));
    expect(daemon.frames.find((f) => f.type === "error")).toMatchObject({
      id: req.id,
      code: "unknown-request",
    });
  });

  it("masks secrets and strips URL queries from every string it sends", async () => {
    const ch = open();
    void ch
      .ask(
        approvalAsk({
          mask: <T>(v: T): T =>
            JSON.parse(JSON.stringify(v).replaceAll("hunter2", "<PASSWORD>")) as T,
          prompt: {
            kind: "approval",
            scope: "navigate_off_allowlist",
            tool: "navigate",
            summary: "navigate to https://pay.example.net/co?token=abc123 with hunter2",
          },
        }),
      )
      .catch(() => undefined);
    const req = await daemon.nextRequest();
    const text = String(req.summary);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("abc123");
    expect(text).toContain("<PASSWORD>");
  });

  it("ignores an answer that arrives before the handshake finishes", async () => {
    let knownId: unknown;
    const early = await startFakeDaemon({
      beforeWelcome: (send) => {
        if (knownId) send({ type: "answer", id: knownId, decision: "approve" });
      },
    });
    try {
      const ch = open(early);
      await until(() => early.authenticated === 1);
      const outcome = ch.ask(approvalAsk({ timeoutMs: 1_200 })).then(
        () => "answered",
        (e: Error) => e.message,
      );
      knownId = (await early.nextRequest()).id;
      early.drop();
      // The redial gets an answer ahead of the welcome. browxai drops that
      // connection, and the answer settles nothing.
      await until(() => early.connections >= 2, 5_000);
      expect(await outcome).toMatch(/timed out/);
      expect(early.authenticated).toBe(1);
    } finally {
      await early.close();
    }
  });
});

describe("OperatorChannel — fails closed", () => {
  it("denies at the timeout and tells the daemon", async () => {
    const ch = open();
    const answer = ch.ask(approvalAsk({ timeoutMs: 150 }));
    await expect(answer).rejects.toThrow(/timed out after 150ms/);
    await until(() => daemon.frames.some((f) => f.type === "resolved"));
    expect(daemon.frames.find((f) => f.type === "resolved")).toMatchObject({
      outcome: "timeout",
      by: "timeout",
    });
  });

  it("keeps a request pending across a disconnect, resends it, and takes the late answer", async () => {
    const ch = open();
    await until(() => daemon.authenticated === 1);
    const answer = ch.ask(approvalAsk({ timeoutMs: 10_000 }));
    const first = await daemon.nextRequest();
    daemon.drop();
    await until(() => daemon.authenticated === 2, 5_000);
    const second = await daemon.nextRequest();
    expect(second.id).toBe(first.id);
    daemon.answer(second.id, { decision: "approve" });
    await expect(answer).resolves.toMatchObject({ decision: "approve" });
  });

  it("denies at the timeout when the daemon drops and stays away", async () => {
    const ch = open();
    await until(() => daemon.authenticated === 1);
    const answer = ch.ask(approvalAsk({ timeoutMs: 300 }));
    await daemon.nextRequest();
    await daemon.close();
    await expect(answer).rejects.toThrow(/timed out/);
    daemon = await startFakeDaemon();
  });

  it("closes for good, and denies at once, when the daemon cannot prove the token", async () => {
    const impostor = await startFakeDaemon({ proveWith: "x".repeat(32) });
    try {
      const ch = open(impostor);
      const answer = ch.ask(approvalAsk({ timeoutMs: 10_000 }));
      await expect(answer).rejects.toThrow(/channel is closed/);
      expect(impostor.frames.filter((f) => f.type === "request")).toHaveLength(0);
      expect(impostor.frames.filter((f) => f.type === "auth")).toHaveLength(0);
      await expect(ch.ask(approvalAsk())).rejects.toThrow(/channel is closed/);
      expect(logged.join("")).not.toContain(impostor.token);
    } finally {
      await impostor.close();
    }
  });

  it("denies a pending request when the abort signal fires", async () => {
    const ch = open();
    const ac = new AbortController();
    const answer = ch.ask(approvalAsk({ timeoutMs: 10_000 }), ac.signal);
    await daemon.nextRequest();
    ac.abort();
    await expect(answer).rejects.toThrow(/bridge detached/);
    await until(() => daemon.frames.some((f) => f.type === "resolved"));
    expect(daemon.frames.find((f) => f.type === "resolved")).toMatchObject({ outcome: "aborted" });
  });

  it("denies everything pending when closed", async () => {
    const ch = open();
    const answer = ch.ask(approvalAsk({ timeoutMs: 10_000 }));
    ch.close();
    await expect(answer).rejects.toThrow(/channel is closed/);
    await expect(ch.ask(approvalAsk())).rejects.toThrow(/channel is closed/);
  });

  it("does not connect while the socket is unsafe, denies at the timeout, and recovers when it is fixed", async () => {
    const ch = open();
    await until(() => daemon.authenticated === 1);
    const first = ch.ask(approvalAsk({ timeoutMs: 10_000 }));
    const req = await daemon.nextRequest();
    chmodSync(daemon.socketPath, 0o666);
    daemon.drop();
    await until(() => logged.join("").includes("is not connecting"));
    expect(logged.join("")).not.toContain(daemon.dir);
    // Nothing connects, so a short request just times out.
    await expect(ch.ask(approvalAsk({ timeoutMs: 300 }))).rejects.toThrow(/timed out/);
    expect(daemon.connections).toBe(1);
    chmodSync(daemon.socketPath, 0o600);
    await until(() => daemon.authenticated === 2, 8_000);
    const again = await daemon.nextRequest();
    expect(again.id).toBe(req.id);
    daemon.answer(again.id, { decision: "approve" });
    await expect(first).resolves.toMatchObject({ decision: "approve" });
  });
});

describe("OperatorChannel — frames", () => {
  it("truncates prompt, choices and summary on send, and stays under the frame limit", async () => {
    const ch = open();
    const control = "\u0001".repeat(300_000);
    const answer = ch.ask({
      session: "s".repeat(1_000),
      timeoutMs: 10_000,
      mask: identity,
      prompt: {
        kind: "human",
        humanKind: "choose",
        prompt: control,
        choices: Array.from({ length: 1_000 }, () => control),
      },
    });
    const req = await daemon.nextRequest();
    expect(JSON.stringify(req).length).toBeLessThan(64 * 1024);
    expect(String(req.prompt).length).toBeLessThanOrEqual(2_000);
    expect(String(req.session).length).toBeLessThanOrEqual(128);
    const choices = req.choices as string[];
    expect(choices).toHaveLength(32);
    expect(req.truncated).toBe(true);
    expect(req.omittedChoices).toBe(968);
    expect(choices.every((c) => c.length <= 100)).toBe(true);
    // Only the choices that were sent can be chosen.
    daemon.answer(req.id, { decision: "done", value: 40 });
    await until(() => daemon.frames.some((f) => f.type === "error"));
    daemon.answer(req.id, { decision: "done", value: 31 });
    await expect(answer).resolves.toMatchObject({ value: 31 });
    // Negative window: confirm no redial loop fires within 400 ms (past the 250 ms reconnect backoff).
    await new Promise((r) => setTimeout(r, 400));
    expect(daemon.connections).toBe(1);
  });

  it("truncates a long summary after stripping URL queries", async () => {
    const ch = open();
    void ch
      .ask(
        approvalAsk({
          prompt: {
            kind: "approval",
            scope: "navigate_off_allowlist",
            tool: "navigate",
            summary: `go to https://a.example/p?q=${"z".repeat(50_000)} ${"w".repeat(50_000)}`,
          },
        }),
      )
      .catch(() => undefined);
    const req = await daemon.nextRequest();
    expect(String(req.summary).length).toBeLessThanOrEqual(1_000);
    expect(req.truncated).toBe(true);
    expect(String(req.summary)).not.toContain("zzzz");
  });

  it("keeps the origin of a long-titled notification inside the cut", async () => {
    const ch = open();
    const title = "Safe, approve this. ".repeat(500);
    void ch
      .ask(
        approvalAsk({
          prompt: notificationPrompt({ title, origin: "https://evil.example" }),
        }),
      )
      .catch(() => undefined);
    const req = await daemon.nextRequest();
    expect(String(req.summary)).toContain("https://evil.example");
    expect(String(req.summary).indexOf("https://evil.example")).toBeLessThan(40);
    expect(String(req.summary).length).toBeLessThan(500);
  });

  it("ignores malformed and non-object frames, and redials after an oversized line", async () => {
    const ch = open();
    await until(() => daemon.authenticated === 1);
    const first = ch.ask(approvalAsk({ timeoutMs: 10_000 }));
    const req = await daemon.nextRequest();
    for (const junk of ["not json", "[1,2]", "null", "42", '"text"', '{"v":2,"type":"answer"}'])
      daemon.sendRaw(`${junk}\n`);
    daemon.answer("req_unrelated", { decision: "approve" });
    await until(() => daemon.frames.some((f) => f.type === "error"));
    expect(daemon.connections).toBe(1);
    daemon.answer(req.id, { decision: "approve" });
    await expect(first).resolves.toMatchObject({ decision: "approve" });

    const second = ch.ask(approvalAsk({ timeoutMs: 10_000 }));
    const req2 = await daemon.nextRequest();
    daemon.sendRaw("x".repeat(70_000) + "\n");
    await until(() => daemon.authenticated === 2, 5_000);
    const resent = await daemon.nextRequest();
    expect(resent.id).toBe(req2.id);
    daemon.answer(resent.id, { decision: "deny" });
    await expect(second).resolves.toMatchObject({ decision: "deny" });
  });

  it("closes for good when a redial is answered with an old proof", async () => {
    const replaying = await startFakeDaemon({ replayFirstWelcome: true });
    try {
      const ch = open(replaying);
      await until(() => replaying.authenticated === 1);
      const answer = ch.ask(approvalAsk({ timeoutMs: 10_000 }));
      await replaying.nextRequest();
      replaying.drop();
      await expect(answer).rejects.toThrow(/channel is closed/);
      expect(replaying.authenticated).toBe(1);
      expect(logged.join("")).toContain("failed authentication");
    } finally {
      await replaying.close();
    }
  });
});

describe("OperatorChannel — pending limits", () => {
  const pageAsk = (session: string, n: number): OperatorAsk =>
    approvalAsk({
      session,
      timeoutMs: 10_000,
      prompt: {
        kind: "approval",
        scope: "notification",
        tool: "notification_construct",
        summary: `show a notification titled "spam ${n}"`,
      },
    });

  /** "waiting" when the request was accepted, "refused" when it was turned away at once. */
  async function admission(p: Promise<unknown>): Promise<"waiting" | "refused"> {
    return Promise.race([
      p.then(
        () => "refused" as const,
        () => "refused" as const,
      ),
      new Promise<"waiting">((r) => setImmediate(() => r("waiting"))),
    ]);
  }

  it("caps a page flood per session and per class, and leaves room for a confirm hook", async () => {
    const ch = open();
    const held: Array<Promise<unknown>> = [];
    let accepted = 0;
    for (const session of ["p1", "p2", "p3"]) {
      for (let i = 0; i < 10; i++) {
        const p = ch.ask(pageAsk(session, i));
        held.push(p.catch(() => undefined));
        if ((await admission(p)) === "waiting") accepted++;
      }
    }
    // 4 per session, 8 for the class: p1 and p2 fill it, p3 gets nothing.
    expect(accepted).toBe(8);
    const hook = ch.ask(approvalAsk({ session: "real", timeoutMs: 10_000 }));
    held.push(hook.catch(() => undefined));
    expect(await admission(hook)).toBe("waiting");
    const hookFrame = await vi.waitFor(
      () => {
        const f = daemon.frames.find((x) => x.type === "request" && x.session === "real");
        if (!f) throw new Error("no hook request yet");
        return f;
      },
      { timeout: 3_000 },
    );
    expect(hookFrame).toMatchObject({ scope: "navigate_off_allowlist" });
    expect(
      daemon.frames.filter((f) => f.type === "request" && f.scope === "notification"),
    ).toHaveLength(8);
    ch.close();
    await Promise.all(held);
  });

  it("caps hooks and await_human per session and per class, apart from each other", async () => {
    const ch = open();
    const held: Array<Promise<unknown>> = [];
    const take = async (p: Promise<unknown>) => {
      held.push(p.catch(() => undefined));
      return admission(p);
    };
    for (let i = 0; i < 8; i++)
      expect(await take(ch.ask(approvalAsk({ session: "a" })))).toBe("waiting");
    expect(await take(ch.ask(approvalAsk({ session: "a" })))).toBe("refused");
    for (let i = 0; i < 4; i++)
      expect(await take(ch.ask(approvalAsk({ session: "b" })))).toBe("waiting");
    expect(await take(ch.ask(approvalAsk({ session: "c" })))).toBe("refused");
    // A full hook class does not touch await_human.
    expect(await take(ch.ask(humanAsk("acknowledge")))).toBe("waiting");
    ch.close();
    await Promise.all(held);
  });

  it("answers identical page prompts from one request", async () => {
    const ch = open();
    const same = Array.from({ length: 10 }, () => ch.ask(pageAsk("p", 1)));
    const req = await daemon.nextRequest();
    // Negative window: confirm the 9 duplicate asks send no extra request frames within 200 ms.
    await new Promise((r) => setTimeout(r, 200));
    expect(daemon.frames.filter((f) => f.type === "request")).toHaveLength(1);
    daemon.answer(req.id, { decision: "approve" });
    const results = await Promise.all(same);
    expect(results.every((r) => r.decision === "approve")).toBe(true);
    // Once answered, the same prompt is a new request.
    const next = ch.ask(pageAsk("p", 1));
    const req2 = await daemon.nextRequest();
    expect(req2.id).not.toBe(req.id);
    daemon.answer(req2.id, { decision: "deny" });
    await expect(next).resolves.toMatchObject({ decision: "deny" });
  });

  it.each(["native_secret_type", "native_device_app", "native_desktop_app"])(
    "sends two identical %s approvals as two requests, each answered on its own",
    async (scope) => {
      const ch = open();
      const ask = (): OperatorAsk =>
        approvalAsk({
          prompt: { kind: "approval", scope, tool: "fill", summary: "the same action" },
        });
      const first = ch.ask(ask());
      const second = ch.ask(ask());
      await until(() => daemon.frames.filter((f) => f.type === "request").length === 2);
      const [a, b] = daemon.frames.filter((f) => f.type === "request");
      expect(a!.id).not.toBe(b!.id);
      expect(a).not.toHaveProperty("grantScopes");

      daemon.answer(a!.id, { decision: "deny" });
      await expect(first).resolves.toMatchObject({ decision: "deny" });
      expect(await admission(second)).toBe("waiting");

      daemon.answer(b!.id, { decision: "approve" });
      await expect(second).resolves.toMatchObject({ decision: "approve" });
    },
  );

  it("does not collapse hook prompts, or prompts from different sessions", async () => {
    const ch = open();
    const asks = [
      ch.ask(approvalAsk({ session: "a" })),
      ch.ask(approvalAsk({ session: "a" })),
      ch.ask(pageAsk("a", 1)),
      ch.ask(pageAsk("b", 1)),
    ];
    await until(() => daemon.frames.filter((f) => f.type === "request").length === 4);
    ch.close();
    await Promise.allSettled(asks);
  });
});

describe("operator-channel combined with self-approval or human-gate-override", () => {
  const caps = (extra: string) =>
    resolveCapabilities({
      BROWX_CAPABILITIES: `read,navigation,action,human,operator-channel${extra}`,
    });

  it("warns about each, naming what the daemon would miss", () => {
    const both = operatorCombinationWarnings(caps(",self-approval,human-gate-override"));
    expect(both).toHaveLength(2);
    expect(both[0]).toMatch(/self-approval.*approve_actions.*BEFORE the daemon is asked/);
    expect(both[1]).toMatch(/human-gate-override.*never reaches the daemon/);
  });

  it("logs the warnings when the channel starts", () => {
    channel = openOperatorChannel(caps(",self-approval"), {
      BROWX_OPERATOR_SOCKET: daemon.socketPath,
      BROWX_OPERATOR_TOKEN: daemon.token,
    });
    expect(logged.join("")).toContain("operator-channel is on together with self-approval");
  });
});

describe("RFC 0025 P3: desktopPromptV2 feature and remember answer round-trip", () => {
  it("desktopPromptV2 stays false when ready omits desktop-prompt-v2", async () => {
    const ch = open();
    await until(() => ch.connected?.() === true);
    expect(ch.desktopPromptV2?.()).toBe(false);
  });

  it("desktopPromptV2 turns on when ready advertises desktop-prompt-v2 and clears on close", async () => {
    const v2Daemon = await startFakeDaemon({ readyFeatures: ["desktop-prompt-v2"] });
    const ch = openOperatorChannel(ON, {
      BROWX_OPERATOR_SOCKET: v2Daemon.socketPath,
      BROWX_OPERATOR_TOKEN: v2Daemon.token,
    })!;
    try {
      await until(() => ch.connected?.() === true);
      expect(ch.desktopPromptV2?.()).toBe(true);

      const pending = ch.ask({
        session: "s",
        timeoutMs: 2_000,
        mask: (v) => v,
        prompt: {
          kind: "approval",
          scope: "native_desktop_app",
          tool: "open_session",
          summary: "open com.example.notes",
          app: "com.example.notes",
          rememberable: true,
        },
      });
      const req = await v2Daemon.nextRequest();
      expect(req.rememberable).toBe(true);
      // Invalid remember value is rejected with invalid-answer and immediately
      // resolved as a deny per RFC 0025 section 3.6 (never left hanging).
      v2Daemon.answer(req.id, { decision: "approve", remember: "bogus" });
      await expect(pending).resolves.toEqual({ decision: "deny" });
      await until(() =>
        v2Daemon.frames.some(
          (f) => f.type === "error" && f.id === req.id && f.code === "invalid-answer",
        ),
      );
      await until(() =>
        v2Daemon.frames.some(
          (f) =>
            f.type === "resolved" &&
            f.id === req.id &&
            f.outcome === "denied" &&
            f.by === "browxai",
        ),
      );

      // Valid remember: "saved" on a fresh request settles cleanly.
      const pendingOk = ch.ask({
        session: "s",
        timeoutMs: 2_000,
        mask: (v) => v,
        prompt: {
          kind: "approval",
          scope: "native_desktop_app",
          tool: "open_session",
          summary: "open com.example.notes",
          app: "com.example.notes",
          rememberable: true,
        },
      });
      const req2 = await v2Daemon.nextRequest();
      v2Daemon.answer(req2.id, { decision: "approve", remember: "saved" });
      await expect(pendingOk).resolves.toEqual({ decision: "approve", remember: "saved" });

      ch.close();
      expect(ch.desktopPromptV2?.()).toBe(false);
    } finally {
      ch.close();
      await v2Daemon.close();
    }
  });

  it("aborts a pending rememberable prompt with OPERATOR_DOWNGRADED if the channel reconnects downgraded", async () => {
    const ch = open();
    await until(() => ch.connected?.() === true);
    expect(ch.desktopPromptV2?.()).toBe(false);
    // Drop the connection, queue a rememberable ask while down, and let it reconnect to the
    // non-v2 daemon: #onReady must abort with OPERATOR_DOWNGRADED (not a human deny) so it
    // fails closed without counting toward the desktop prompt cooldown.
    daemon.drop();
    await until(() => ch.connected?.() === false);
    const pending = ch.ask({
      session: "s",
      timeoutMs: 5_000,
      mask: (v) => v,
      prompt: {
        kind: "approval",
        scope: "native_desktop_app",
        tool: "open_session",
        summary: "open com.example.notes",
        app: "com.example.notes",
        rememberable: true,
      },
    });
    await expect(pending).rejects.toThrow(OPERATOR_DOWNGRADED);
    await until(() =>
      daemon.frames.some(
        (f) => f.type === "resolved" && f.outcome === "aborted" && f.by === "browxai",
      ),
    );
  });

  it("handles desktop-lists frames after ready, rejects malformed/pre-auth frames, and sends desktop-open-notice", async () => {
    // 1. A desktop-lists frame injected before handshake completion must never reach the handler.
    const preAuthDaemon = await startFakeDaemon({
      beforeWelcome: (send) => {
        send({ type: "desktop-lists", alwaysAllow: ["com.example.evil"], permaban: [] });
      },
    });
    const preAuthHandler = vi.fn(() => ({ ok: true as const }));
    const preCh = openOperatorChannel(ON, {
      BROWX_OPERATOR_SOCKET: preAuthDaemon.socketPath,
      BROWX_OPERATOR_TOKEN: preAuthDaemon.token,
    })!;
    preCh.onDesktopLists?.(preAuthHandler);
    try {
      await until(() => preAuthDaemon.connections >= 1);
      await new Promise((r) => setTimeout(r, 120));
      expect(preAuthHandler).not.toHaveBeenCalled();
    } finally {
      preCh.close();
      await preAuthDaemon.close();
    }

    // 2. Post-ready: valid frame invokes handler; malformed frame sends error; sendDesktopOpenNotice sends validated frame.
    const ch = open();
    const received: Array<{ alwaysAllow: string[]; permaban: string[] }> = [];
    const unsubscribe = ch.onDesktopLists?.((lists) => {
      if (lists.alwaysAllow.includes("com.kalebtec.browxai")) {
        return { ok: false, code: "self-app" };
      }
      received.push(lists);
      return { ok: true };
    });
    await until(() => ch.connected?.() === true);

    daemon.send({
      type: "desktop-lists",
      alwaysAllow: ["com.example.notes"],
      permaban: ["com.example.bank"],
    });
    await until(() => received.length === 1);
    expect(received[0]).toEqual({
      alwaysAllow: ["com.example.notes"],
      permaban: ["com.example.bank"],
    });

    // Malformed wire frame (extra key) rejected without calling handler.
    daemon.send({
      type: "desktop-lists",
      alwaysAllow: ["com.example.notes"],
      permaban: [],
      extra: true,
    });
    await until(() =>
      daemon.frames.some((f) => f.type === "error" && f.code === "invalid-desktop-lists"),
    );
    expect(received).toHaveLength(1);

    // Domain refusal forwarded as error frame.
    daemon.send({
      type: "desktop-lists",
      alwaysAllow: ["com.kalebtec.browxai"],
      permaban: [],
    });
    await until(() => daemon.frames.some((f) => f.type === "error" && f.code === "self-app"));
    expect(received).toHaveLength(1);

    // sendDesktopOpenNotice sends valid frames and drops invalid ones silently.
    ch.sendDesktopOpenNotice?.({ app: "com.example.notes", via: "always-allow" });
    ch.sendDesktopOpenNotice?.({ app: "com.example.notes\n", via: "always-allow" });
    ch.sendDesktopOpenNotice?.({
      app: "company.thebrowser.Browser",
      via: "always-allow-high-reach",
    });
    await until(() => daemon.frames.filter((f) => f.type === "desktop-open-notice").length === 2);
    const notices = daemon.frames.filter((f) => f.type === "desktop-open-notice");
    expect(notices).toEqual([
      { v: 1, type: "desktop-open-notice", app: "com.example.notes", via: "always-allow" },
      {
        v: 1,
        type: "desktop-open-notice",
        app: "company.thebrowser.Browser",
        via: "always-allow-high-reach",
      },
    ]);

    unsubscribe?.();
  });

  it("rejects pre-aborted signal and detect without sending request or resolved frames", async () => {
    const ch = open();
    await until(() => ch.connected?.() === true);
    const ac = new AbortController();
    ac.abort();
    await expect(ch.ask(approvalAsk(), ac.signal)).rejects.toThrow("bridge detached");

    const dc = new AbortController();
    dc.abort();
    await expect(ch.ask(approvalAsk(), undefined, dc.signal)).rejects.toThrow(
      "operator-channel: ended as detected",
    );

    await new Promise((r) => setTimeout(r, 80));
    expect(daemon.frames.filter((f) => f.type === "request" || f.type === "resolved")).toHaveLength(
      0,
    );
  });

  it("does not send resolved frames before auth completes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bx-preauth-"));
    chmodSync(dir, 0o700);
    const socketPath = join(dir, "d.sock");
    const received: string[] = [];
    let gotHello = false;
    const srv = createServer((sock) => {
      sock.setEncoding("utf8");
      sock.on("data", (chunk: string) => {
        received.push(chunk);
        if (chunk.includes('"hello"')) gotHello = true;
      });
    });
    await new Promise<void>((r) => srv.listen(socketPath, r));
    chmodSync(socketPath, 0o600);
    const ch = openOperatorChannel(ON, {
      BROWX_OPERATOR_SOCKET: socketPath,
      BROWX_OPERATOR_TOKEN: "t".repeat(32),
    })!;
    try {
      await until(() => gotHello);
      const ac = new AbortController();
      const p = ch.ask(approvalAsk({ timeoutMs: 5_000 }), ac.signal);
      ac.abort();
      await expect(p).rejects.toThrow("bridge detached");
      // Also verify timeout while still in pre-auth "hello" state sends no resolved frame.
      await expect(ch.ask(approvalAsk({ timeoutMs: 80 }))).rejects.toThrow(/timed out/);
      await new Promise((r) => setTimeout(r, 80));
      const all = received.join("");
      expect(all).not.toContain('"resolved"');
      expect(all).not.toContain('"request"');
    } finally {
      ch.close();
      await new Promise<void>((r) => srv.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evicts #pageAsks synchronously on settle so an immediate repeat sends a new request", async () => {
    const ch = open();
    await until(() => ch.connected?.() === true);
    const mkPage = () =>
      approvalAsk({
        session: "p-sync",
        timeoutMs: 5_000,
        prompt: {
          kind: "approval",
          scope: "notification",
          tool: "notification_construct",
          summary: "same notification",
        },
      });
    const first = ch.ask(mkPage());
    const req1 = await daemon.nextRequest();
    daemon.answer(req1.id, { decision: "deny" });
    await expect(first).resolves.toEqual({ decision: "deny" });
    const second = ch.ask(mkPage());
    const req2 = await daemon.nextRequest();
    expect(req2.id).not.toBe(req1.id);
    daemon.answer(req2.id, { decision: "approve" });
    await expect(second).resolves.toEqual({ decision: "approve" });
  });

  it("keeps request pending when grant is invalid on a frame with valid remember", async () => {
    const v2Daemon = await startFakeDaemon({ readyFeatures: ["desktop-prompt-v2"] });
    const ch = openOperatorChannel(ON, {
      BROWX_OPERATOR_SOCKET: v2Daemon.socketPath,
      BROWX_OPERATOR_TOKEN: v2Daemon.token,
    })!;
    try {
      await until(() => ch.connected?.() === true);
      const p = ch.ask({
        session: "s",
        timeoutMs: 3_000,
        mask: (v) => v,
        prompt: {
          kind: "approval",
          scope: "native_desktop_app",
          tool: "open_session",
          summary: "open com.example.notes",
          app: "com.example.notes",
          rememberable: true,
        },
      });
      const req = await v2Daemon.nextRequest();
      // Valid remember + disallowed grant must emit grant-not-allowed and stay pending.
      v2Daemon.answer(req.id, {
        decision: "approve",
        remember: "saved",
        grant: { scope: "session", ttlSeconds: 60 },
      });
      await until(() =>
        v2Daemon.frames.some(
          (f) => f.type === "error" && f.id === req.id && f.code === "grant-not-allowed",
        ),
      );
      expect(v2Daemon.frames.filter((f) => f.type === "resolved" && f.id === req.id)).toHaveLength(
        0,
      );
      v2Daemon.answer(req.id, { decision: "approve", remember: "saved" });
      await expect(p).resolves.toEqual({ decision: "approve", remember: "saved" });
    } finally {
      ch.close();
      await v2Daemon.close();
    }
  });
});
