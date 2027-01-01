import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  ApprovalStore,
  confirmNavigation,
  confirmByobAction,
  confirmLanding,
  confirmNativeDeviceApp,
  confirmNativeDesktopApp,
  confirmNativeSecretType,
  type ConfirmContext,
} from "./confirm.js";
import { resolveOriginPolicy, type OriginPolicy } from "./origin.js";
import { BrowxBridge, HUMAN_CANCELLED } from "../helper/bridge.js";
import { addLogMask, clearLogMasks, log } from "../util/logging.js";
import { SecretRegistry } from "../util/secrets.js";

const NO_POLICY: OriginPolicy = { allowed: [], blocked: [] };

function ctx(over: Partial<ConfirmContext> = {}): ConfirmContext {
  return {
    hooks: new Set(["navigate_off_allowlist", "byob_action"]),
    policy: NO_POLICY,
    bridge: null,
    isByob: true,
    ...over,
  };
}

describe("ApprovalStore — session pre-approvals", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("grants a scope and consumes it within the TTL", () => {
    vi.setSystemTime(new Date("2026-05-15T10:00:00Z"));
    const store = new ApprovalStore();
    store.grant("byob_action", 3600);
    expect(store.consume("byob_action")).toBe(true);
  });

  it("evicts and rejects an expired grant", () => {
    vi.setSystemTime(new Date("2026-05-15T10:00:00Z"));
    const store = new ApprovalStore();
    store.grant("byob_action", 60);
    vi.setSystemTime(new Date("2026-05-15T10:02:00Z"));
    expect(store.consume("byob_action")).toBe(false);
    expect(store.list()).toHaveLength(0);
  });

  it("counts consume() calls for audit", () => {
    vi.setSystemTime(new Date("2026-05-15T10:00:00Z"));
    const store = new ApprovalStore();
    store.grant("byob_action", 3600);
    store.consume("byob_action");
    store.consume("byob_action");
    store.consume("byob_action");
    expect(store.list()[0]?.uses).toBe(3);
  });

  it("revoke removes a live grant and returns true; false otherwise", () => {
    const store = new ApprovalStore();
    expect(store.revoke("byob_action")).toBe(false);
    store.grant("byob_action", 60);
    expect(store.revoke("byob_action")).toBe(true);
    expect(store.consume("byob_action")).toBe(false);
  });

  it("re-granting an existing scope resets the TTL window", () => {
    vi.setSystemTime(new Date("2026-05-15T10:00:00Z"));
    const store = new ApprovalStore();
    store.grant("byob_action", 60);
    vi.setSystemTime(new Date("2026-05-15T10:00:30Z"));
    store.grant("byob_action", 600); // 10 minutes
    vi.setSystemTime(new Date("2026-05-15T10:01:30Z")); // 90s past original grant
    expect(store.consume("byob_action")).toBe(true);
  });
});

describe("confirmByobAction with pre-approval", () => {
  it("fails closed when the bridge has no human channel (an engine without CDP)", async () => {
    // A fresh, unattached bridge carries no isolated-world channel. The hook must
    // block without waiting, not fall back to anything the page can reach.
    const bridge = new BrowxBridge();
    const byob = await confirmByobAction("click", ctx({ bridge }));
    expect(byob).toEqual({
      ok: false,
      reason:
        "byob: this session has no human channel to confirm on, so the action was blocked. Use a chromium session, or ask the operator to remove the hook from BROWX_CONFIRM_REQUIRED.",
      asked: false,
    });
    const nav = await confirmNavigation(
      "https://off.example/",
      ctx({
        bridge,
        policy: resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://on.example" }),
      }),
    );
    expect(nav.ok).toBe(false);
    expect(nav.asked).toBe(false);
  });

  it("passes through for non-BYOB sessions regardless of approvals", async () => {
    const approvals = new ApprovalStore();
    const decision = await confirmByobAction("click", ctx({ isByob: false, approvals }));
    expect(decision.ok).toBe(true);
    expect(decision.reason).toBe("not byob");
  });
});

describe("confirmNavigation with pre-approval", () => {
  it("auto-approves off-allowlist navigation when a live grant covers it", async () => {
    const approvals = new ApprovalStore();
    approvals.grant("navigate_off_allowlist", 60);
    const policy: OriginPolicy = {
      allowed: [
        { raw: "https://safe.example.com", test: (u) => u.origin === "https://safe.example.com" },
      ],
      blocked: [],
    };
    const decision = await confirmNavigation(
      "https://other.example.com/x",
      ctx({ policy, approvals, isByob: false }),
    );
    expect(decision.ok).toBe(true);
    expect(decision.reason).toContain("pre-approved");
  });

  it("on-allowlist navigation is always approved (pre-approval not consulted)", async () => {
    const approvals = new ApprovalStore();
    const policy: OriginPolicy = {
      allowed: [
        { raw: "https://safe.example.com", test: (u) => u.origin === "https://safe.example.com" },
      ],
      blocked: [],
    };
    const decision = await confirmNavigation(
      "https://safe.example.com/x",
      ctx({ policy, approvals, isByob: false }),
    );
    expect(decision.ok).toBe(true);
    expect(decision.reason).toBe("on-allowlist");
  });
});

