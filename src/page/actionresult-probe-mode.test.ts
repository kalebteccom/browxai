import { EventEmitter } from "node:events";
import { describe, it, expect } from "vitest";
import type { A11yNode } from "./a11y-types.js";
import type { ActionContext } from "./action-context.js";
import type { ElementProbe, SnapshotMode } from "./actionresult.js";
import { runInActionWindow } from "./actionresult.js";
import { resultText } from "./actionresult-caps.js";
import { probeAfter } from "./native-actions.js";
import { click } from "./actions.js";
import { RefRegistry } from "./refs.js";
import { PLAIN_CUT } from "../util/frame-cap.js";
import { SecretRegistry } from "../util/secrets.js";
import { redactArgs } from "../util/diagnostics-redact.js";

// Synthetic fake tokens only — never real credentials.
const FAKE_CFUT = "cfut_FakeTestToken0123456789abcdefghij";
const FAKE_CFAT = "cfat_FakeAccountTok_0123456789-abcdef";

class FakePage extends EventEmitter {
  url(): string {
    return "https://dash.example.test/api-tokens";
  }
  title(): Promise<string> {
    return Promise.resolve("API Tokens");
  }
  mainFrame(): unknown {
    return this;
  }
  async waitForLoadState(): Promise<void> {}
  async evaluate(): Promise<null> {
    return null;
  }
}

function makePolicy(raised: boolean, record: Record<string, unknown>) {
  return {
    since: () => (raised ? [record] : []),
    raisedSince: () => raised,
  };
}

function makeCtx(opts: {
  secrets?: SecretRegistry;
  permissionRaised?: boolean;
  dialogRaised?: boolean;
  notificationRaised?: boolean;
  fsPickerRaised?: boolean;
}): ActionContext {
  const page = new FakePage();
  return {
    page,
    pages: () => [page],
    refs: new RefRegistry(),
    testAttributes: [],
    secrets: opts.secrets,
    snapshot: { a11yTree: async () => ({ ref: "e1", role: "RootWebArea", children: [] }) },
    console: { errorsSince: () => [], pageErrorsSince: () => [], warningCountSince: () => 0 },
    ...(opts.permissionRaised
      ? {
          permission: makePolicy(true, {
            permission: "clipboard-write",
            origin: "https://dash.example.test",
            handledAs: "raised",
            ts: Date.now(),
          }),
        }
      : {}),
    ...(opts.dialogRaised
      ? {
          dialog: makePolicy(true, {
            kind: "alert",
            message: "blocked",
            handledAs: "raised",
            ts: Date.now(),
          }),
        }
      : {}),
    ...(opts.notificationRaised
      ? {
          notification: makePolicy(true, {
            title: "blocked",
            timestamp: Date.now(),
            handledAs: "raised",
            ts: Date.now(),
          }),
        }
      : {}),
    ...(opts.fsPickerRaised
      ? {
          fsPicker: makePolicy(true, {
            api: "showSaveFilePicker",
            handledAs: "raised",
            ts: Date.now(),
          }),
        }
      : {}),
  } as unknown as ActionContext;
}

function tokenDialogProbe(): ElementProbe {
  return {
    ref: "e12",
    stillAttached: true,
    focused: true,
    value: FAKE_CFUT,
    displayText: `API Token Created\n${FAKE_CFUT}\nCopy to clipboard`,
    ownerControl: {
      label: `Token ${FAKE_CFAT}`,
      displayTextBefore: `Before ${FAKE_CFUT}`,
      displayTextAfter: `After ${FAKE_CFAT}`,
      changed: true,
    },
    container: {
      kind: "row",
      rowKey: `Key ${FAKE_CFUT}`,
      rowText: `Row ${FAKE_CFAT}`,
      changed: true,
    },
    hit: {
      before: { tag: "button", text: `Copy ${FAKE_CFUT}`, ancestorText: `Dialog ${FAKE_CFAT}` },
      after: { tag: "button", text: `Copy ${FAKE_CFUT}`, ancestorText: `Dialog ${FAKE_CFAT}` },
      focusChanged: false,
    },
  };
}

