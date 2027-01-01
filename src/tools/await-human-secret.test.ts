// `await_human` with `secret: true`: the frame asks the app for a masked field,
// the answer is registered as a secret and comes back only as its `<NAME>`
// alias, and nothing on the way logs the typed text. Driven through the real
// registration with a fake host and a fake operator channel, so no browser.

import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { BrowxBridge } from "../helper/bridge.js";
import { requestFrame } from "../helper/operator-frames.js";
import type { OperatorAsk, OperatorChannel } from "../helper/operator-channel.js";
import { SecretRegistry } from "../util/secrets.js";
import { log } from "../util/logging.js";
import type { SessionEntry } from "../session/registry.js";
import type { ToolResponse } from "./host.js";
import { registerBatchHumanTools } from "./batch-human-tools.js";
import {
  AWAIT_HUMAN_SECRETS_REQUIRED,
  DEFAULT_HUMAN_SECRET_NAME,
  secretAnswer,
  secretArgError,
} from "./await-human-secret.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;

const TYPED = "hunter2-correct-horse";

function setup(opts: { secretsOn: boolean; answer?: unknown; decision?: "done" | "abort" }) {
  const asks: OperatorAsk[] = [];
  const operator: OperatorChannel = {
    ask: vi.fn(async (req: OperatorAsk) => {
      asks.push(req);
      return {
        decision: opts.decision ?? "done",
        ...(opts.answer !== undefined ? { value: opts.answer } : {}),
      };
    }),
    close: () => undefined,
  };
  const secrets = new SecretRegistry();
  const entry = {
    id: "default",
    secrets,
    bridge: new BrowxBridge({ operator, sessionId: "default" }),
  } as unknown as SessionEntry;
  const handlers: Record<string, Handler> = {};
  const shapes: Record<string, z.ZodRawShape> = {};
  const gateCheck = vi.fn((_tool: string, extra?: readonly string[], reason?: string) =>
    extra?.includes("secrets") && !opts.secretsOn
      ? { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, reason }) }] }
      : null,
  );
  registerBatchHumanTools({
    z,
    register: (name: string, def: { inputSchema?: z.ZodRawShape }, handler: Handler) => {
      handlers[name] = handler;
      shapes[name] = def.inputSchema ?? {};
    },
    gateCheck,
    entryFor: async () => entry,
    registry: {},
    toolHandlers: {},
    batchAllowedTools: new Set<string>(),
  } as unknown as Parameters<typeof registerBatchHumanTools>[0]);
  // Parse the way the real host does, so defaults apply.
  const call = async (args: Record<string, unknown>) => {
    const parsed = z.object(shapes.await_human).parse(args) as Record<string, unknown>;
    const res = await handlers.await_human!(parsed);
    return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
  };
  return { call, asks, secrets, gateCheck, shape: () => z.object(shapes.await_human) };
}

afterEach(() => vi.restoreAllMocks());

describe("await_human secret: arguments", () => {
  it("defaults secret to false, and refuses a secretName that is not an alias", () => {
    const { shape } = setup({ secretsOn: true });
    expect(shape().parse({ prompt: "p" }).secret).toBe(false);
    expect(shape().safeParse({ prompt: "p", secret: true, secretName: "otp" }).success).toBe(false);
    expect(shape().safeParse({ prompt: "p", secret: true, secretName: "<OTP>" }).success).toBe(
      false,
    );
    expect(shape().safeParse({ prompt: "p", secret: "yes" }).success).toBe(false);
  });

  it("secretArgError: secret only on input, secretName only with secret", () => {
    expect(secretArgError("input", true, undefined)).toBeNull();
    expect(secretArgError("input", true, "OTP")).toBeNull();
    expect(secretArgError("input", false, undefined)).toBeNull();
    expect(secretArgError("confirm", true, undefined)).toMatch(/only to `kind: "input"`/);
    expect(secretArgError("acknowledge", true, undefined)).toMatch(/not "acknowledge"/);
    expect(secretArgError("input", false, "OTP")).toMatch(/only with `secret: true`/);
    expect(secretArgError("input", true, "")).toMatch(/secretName/);
    expect(secretArgError("input", true, "otp")).toMatch(/secretName/);
    expect(secretArgError("input", true, "<OTP>")).toMatch(/secretName/);
    expect(secretArgError("input", true, "A".repeat(65))).toMatch(/secretName/);
    expect(secretArgError("input", true, "A".repeat(64))).toBeNull();
  });

  it("refuses a secret on another kind before anyone is asked", async () => {
    const s = setup({ secretsOn: true, answer: true });
    const r = await s.call({ kind: "confirm", prompt: "p", secret: true });
    expect(r.error).toMatch(/only to `kind: "input"`/);
    expect(s.asks).toHaveLength(0);
  });

  it("names the wrong kind, not a capability, when secrets is off as well", async () => {
    const s = setup({ secretsOn: false, answer: true });
    const r = await s.call({ kind: "confirm", prompt: "p", secret: true });
    expect(r.error).toMatch(/only to `kind: "input"`/);
    expect(r.reason).toBeUndefined();
    expect(s.asks).toHaveLength(0);
  });

  it("refuses without the secrets capability, before anyone is asked", async () => {
    const s = setup({ secretsOn: false, answer: TYPED });
    const r = await s.call({ kind: "input", prompt: "Type the code", secret: true });
    expect(r).toMatchObject({ ok: false, reason: AWAIT_HUMAN_SECRETS_REQUIRED });
    expect(s.gateCheck).toHaveBeenCalledWith(
      "await_human",
      ["secrets"],
      AWAIT_HUMAN_SECRETS_REQUIRED,
    );
    expect(s.asks).toHaveLength(0);
  });

  it("a plain input asks for no extra capability", async () => {
    const s = setup({ secretsOn: false, answer: "4711" });
    const r = await s.call({ kind: "input", prompt: "Type the code" });
    expect(r).toEqual({
      kind: "input",
      value: "4711",
      timedOut: false,
      completedBy: "person",
      via: "operator",
    });
    expect(s.gateCheck.mock.calls[0]?.[1]).toBeUndefined();
  });
});