describe("ApprovalStore — session and workspace scope", () => {
  it("a session grant covers that session only", () => {
    const store = new ApprovalStore();
    store.grant("byob_action", 60, "alpha");
    expect(store.consume("byob_action", "alpha")).toBe(true);
    expect(store.consume("byob_action", "beta")).toBe(false);
    expect(store.consume("byob_action")).toBe(false);
  });

  it("revokeSession drops that session's grants and leaves the rest", () => {
    const store = new ApprovalStore();
    store.grant("byob_action", 60, "alpha");
    store.grant("navigate_off_allowlist", 60, "alpha");
    store.grant("byob_action", 60, "beta");
    store.grant("byob_action", 60);
    expect(store.revokeSession("alpha")).toBe(2);
    expect(store.consume("navigate_off_allowlist", "alpha")).toBe(false);
    expect(store.consume("byob_action", "beta")).toBe(true);
    expect(store.consume("byob_action", "alpha")).toBe(true); // via the workspace grant
  });

  it("lists the session a grant belongs to", () => {
    const store = new ApprovalStore();
    store.grant("byob_action", 60, "alpha");
    store.grant("navigate_off_allowlist", 60);
    const rows = store.list();
    expect(rows.find((r) => r.scope === "byob_action")?.sessionId).toBe("alpha");
    expect(rows.find((r) => r.scope === "navigate_off_allowlist")).not.toHaveProperty("sessionId");
  });
});