describe("ActionResult element probe capture mode (mode:none, policy raise, token redaction)", () => {
  it("suppresses displayText, ownerControl text, container text, and hit text when mode is none", async () => {
    const res = await runInActionWindow(
      makeCtx({}),
      { type: "click", ref: "e12" },
      { mode: "none", settleMs: 0, deadlineMs: 5_000 },
      async () => tokenDialogProbe(),
    );
    expect(res.ok).toBe(true);
    expect(res.element?.displayText).toBeUndefined();
    expect(res.element?.ownerControl?.displayTextBefore).toBeUndefined();
    expect(res.element?.ownerControl?.displayTextAfter).toBeUndefined();
    expect(res.element?.ownerControl?.label).toBeUndefined();
    expect(res.element?.ownerControl?.changed).toBe(true);
    expect(res.element?.container?.rowText).toBeUndefined();
    expect(res.element?.container?.rowKey).toBeUndefined();
    expect(res.element?.hit?.before?.text).toBeUndefined();
    expect(res.element?.hit?.before?.ancestorText).toBeUndefined();
    // Non-error fill/click retains value, still redacted through built-in patterns.
    expect(res.element?.value).toBe("[REDACTED:cf-token]");
    const raw = JSON.stringify(res);
    expect(raw).not.toContain("cfut_");
    expect(raw).not.toContain("cfat_");
  });

  it.each(["none", "scoped_snapshot", "full"] as SnapshotMode[])(
    "suppresses probe text on permissionPolicy raise blocking clipboard-write (mode=%s)",
    async (mode) => {
      const res = await runInActionWindow(
        makeCtx({ permissionRaised: true }),
        { type: "click", ref: "e12" },
        { mode, settleMs: 0, deadlineMs: 5_000 },
        async () => tokenDialogProbe(),
      );
      expect(res.ok).toBe(false);
      expect(res.element?.displayText).toBeUndefined();
      expect(res.element?.value).toBeUndefined();
      expect(res.element?.ownerControl?.displayTextBefore).toBeUndefined();
      expect(res.element?.ownerControl?.displayTextAfter).toBeUndefined();
      expect(res.element?.container?.rowText).toBeUndefined();
      expect(res.element?.hit?.before?.ancestorText).toBeUndefined();
      const raw = JSON.stringify(res);
      expect(raw).not.toContain("cfut_");
      expect(raw).not.toContain("cfat_");
    },
  );

  it("suppresses probe text on dialog, notification, and fsPicker raise failures", async () => {
    for (const flag of [
      { dialogRaised: true },
      { notificationRaised: true },
      { fsPickerRaised: true },
    ]) {
      const res = await runInActionWindow(
        makeCtx(flag),
        { type: "click", ref: "e12" },
        { mode: "scoped_snapshot", settleMs: 0, deadlineMs: 5_000 },
        async () => tokenDialogProbe(),
      );
      expect(res.ok).toBe(false);
      expect(res.element?.displayText).toBeUndefined();
      expect(res.element?.value).toBeUndefined();
      expect(JSON.stringify(res)).not.toContain("cfut_");
      expect(JSON.stringify(res)).not.toContain("cfat_");
    }
  });

  it("redacts cfut_ and cfat_ tokens on non-none allowed actions without registered secrets", async () => {
    const res = await runInActionWindow(
      makeCtx({}),
      { type: "click", ref: "e12" },
      { mode: "scoped_snapshot", settleMs: 0, deadlineMs: 5_000 },
      async () => tokenDialogProbe(),
    );
    expect(res.ok).toBe(true);
    expect(res.element?.displayText).toBe(
      "API Token Created\n[REDACTED:cf-token]\nCopy to clipboard",
    );
    expect(res.element?.value).toBe("[REDACTED:cf-token]");
    expect(res.element?.ownerControl?.displayTextBefore).toBe("Before [REDACTED:cf-token]");
    expect(res.element?.ownerControl?.displayTextAfter).toBe("After [REDACTED:cf-token]");
    expect(res.element?.container?.rowText).toBe("Row [REDACTED:cf-token]");
    expect(res.element?.hit?.after?.ancestorText).toBe("Dialog [REDACTED:cf-token]");
    expect(JSON.stringify(res)).not.toContain("cfut_");
    expect(JSON.stringify(res)).not.toContain("cfat_");
  });

  it("prefers registered session secret aliases over built-in placeholders", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "CF_TOKEN", value: FAKE_CFUT });
    const res = await runInActionWindow(
      makeCtx({ secrets }),
      { type: "click", ref: "e12" },
      { mode: "scoped_snapshot", settleMs: 0, deadlineMs: 5_000 },
      async () => ({ ref: "e12", stillAttached: true, displayText: `tok=${FAKE_CFUT}` }),
    );
    expect(res.element?.displayText).toBe("tok=<CF_TOKEN>");
  });

  it("preserves safe displayText, ownerControl, and container on legitimate non-none clicks", async () => {
    const res = await runInActionWindow(
      makeCtx({}),
      { type: "click", ref: "e5" },
      { mode: "scoped_snapshot", settleMs: 0, deadlineMs: 5_000 },
      async () => ({
        ref: "e5",
        stillAttached: true,
        focused: true,
        value: "",
        displayText: "Engineering",
        ownerControl: {
          label: "Team",
          displayTextBefore: "Unassigned",
          displayTextAfter: "Engineering",
          changed: true,
        },
        container: { kind: "row", rowKey: "Alice", rowText: "Alice Engineering", changed: true },
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.element?.displayText).toBe("Engineering");
    expect(res.element?.ownerControl?.displayTextAfter).toBe("Engineering");
    expect(res.element?.container?.rowText).toBe("Alice Engineering");
  });

  it("skips preProbe and captureHit reads when click is called with mode:none", async () => {
    const calledFns: string[] = [];
    const ctx = makeCtx({});
    const fakeLoc: Record<string, unknown> = {
      count: async () => 1,
      click: async () => undefined,
      inputValue: async () => "",
      evaluate: async (fn: unknown) => {
        const name = typeof fn === "function" ? fn.name || "anon" : String(fn);
        calledFns.push(name);
        if (name === "displayTextScript") return `sibling ${FAKE_CFUT}`;
        if (name === "probeAncestors") {
          return {
            ownerText: `owner ${FAKE_CFAT}`,
            container: { kind: "row", rowText: FAKE_CFUT },
          };
        }
        return name === "checkedScript" ? undefined : false;
      },
    };
    fakeLoc.first = () => fakeLoc;
    const origPage = ctx.page as unknown as Record<string, unknown>;
    origPage.locator = () => fakeLoc;
    const res = await click(ctx, {
      target: { selector: "button[aria-label='Copy']" },
      mode: "none",
      settleMs: 0,
      deadlineMs: 5_000,
    });
    expect(res.ok).toBe(true);
    // preProbe was skipped — probeAncestors runs at most once (post-action), never pre-action.
    expect(calledFns.filter((n) => n === "probeAncestors").length).toBe(1);
    expect(res.element?.displayText).toBeUndefined();
    expect(JSON.stringify(res)).not.toContain("cfut_");

    let captureHitCalls = 0;
    origPage.evaluate = async (_fn: unknown, arg?: unknown) => {
      if (arg && typeof arg === "object" && "x" in arg && "y" in arg) captureHitCalls++;
      return { tag: "button", text: FAKE_CFUT, ancestorText: FAKE_CFAT };
    };
    origPage.mouse = { click: async () => undefined };
    const coordRes = await click(ctx, {
      target: { coords: { x: 10, y: 20 } },
      mode: "none",
      settleMs: 0,
      deadlineMs: 5_000,
    });
    expect(coordRes.ok).toBe(true);
    // captureHit is skipped under mode:none.
    expect(captureHitCalls).toBe(0);
    expect(coordRes.element?.hit?.before).toBeNull();
    expect(coordRes.element?.hit?.after).toBeNull();
    expect(JSON.stringify(coordRes)).not.toContain("cfut_");
    expect(JSON.stringify(coordRes)).not.toContain("cfat_");
  });

  it("redacts tokens in snapshotDelta and suppresses snapshotDelta on policy raise", async () => {
    const tokenTree: A11yNode = {
      ref: "e1",
      role: "RootWebArea",
      children: [
        { ref: "e2", role: "button", name: `Copy ${FAKE_CFUT}`, children: [] },
        { ref: "e3", role: "StaticText", name: `Account ${FAKE_CFAT}`, children: [] },
      ],
    };
    const allowedCtx = makeCtx({});
    allowedCtx.snapshot = { ...allowedCtx.snapshot, a11yTree: async () => tokenTree };
    const allowed = await runInActionWindow(
      allowedCtx,
      { type: "click", ref: "e9" },
      { mode: "full", settleMs: 0, deadlineMs: 5_000 },
      async () => ({ ref: "e9", stillAttached: true }),
    );
    expect(allowed.ok).toBe(true);
    expect(allowed.snapshotDelta?.tree).toContain("[REDACTED:cf-token]");
    expect(JSON.stringify(allowed)).not.toContain("cfut_");
    expect(JSON.stringify(allowed)).not.toContain("cfat_");

    const raisedCtx = makeCtx({ permissionRaised: true });
    raisedCtx.snapshot = { ...raisedCtx.snapshot, a11yTree: async () => tokenTree };
    const raised = await runInActionWindow(
      raisedCtx,
      { type: "click", ref: "e9" },
      { mode: "full", settleMs: 0, deadlineMs: 5_000 },
      async () => ({ ref: "e9", stillAttached: true }),
    );
    expect(raised.ok).toBe(false);
    expect(raised.snapshotDelta).toBeUndefined();
    expect(JSON.stringify(raised)).not.toContain("cfut_");
    expect(JSON.stringify(raised)).not.toContain("cfat_");
  });

  it("omits hit text on direct click with mode:none and suppresses on raise", async () => {
    const setupDirect = (opts: { permissionRaised?: boolean; secrets?: SecretRegistry }) => {
      let captureHitCalls = 0;
      const ctx = makeCtx(opts);
      const fakeLoc: Record<string, unknown> = {
        count: async () => 1,
        inputValue: async () => "",
        evaluate: async () => false,
      };
      fakeLoc.first = () => fakeLoc;
      const origPage = ctx.page as unknown as Record<string, unknown>;
      origPage.locator = () => fakeLoc;
      origPage.evaluate = async (_fn: unknown, arg?: unknown) => {
        if (arg && typeof arg === "object" && "selector" in arg) {
          return { x: 10, y: 20, width: 40, height: 20 };
        }
        if (arg && typeof arg === "object" && "x" in arg && "y" in arg) {
          captureHitCalls++;
          return { tag: "button", text: `Copy ${FAKE_CFUT}`, ancestorText: `Box ${FAKE_CFAT}` };
        }
        return null;
      };
      (ctx as unknown as Record<string, unknown>).cdp = () => ({ send: async () => ({}) });
      return { ctx, hitCalls: () => captureHitCalls };
    };

    const noneRun = setupDirect({});
    const noneRes = await click(noneRun.ctx, {
      target: { selector: "button" },
      dispatch: "direct",
      mode: "none",
      settleMs: 0,
      deadlineMs: 5_000,
    });
    expect(noneRes.ok).toBe(true);
    expect(noneRun.hitCalls()).toBe(0);
    expect(noneRes.element?.hit?.before).toBeNull();
    expect(noneRes.element?.hit?.after).toBeNull();
    expect(noneRes.warnings.join("\n")).toContain("(hit text omitted)");
    expect(JSON.stringify(noneRes)).not.toContain("cfut_");
    expect(JSON.stringify(noneRes)).not.toContain("cfat_");

    const secrets = new SecretRegistry();
    secrets.register({ name: "MY_TOK", value: FAKE_CFUT });
    const fullRun = setupDirect({ secrets });
    const fullRes = await click(fullRun.ctx, {
      target: { selector: "button" },
      dispatch: "direct",
      mode: "scoped_snapshot",
      settleMs: 0,
      deadlineMs: 5_000,
    });
    expect(fullRes.ok).toBe(true);
    expect(fullRes.warnings.join("\n")).toContain("<MY_TOK>");
    expect(JSON.stringify(fullRes)).not.toContain("cfut_");
    expect(JSON.stringify(fullRes)).not.toContain("cfat_");

    const raisedRun = setupDirect({ permissionRaised: true });
    const raisedRes = await click(raisedRun.ctx, {
      target: { selector: "button" },
      dispatch: "direct",
      mode: "full",
      settleMs: 0,
      deadlineMs: 5_000,
    });
    expect(raisedRes.ok).toBe(false);
    expect(raisedRes.warnings.some((w) => w.includes("elementFromPoint"))).toBe(false);
    expect(JSON.stringify(raisedRes)).not.toContain("cfut_");
    expect(JSON.stringify(raisedRes)).not.toContain("cfat_");
  });
});