describe("await_human secret: the frame and the answer", () => {
  it("the frame asks for a masked field; a plain input's frame has no secret field", async () => {
    const s = setup({ secretsOn: true, answer: TYPED });
    await s.call({ kind: "input", prompt: "Type the code", secret: true });
    await s.call({ kind: "input", prompt: "Type the code" });
    const [secretAsk, plainAsk] = s.asks;
    expect(secretAsk?.prompt).toMatchObject({ kind: "human", humanKind: "input", secret: true });
    expect(requestFrame("req_a", secretAsk!, 0).frame.secret).toBe(true);
    expect(plainAsk?.prompt).not.toHaveProperty("secret");
    expect(requestFrame("req_b", plainAsk!, 0).frame).not.toHaveProperty("secret");
  });

  it("returns the alias, registers the value, and masks it everywhere", async () => {
    const s = setup({ secretsOn: true, answer: TYPED });
    const r = await s.call({ kind: "input", prompt: "Type the code", secret: true });
    expect(r).toEqual({
      kind: "input",
      value: `<${DEFAULT_HUMAN_SECRET_NAME}>`,
      secretName: DEFAULT_HUMAN_SECRET_NAME,
      timedOut: false,
      completedBy: "person",
      via: "operator",
    });
    expect(JSON.stringify(r)).not.toContain(TYPED);
    expect(s.secrets.names()).toEqual([DEFAULT_HUMAN_SECRET_NAME]);
    expect(s.secrets.applyMaskDeep({ snapshot: `field: ${TYPED}` })).toEqual({
      snapshot: `field: <${DEFAULT_HUMAN_SECRET_NAME}>`,
    });
  });

  it("uses secretName, and asking again replaces the value", async () => {
    const s = setup({ secretsOn: true, answer: TYPED });
    const r = await s.call({ kind: "input", prompt: "p", secret: true, secretName: "BANK_OTP" });
    expect(r).toMatchObject({ value: "<BANK_OTP>", secretName: "BANK_OTP" });
    await s.call({ kind: "input", prompt: "p", secret: true, secretName: "BANK_OTP" });
    expect(s.secrets.names()).toEqual(["BANK_OTP"]);
  });

  it("an empty answer registers nothing and returns an empty value", async () => {
    const s = setup({ secretsOn: true, answer: "" });
    const r = await s.call({ kind: "input", prompt: "p", secret: true });
    expect(r).toEqual({
      kind: "input",
      value: "",
      timedOut: false,
      completedBy: "person",
      via: "operator",
    });
    expect(s.secrets.names()).toEqual([]);
  });

  it("an abort registers nothing", async () => {
    const s = setup({ secretsOn: true, decision: "abort" });
    const r = await s.call({ kind: "input", prompt: "p", secret: true });
    expect(r).toMatchObject({
      value: null,
      timedOut: false,
      aborted: true,
      error: expect.stringMatching(/^operator-aborted/),
    });
    expect(s.secrets.names()).toEqual([]);
  });

  it("no log line holds the typed text", async () => {
    const lines: string[] = [];
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(log, level).mockImplementation((...args: unknown[]) => {
        lines.push(JSON.stringify(args));
      });
    }
    const s = setup({ secretsOn: true, answer: TYPED });
    await s.call({ kind: "input", prompt: "Type the code", secret: true });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain(TYPED);
  });

  it("secretAnswer treats a non-string answer as empty", () => {
    const secrets = new SecretRegistry();
    expect(secretAnswer(secrets, "X", 42)).toEqual({ value: "" });
    expect(secrets.names()).toEqual([]);
  });
});

describe("await_human choose: a list longer than a person is shown", () => {
  const list = (n: number): string[] => Array.from({ length: n }, (_, i) => `option ${i}`);

  it("reports how many choices were left out", async () => {
    const { call } = setup({ secretsOn: false, answer: 3 });
    const out = await call({ kind: "choose", prompt: "pick", choices: list(40) });
    expect(out).toMatchObject({ value: 3, omittedChoices: 8 });
  });

  it("says nothing when every choice is shown", async () => {
    const { call } = setup({ secretsOn: false, answer: 3 });
    const out = await call({ kind: "choose", prompt: "pick", choices: list(32) });
    expect(out).not.toHaveProperty("omittedChoices");
  });

  it("reports them on a wait the person aborted", async () => {
    const { call } = setup({ secretsOn: false, decision: "abort" });
    const out = await call({ kind: "choose", prompt: "pick", choices: list(33) });
    expect(out).toMatchObject({ aborted: true, omittedChoices: 1 });
  });
});