describe("confirm hooks over the operator channel", () => {
  type Answer =
    | {
        decision: "approve" | "deny" | "abort";
        grant?: { scope: "session" | "workspace"; ttlSeconds: number };
      }
    | Error;

  function operatorBridge(answers: Answer[]) {
    const ask = vi.fn(async () => {
      const a = answers.shift();
      if (!a) throw new Error("no more answers");
      if (a instanceof Error) throw a;
      return a;
    });
    const bridge = new BrowxBridge({
      operator: { ask, close: () => undefined },
      sessionId: "alpha",
    });
    return { bridge, ask };
  }

  it("asks with the hook's scope, tool and a summary, and approves on approve", async () => {
    const { bridge, ask } = operatorBridge([{ decision: "approve" }]);
    const decision = await confirmByobAction("click", ctx({ bridge, sessionId: "alpha" }));
    expect(decision).toEqual({ ok: true, reason: "human-approved", asked: true });
    expect(ask).toHaveBeenCalledOnce();
    const req = (ask.mock.calls[0] as unknown as [{ prompt: unknown; session: string }])[0];
    expect(req.session).toBe("alpha");
    expect(req.prompt).toMatchObject({
      kind: "approval",
      scope: "byob_action",
      tool: "click",
      grantable: "byob_action",
    });
  });

  it("refuses on abort and on a timeout", async () => {
    const { bridge } = operatorBridge([
      { decision: "abort" },
      new Error("awaitHuman timed out after 300000ms (no operator answer)"),
    ]);
    expect((await confirmByobAction("click", ctx({ bridge }))).ok).toBe(false);
    const timedOut = await confirmByobAction("click", ctx({ bridge }));
    expect(timedOut.ok).toBe(false);
    expect(timedOut.reason).toContain("timed out");
  });

  it("an approve is one-shot: the next call asks again", async () => {
    const approvals = new ApprovalStore();
    const { bridge, ask } = operatorBridge([{ decision: "approve" }, { decision: "deny" }]);
    const c = ctx({ bridge, approvals, sessionId: "alpha" });
    expect((await confirmByobAction("click", c)).ok).toBe(true);
    expect((await confirmByobAction("click", c)).ok).toBe(false);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(approvals.list()).toHaveLength(0);
  });

  it("a session grant covers the same session's later calls and no other session", async () => {
    const approvals = new ApprovalStore();
    const { bridge, ask } = operatorBridge([
      { decision: "approve", grant: { scope: "session", ttlSeconds: 600 } },
      { decision: "deny" },
    ]);
    const first = await confirmByobAction("click", ctx({ bridge, approvals, sessionId: "alpha" }));
    expect(first.ok).toBe(true);
    const again = await confirmByobAction("press", ctx({ bridge, approvals, sessionId: "alpha" }));
    expect(again).toMatchObject({ ok: true, reason: "pre-approved", asked: false });
    const other = await confirmByobAction("click", ctx({ bridge, approvals, sessionId: "beta" }));
    expect(other.ok).toBe(false);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("a workspace grant covers other sessions too", async () => {
    const approvals = new ApprovalStore();
    const { bridge } = operatorBridge([
      { decision: "approve", grant: { scope: "workspace", ttlSeconds: 600 } },
    ]);
    await confirmByobAction("click", ctx({ bridge, approvals, sessionId: "alpha" }));
    const other = await confirmByobAction("click", ctx({ bridge, approvals, sessionId: "beta" }));
    expect(other).toMatchObject({ ok: true, reason: "pre-approved" });
  });

  it("drops a session grant when the call has no session, never widening it", async () => {
    const approvals = new ApprovalStore();
    const { bridge } = operatorBridge([
      { decision: "approve", grant: { scope: "session", ttlSeconds: 600 } },
    ]);
    expect((await confirmByobAction("click", ctx({ bridge, approvals }))).ok).toBe(true);
    expect(approvals.list()).toHaveLength(0);
  });

  it("a deny never stores a grant", async () => {
    const approvals = new ApprovalStore();
    const { bridge } = operatorBridge([
      { decision: "deny", grant: { scope: "workspace", ttlSeconds: 600 } },
    ]);
    await confirmByobAction("click", ctx({ bridge, approvals, sessionId: "alpha" }));
    expect(approvals.list()).toHaveLength(0);
  });

  it("asks for navigation with the navigate scope", async () => {
    const { bridge, ask } = operatorBridge([{ decision: "approve" }]);
    const decision = await confirmNavigation(
      "https://off.example/",
      ctx({
        bridge,
        isByob: false,
        policy: resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://on.example" }),
      }),
    );
    expect(decision.ok).toBe(true);
    const req = (ask.mock.calls[0] as unknown as [{ prompt: { scope: string; tool: string } }])[0];
    expect(req.prompt).toMatchObject({ scope: "navigate_off_allowlist", tool: "navigate" });
  });

  it("asks the human for a redirect that lands off the allowlist", async () => {
    const { bridge, ask } = operatorBridge([{ decision: "approve" }]);
    const decision = await confirmLanding(
      "https://on.example/go",
      "https://off.example/landing",
      ctx({
        bridge,
        isByob: false,
        policy: resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://on.example" }),
      }),
    );
    expect(decision.ok).toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe("blocked origins without a confirm hook", () => {
  it("proceeds and the warning names the blocking entry", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      const decision = await confirmNavigation(
        "https://ads.example.com./banner",
        ctx({
          hooks: new Set(),
          isByob: false,
          policy: resolveOriginPolicy({ BROWX_BLOCKED_ORIGINS: "https://ads.example.com" }),
        }),
      );
      expect(decision.ok).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0]?.[0]);
      expect(message).toContain("blocked by BROWX_BLOCKED_ORIGINS");
      expect(message).toContain('"https://ads.example.com"');
    } finally {
      warn.mockRestore();
    }
  });

  it("an off-allowlist URL keeps the allowed-origins wording", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      await confirmNavigation(
        "https://off.example/",
        ctx({
          hooks: new Set(),
          isByob: false,
          policy: resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://on.example" }),
        }),
      );
      expect(String(warn.mock.calls[0]?.[0])).toContain("off the allowed-origins list");
    } finally {
      warn.mockRestore();
    }
  });
});