describe("resultText, probeAfter, and redactArgs token redaction", () => {
  it("redacts cfut_ and cfat_ in resultText while keeping safe labels", () => {
    expect(resultText("Confirm order", PLAIN_CUT)).toBe("Confirm order");
    expect(resultText(`Dialog ${FAKE_CFUT}`, PLAIN_CUT)).toBe("Dialog [REDACTED:cf-token]");
  });

  it("redacts tokens and honours omitDisplayText in native probeAfter", async () => {
    let lastWant: Record<string, unknown> | undefined;
    const elements = {
      resolve: async () => ({ kind: "resolved", el: {} }),
      probe: async (_el: unknown, want: Record<string, unknown>) => {
        lastWant = want;
        return { kind: "ok", value: FAKE_CFUT, text: FAKE_CFAT };
      },
    } as never;
    const shown = await probeAfter(elements, { ref: "e1" });
    expect(lastWant?.text).toBe(true);
    expect(shown?.value).toBe("[REDACTED:cf-token]");
    expect(shown?.displayText).toBe("[REDACTED:cf-token]");

    const omitted = await probeAfter(elements, { ref: "e1" }, { omitDisplayText: true });
    expect(lastWant?.text).toBe(false);
    expect(omitted?.displayText).toBeUndefined();
    expect(omitted?.value).toBe("[REDACTED:cf-token]");
  });

  it("redacts cfut_ tokens in diagnostics redactArgs while preserving URL sanitization", () => {
    const out = redactArgs({
      url: "https://dash.example.test/tokens?secret=abc",
      note: `token ${FAKE_CFUT}`,
    });
    expect(out.url).toBe("https://dash.example.test/tokens?…");
    expect(out.note).toBe("token [REDACTED:cf-token]");
  });
});