describe("confirmLanding", () => {
  const policy = resolveOriginPolicy({ BROWX_BLOCKED_ORIGINS: "https://ads.example.com" });

  it("accepts a landing on the requested origin without a second check", async () => {
    const decision = await confirmLanding(
      "https://site.example/a",
      "https://site.example/b",
      ctx({ policy, isByob: false }),
    );
    expect(decision).toEqual({ ok: true, reason: "landed on requested origin", asked: false });
  });

  it("refuses a redirect that lands on a blocked origin when nobody can confirm", async () => {
    const decision = await confirmLanding(
      "https://site.example/go",
      "https://ads.example.com./landing",
      ctx({ policy, isByob: false }),
    );
    expect(decision.ok).toBe(false);
    expect(decision.reason).toContain("no human channel");
  });

  it("proceeds with a warning when no confirm hook is set", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    try {
      const decision = await confirmLanding(
        "https://site.example/go",
        "https://ads.example.com/landing",
        ctx({ policy, hooks: new Set(), isByob: false }),
      );
      expect(decision.ok).toBe(true);
      expect(String(warn.mock.calls[0]?.[0])).toContain("blocked by BROWX_BLOCKED_ORIGINS");
    } finally {
      warn.mockRestore();
    }
  });

  it("checks a view-source: redirect against the wrapped origin", async () => {
    const decision = await confirmLanding(
      "view-source:https://site.example/go",
      "view-source:https://ads.example.com/landing",
      ctx({ policy, isByob: false }),
    );
    expect(decision.ok).toBe(false);
  });

  it("does not re-check a landing on about:blank", async () => {
    const decision = await confirmLanding(
      "https://on.example/go",
      "about:blank",
      ctx({
        isByob: false,
        policy: resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://on.example" }),
      }),
    );
    expect(decision.ok).toBe(true);
  });

  it("does not treat two opaque or unparseable origins as matching", async () => {
    const restricted = ctx({
      isByob: false,
      policy: resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://on.example" }),
    });
    for (const [req, landed] of [
      ["data:text/html,a", "data:text/html,b"],
      ["file:///tmp/a.html", "file:///tmp/b.html"],
      ["not-a-url-a", "not-a-url-b"],
    ] as const) {
      const decision = await confirmLanding(req, landed, restricted);
      expect(decision.ok).toBe(false);
      expect(decision.reason).toContain("no human channel");
    }
  });

  it("unwraps blob URLs to the inner origin when checking landing", async () => {
    const restricted = ctx({
      isByob: false,
      policy: resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://on.example" }),
    });
    const same = await confirmLanding(
      "https://on.example/page",
      "blob:https://on.example/uuid-1",
      restricted,
    );
    expect(same).toEqual({ ok: true, reason: "landed on requested origin", asked: false });

    const cross = await confirmLanding(
      "blob:https://on.example/uuid-1",
      "blob:https://evil.example/uuid-2",
      restricted,
    );
    expect(cross.ok).toBe(false);
    expect(cross.reason).toContain("no human channel");
  });
});

describe("confirm log lines: URL redaction and the log mask", () => {
  const TOKEN = "tok-9f8e7d6c";
  let written: string[];

  beforeEach(() => {
    const secrets = new SecretRegistry();
    // Registered before stderr is captured: the first registration logs a warning.
    const quiet = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    secrets.register({ name: "TOKEN", value: TOKEN });
    quiet.mockRestore();
    addLogMask((text) => secrets.applyMaskInText(text));
    written = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    clearLogMasks();
    vi.restoreAllMocks();
  });

  const offAllowlist = resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://on.example" });

  it("a navigate with no hook logs the URL without its query, and masks a registered value in the path", async () => {
    const decision = await confirmNavigation(
      `https://off.example/reset/${TOKEN}?next=${TOKEN}&session=abc123#frag-${TOKEN}`,
      ctx({ hooks: new Set(), isByob: false, policy: offAllowlist }),
    );
    expect(decision.ok).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain(
      "warn browxai: navigate: https://off.example/reset/<TOKEN>?…#… is off the allowed-origins list",
    );
    expect(written[0]).not.toContain(TOKEN);
    expect(written[0]).not.toContain("abc123");
  });

  it("a blocked-origin navigate logs the URL without userinfo", async () => {
    const userinfo = ["user", TOKEN].join(":");
    await confirmNavigation(
      `https://${userinfo}@ads.example.com/banner?id=7`,
      ctx({
        hooks: new Set(),
        isByob: false,
        policy: resolveOriginPolicy({ BROWX_BLOCKED_ORIGINS: "https://ads.example.com" }),
      }),
    );
    expect(written).toHaveLength(1);
    expect(written[0]).toContain(
      'navigate: https://ads.example.com/banner?… is blocked by BROWX_BLOCKED_ORIGINS entry "https://ads.example.com"',
    );
    expect(written[0]).not.toContain(TOKEN);
    expect(written[0]).not.toContain("user");
  });

  it("the confirm-hook prompt line is redacted and masked, and the operator still gets the full URL", async () => {
    const ask = vi.fn(async () => ({ decision: "approve" as const }));
    const bridge = new BrowxBridge({ operator: { ask, close: () => undefined }, sessionId: "a" });
    const url = `https://off.example/reset/${TOKEN}?next=${TOKEN}`;
    const decision = await confirmNavigation(
      url,
      ctx({ bridge, isByob: false, policy: offAllowlist }),
    );
    expect(decision).toEqual({ ok: true, reason: "human-approved", asked: true });
    const line = written.find((w) => w.includes("confirm navigate (off-allowlist)"));
    expect(line).toBeDefined();
    expect(line).toContain(
      "info browxai: confirm navigate (off-allowlist): https://off.example/reset/<TOKEN>?… → ",
    );
    expect(written.join("")).not.toContain(TOKEN);
    const req = (ask.mock.calls[0] as unknown as [{ prompt: { summary: string } }])[0];
    expect(req.prompt.summary).toContain(url);
  });

  it("with no mask installed the same line still has no query value", async () => {
    clearLogMasks();
    await confirmNavigation(
      "https://off.example/reset?token=abc123",
      ctx({ hooks: new Set(), isByob: false, policy: offAllowlist }),
    );
    expect(written[0]).toContain("navigate: https://off.example/reset?… is off");
    expect(written[0]).not.toContain("abc123");
  });
});

describe("confirmNativeDeviceApp — an app a phone's allowlist sends to a person", () => {
  const hooks = new Set(["native_device_app"] as const);
  const operatorBridge = (decision: "approve" | "deny") => {
    const ask = vi.fn(async () => ({ decision }));
    return {
      ask,
      bridge: new BrowxBridge({ operator: { ask, close: () => undefined }, sessionId: "a" }),
    };
  };

  it("refuses without asking when the hook is not in BROWX_CONFIRM_REQUIRED", async () => {
    const { ask, bridge } = operatorBridge("approve");
    const d = await confirmNativeDeviceApp(
      "app_launch",
      "com.bank.app",
      "not on BROWX_IOS_DEVICE_APPS",
      ctx({ hooks: new Set(["byob_action"]), bridge, isByob: false }),
    );
    expect(d.ok).toBe(false);
    expect(d.asked).toBe(false);
    expect(d.reason).toContain("BROWX_CONFIRM_REQUIRED");
    expect(ask).not.toHaveBeenCalled();
  });

  it("refuses with no human channel, and names the app list, not removing the hook", async () => {
    const d = await confirmNativeDeviceApp(
      "app_launch",
      "com.bank.app",
      "not on BROWX_IOS_DEVICE_APPS",
      ctx({ hooks, bridge: null, isByob: false }),
    );
    expect(d).toMatchObject({ ok: false, asked: false });
    expect(d.reason).toContain("no human channel");
    expect(d.reason).toContain("BROWX_IOS_DEVICE_APPS");
  });

  it("asks the person and follows the answer", async () => {
    const yes = operatorBridge("approve");
    await expect(
      confirmNativeDeviceApp(
        "app_install",
        "com.bank.app",
        "x",
        ctx({ hooks, bridge: yes.bridge, isByob: false }),
      ),
    ).resolves.toEqual({ ok: true, reason: "human-approved", asked: true });
    const prompt = (yes.ask.mock.calls[0] as unknown as [{ prompt: Record<string, unknown> }])[0]
      .prompt;
    expect(prompt).toMatchObject({
      kind: "approval",
      scope: "native_device_app",
      tool: "app_install",
      app: "com.bank.app",
    });
    expect(prompt.grantable).toBeUndefined();
    const no = operatorBridge("deny");
    await expect(
      confirmNativeDeviceApp(
        "app_launch",
        "com.bank.app",
        "x",
        ctx({ hooks, bridge: no.bridge, isByob: false }),
      ),
    ).resolves.toMatchObject({ ok: false, asked: true });
  });

  it("ignores a pre-approval in the store: approve_actions cannot stand in for the person", async () => {
    const approvals = new ApprovalStore();
    approvals.grant("native_device_app", 3600);
    approvals.grant("native_device_app", 3600, "a");
    const d = await confirmNativeDeviceApp(
      "app_launch",
      "com.bank.app",
      "x",
      ctx({ hooks, bridge: null, isByob: false, approvals, sessionId: "a" }),
    );
    expect(d.ok).toBe(false);
    expect(approvals.list().every((g) => g.uses === 0)).toBe(true);
  });
});

describe("confirmNativeDesktopApp: an app the desktop allowlist sends to a person", () => {
  const hooks = new Set(["native_desktop_app"] as const);
  const operatorBridge = (decision: "approve" | "deny") => {
    const ask = vi.fn(async () => ({ decision }));
    return {
      ask,
      bridge: new BrowxBridge({ operator: { ask, close: () => undefined }, sessionId: "d" }),
    };
  };

  it("refuses without asking when the hook is not in BROWX_CONFIRM_REQUIRED", async () => {
    const { ask, bridge } = operatorBridge("approve");
    const d = await confirmNativeDesktopApp(
      "open_session",
      "com.example.mail",
      "not on BROWX_DESKTOP_APPS",
      ctx({ hooks: new Set(["native_device_app"]), bridge, isByob: false }),
    );
    expect(d).toMatchObject({ ok: false, asked: false });
    expect(d.reason).toMatch(/^native_desktop_app: /);
    expect(d.reason).toContain("refuses on the desktop");
    expect(d.reason).toContain("BROWX_DESKTOP_APPS");
    expect(ask).not.toHaveBeenCalled();
  });

  it("refuses with no human channel", async () => {
    const d = await confirmNativeDesktopApp(
      "desktop_app_launch",
      "com.apple.Terminal",
      "on the built-in high-reach list",
      ctx({ hooks, bridge: null, isByob: false }),
    );
    expect(d).toMatchObject({ ok: false, asked: false });
    expect(d.reason).toContain("no human channel");
    expect(d.reason).toContain("high-reach");
  });

  it("asks the person with a prompt that carries no grant", async () => {
    const yes = operatorBridge("approve");
    await expect(
      confirmNativeDesktopApp(
        "desktop_app_launch",
        "com.example.mail",
        "x",
        ctx({ hooks, bridge: yes.bridge, isByob: false }),
      ),
    ).resolves.toEqual({ ok: true, reason: "human-approved", asked: true });
    const prompt = (yes.ask.mock.calls[0] as unknown as [{ prompt: Record<string, unknown> }])[0]
      .prompt;
    expect(prompt).toMatchObject({
      kind: "approval",
      scope: "native_desktop_app",
      tool: "desktop_app_launch",
    });
    expect(prompt.grantable).toBeUndefined();
    const no = operatorBridge("deny");
    await expect(
      confirmNativeDesktopApp(
        "desktop_app_launch",
        "com.example.mail",
        "x",
        ctx({ hooks, bridge: no.bridge, isByob: false }),
      ),
    ).resolves.toMatchObject({ ok: false, asked: true });
  });

  it("ignores a pre-approval in the store", async () => {
    const approvals = new ApprovalStore();
    approvals.grant("native_desktop_app", 3600);
    approvals.grant("native_desktop_app", 3600, "d");
    const d = await confirmNativeDesktopApp(
      "open_session",
      "com.example.mail",
      "x",
      ctx({ hooks, bridge: null, isByob: false, approvals, sessionId: "d" }),
    );
    expect(d.ok).toBe(false);
    expect(approvals.list().every((g) => g.uses === 0)).toBe(true);
  });

  it("keeps the phone hook's own platform-neutral wording", async () => {
    const d = await confirmNativeDeviceApp(
      "app_launch",
      "com.bank.app",
      "not on BROWX_ANDROID_DEVICE_APPS",
      ctx({ hooks: new Set(), bridge: null, isByob: false }),
    );
    expect(d.reason).toBe(
      'native_device_app: "com.bank.app" is not on BROWX_ANDROID_DEVICE_APPS, and native_device_app ' +
        "is not in BROWX_CONFIRM_REQUIRED, so app_launch refuses on a phone. Ask the operator to " +
        'list "com.bank.app" in the device app allowlist (BROWX_IOS_DEVICE_APPS or ' +
        "BROWX_ANDROID_DEVICE_APPS) if the agent should reach it.",
    );
  });
});

describe("confirmNativeSecretType: a blind secret fill into a native password field", () => {
  const operatorBridge = (decision: "approve" | "deny") => {
    const ask = vi.fn(async () => ({ decision }));
    return {
      ask,
      bridge: new BrowxBridge({ operator: { ask, close: () => undefined }, sessionId: "s" }),
    };
  };
  const prompt = (physical: boolean) => ({
    alias: "<APP_PASSWORD>",
    appId: "com.acme.app",
    field: "e7",
    physical,
  });

  it("proceeds unasked on an emulator when the hook is not listed", async () => {
    const { ask, bridge } = operatorBridge("deny");
    const d = await confirmNativeSecretType(
      prompt(false),
      ctx({ hooks: new Set(["byob_action"]), bridge, isByob: false }),
    );
    expect(d).toEqual({ ok: true, reason: "emulator; no hook", asked: false });
    expect(ask).not.toHaveBeenCalled();
  });

  it("always asks on a real phone, naming the alias, the app and the field only", async () => {
    const yes = operatorBridge("approve");
    await expect(
      confirmNativeSecretType(
        prompt(true),
        ctx({ hooks: new Set(), bridge: yes.bridge, isByob: false }),
      ),
    ).resolves.toEqual({ ok: true, reason: "human-approved", asked: true });
    const sent = (yes.ask.mock.calls[0] as unknown as [{ prompt: Record<string, unknown> }])[0]
      .prompt;
    expect(sent).toMatchObject({ kind: "approval", scope: "native_secret_type", tool: "fill" });
    expect(sent.summary).toBe('fill: type <APP_PASSWORD> into e7 in "com.acme.app"');
    expect(sent.grantable).toBeUndefined();
  });

  it("asks on an emulator once the hook is listed, and follows a no", async () => {
    const no = operatorBridge("deny");
    await expect(
      confirmNativeSecretType(
        prompt(false),
        ctx({ hooks: new Set(["native_secret_type"]), bridge: no.bridge, isByob: false }),
      ),
    ).resolves.toMatchObject({ ok: false, asked: true });
    expect(no.ask).toHaveBeenCalledTimes(1);
  });

  it("refuses with no human channel, and a pre-approval does not stand in", async () => {
    const approvals = new ApprovalStore();
    approvals.grant("native_secret_type", 3600);
    approvals.grant("native_secret_type", 3600, "s");
    const d = await confirmNativeSecretType(
      prompt(true),
      ctx({
        hooks: new Set(["native_secret_type"]),
        bridge: null,
        isByob: false,
        approvals,
        sessionId: "s",
      }),
    );
    expect(d).toMatchObject({ ok: false, asked: false });
    expect(d.reason).toMatch(/^native_secret_type: /);
    expect(d.reason).toContain("no human channel");
    expect(approvals.list().every((g) => g.uses === 0)).toBe(true);
  });
});

describe("confirm hooks — non-interactive MCP host and cancel signal", () => {
  function mockBridge(over: Record<string, unknown> = {}) {
    const awaitSignal = vi.fn(async () => ({ name: "respond", data: { value: true } }));
    const bridge = {
      humanChannelAvailable: () => true,
      newTicket: () => "abc123",
      answerHint: (s: string) => s,
      awaitSignal,
      ...over,
    };
    return { bridge: bridge as unknown as BrowxBridge, awaitSignal };
  }

  it("fails closed without calling awaitSignal for an initialized non-interactive MCP host (byob_action)", async () => {
    const { bridge, awaitSignal } = mockBridge({ usesOperatorChannel: () => false });
    const d = await confirmByobAction(
      "click",
      ctx({ bridge, hasInteractiveConfirmHost: () => false }),
    );
    expect(d.ok).toBe(false);
    expect(d.asked).toBe(false);
    expect(d.reason).toContain("operator-channel");
    expect(d.reason).toContain("BROWX_CONFIRM_REQUIRED");
    expect(d.reason).toContain("approve_actions");
    expect(d.reason).toContain('"byob_action"');
    expect(awaitSignal).not.toHaveBeenCalled();
  });

  it("fails closed without suggesting approve_actions for navigate_off_allowlist or removing person-only hooks", async () => {
    const { bridge, awaitSignal } = mockBridge({ usesOperatorChannel: () => false });
    const nav = await confirmNavigation(
      "https://off.example/",
      ctx({
        bridge,
        isByob: false,
        policy: resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://on.example" }),
        hasInteractiveConfirmHost: () => false,
      }),
    );
    expect(nav.ok).toBe(false);
    expect(nav.asked).toBe(false);
    expect(nav.reason).toContain("operator-channel");
    expect(nav.reason).toContain('"navigate_off_allowlist"');
    expect(nav.reason).not.toContain("approve_actions");

    const device = await confirmNativeDeviceApp(
      "app_launch",
      "com.bank.app",
      "not on BROWX_IOS_DEVICE_APPS",
      ctx({
        hooks: new Set(["native_device_app"]),
        bridge,
        isByob: false,
        hasInteractiveConfirmHost: () => false,
      }),
    );
    expect(device.ok).toBe(false);
    expect(device.asked).toBe(false);
    expect(device.reason).toContain(
      "Enable operator-channel (Browxai app or daemon) to approve this action.",
    );
    expect(device.reason).not.toContain("DevTools");
    expect(device.reason).not.toContain("BROWX_CONFIRM_REQUIRED");
    expect(device.reason).not.toContain("approve_actions");
    expect(awaitSignal).not.toHaveBeenCalled();
  });

  it("still calls awaitSignal when operator-channel is enabled on a non-interactive host", async () => {
    const { bridge, awaitSignal } = mockBridge({ usesOperatorChannel: () => true });
    const d = await confirmByobAction(
      "click",
      ctx({ bridge, hasInteractiveConfirmHost: () => false }),
    );
    expect(d).toEqual({ ok: true, reason: "human-approved", asked: true });
    expect(awaitSignal).toHaveBeenCalledOnce();
  });

  it("still calls awaitSignal when hasInteractiveConfirmHost is undefined (in-process callers)", async () => {
    const { bridge, awaitSignal } = mockBridge();
    const d = await confirmByobAction("click", ctx({ bridge }));
    expect(d).toEqual({ ok: true, reason: "human-approved", asked: true });
    expect(awaitSignal).toHaveBeenCalledOnce();
    expect(awaitSignal.mock.calls[0]).toHaveLength(4);
  });

  it("works with a mock bridge that omits usesOperatorChannel and operatorConnected", async () => {
    const { bridge, awaitSignal } = mockBridge();
    const d = await confirmByobAction(
      "click",
      ctx({ bridge, hasInteractiveConfirmHost: () => false }),
    );
    expect(d.ok).toBe(false);
    expect(d.asked).toBe(false);
    expect(awaitSignal).not.toHaveBeenCalled();
  });

  it("threads AbortSignal to awaitSignal for confirmByobAction, confirmNavigation, and confirmLanding", async () => {
    const { bridge, awaitSignal } = mockBridge();
    const ac = new AbortController();
    const policy = resolveOriginPolicy({ BROWX_ALLOWED_ORIGINS: "https://on.example" });

    await confirmByobAction("click", ctx({ bridge }), ac.signal);
    expect(awaitSignal.mock.calls[0]).toHaveLength(5);
    expect((awaitSignal.mock.calls[0] as unknown[])[4]).toEqual({ signal: ac.signal });

    await confirmNavigation(
      "https://off.example/",
      ctx({ bridge, isByob: false, policy }),
      ac.signal,
    );
    expect((awaitSignal.mock.calls[1] as unknown[])[4]).toEqual({ signal: ac.signal });

    await confirmLanding(
      "https://on.example/",
      "https://off.example/landed",
      ctx({ bridge, isByob: false, policy }),
      ac.signal,
    );
    expect((awaitSignal.mock.calls[2] as unknown[])[4]).toEqual({ signal: ac.signal });
  });

  it("returns a human-cancelled decision instead of timed out when AbortSignal fires", async () => {
    const ac = new AbortController();
    ac.abort();
    const { bridge } = mockBridge({
      awaitSignal: vi.fn(async () => {
        throw new Error(`${HUMAN_CANCELLED}: the call was cancelled before a person answered`);
      }),
    });
    const d = await confirmByobAction("click", ctx({ bridge }), ac.signal);
    expect(d.ok).toBe(false);
    expect(d.asked).toBe(true);
    expect(d.reason).toContain(HUMAN_CANCELLED);
    expect(d.reason).not.toContain("timed out");
  });

  it("returns human-cancelled when a real BrowxBridge wait is aborted mid-flight", async () => {
    const ac = new AbortController();
    const ask = vi.fn(
      (_req: unknown, signal?: AbortSignal) =>
        new Promise<never>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        }),
    );
    const bridge = new BrowxBridge({
      operator: { ask, close: () => undefined },
      sessionId: "cancel-test",
    });
    const pending = confirmByobAction("click", ctx({ bridge }), ac.signal);
    ac.abort();
    const d = await pending;
    expect(d.ok).toBe(false);
    expect(d.asked).toBe(true);
    expect(d.reason).toContain(HUMAN_CANCELLED);
    expect(d.reason).not.toContain("timed out");
  });

  it("threads AbortSignal through native device, desktop, and secret confirm hooks", async () => {
    const { bridge, awaitSignal } = mockBridge();
    const ac = new AbortController();
    const nativeHooks = new Set([
      "native_device_app",
      "native_desktop_app",
      "native_secret_type",
    ] as const);

    await confirmNativeDeviceApp(
      "app_launch",
      "com.bank.app",
      "off allowlist",
      ctx({ hooks: nativeHooks, bridge, isByob: false }),
      ac.signal,
    );
    await confirmNativeDesktopApp(
      "desktop_app_launch",
      "com.example.mail",
      "off allowlist",
      ctx({ hooks: nativeHooks, bridge, isByob: false }),
      {},
      ac.signal,
    );
    await confirmNativeSecretType(
      { alias: "<PW>", appId: "com.acme.app", field: "e1", physical: true },
      ctx({ hooks: nativeHooks, bridge, isByob: false }),
      ac.signal,
    );

    expect(awaitSignal).toHaveBeenCalledTimes(3);
    for (const call of awaitSignal.mock.calls as unknown[][]) {
      expect(call[4]).toEqual({ signal: ac.signal });
    }
  });

  it("refuses and stores no grant if AbortSignal fires before awaitSignal resolves", async () => {
    const ac = new AbortController();
    const approvals = new ApprovalStore();
    const { bridge } = mockBridge({
      awaitSignal: vi.fn(async () => {
        ac.abort();
        return {
          name: "respond",
          data: { value: true },
          grant: { scope: "workspace", ttlSeconds: 600 },
        };
      }),
    });
    const d = await confirmByobAction("click", ctx({ bridge, approvals }), ac.signal);
    expect(d.ok).toBe(false);
    expect(d.asked).toBe(true);
    expect(d.reason).toContain(HUMAN_CANCELLED);
    expect(approvals.list()).toHaveLength(0);
  });
});
