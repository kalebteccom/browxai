// Post-wiring behaviour that depends on who owns the browser and its tabs, and on
// what a person answers an `ask-human` picker with.

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PostWireDeps } from "../engine/registry.js";
import type { SessionEntry } from "./registry.js";
import { DialogPolicyState } from "./dialog.js";
import { FsPickerPolicyState } from "./fs-picker.js";

const seedPopup = vi.fn(async (_page: unknown) => undefined);
const reapply = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("./emulation.js", () => ({ reapplyAll: reapply }));

import { wireContext } from "./playwright-post-wire.js";

type Binding = (source: unknown, payload: string) => Promise<string>;

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "bx-post-wire-"));
  reapply.mockClear();
  seedPopup.mockClear();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

async function wire(mode: "attached" | "incognito", answer?: unknown) {
  const bindings = new Map<string, Binding>();
  const context = Object.assign(new EventEmitter(), {
    pages: () => [],
    addInitScript: vi.fn(async () => undefined),
    exposeBinding: vi.fn(async (name: string, fn: Binding) => void bindings.set(name, fn)),
    clearPermissions: vi.fn(async () => undefined),
    grantPermissions: vi.fn(async () => undefined),
    newCDPSession: vi.fn(async () => ({})),
  });
  const page = Object.assign(new EventEmitter(), {
    context: () => context,
    evaluate: vi.fn(async () => undefined),
    opener: async () => null,
    exposeBinding: context.exposeBinding,
    addInitScript: context.addInitScript,
  });
  const skip = { hasContext: () => true, current: () => ({ mode: "allow" }) };
  const e = {
    mode,
    session: { engine: "chromium", playwright: () => ({ page, context }) },
    console: { attach: () => () => undefined },
    bridge: {
      attach: async () => undefined,
      newTicket: () => "t1",
      humanHint: () => "hint",
      awaitSignal: async () => ({ data: answer }),
    },
    dialog: new DialogPolicyState(),
    permission: { hasContext: () => true, modeFor: () => "allow" },
    notification: skip,
    fsPicker: answer ? new FsPickerPolicyState({ mode: "ask-human" }) : skip,
    downloads: { isCapturing: () => false },
    webDeviceEmulation: skip,
    deviceEmulation: {},
    seededRandom: { applyToPopup: seedPopup },
    wsInteractive: { install: async () => undefined },
    workers: { installPageWrapper: async () => undefined, scopeToTab: () => undefined },
    secrets: null,
  } as unknown as SessionEntry;
  const deps = {
    caps: { enabled: new Set() },
    configStore: { resolve: () => ({ hideOverlaySelectors: [] }) },
    workspace: { root },
  } as unknown as PostWireDeps;
  await wireContext(e, e.session, deps, []);
  return { context, page, bindings, entry: e };
}

describe("an ask-human picker answer", () => {
  async function pick(files: unknown[]) {
    const { page, bindings } = await wire("incognito", {
      kind: "fs_picker_respond",
      value: { files },
    });
    const check = bindings.get("__browx_fs_picker_check")!;
    const reply = await check({ page }, JSON.stringify({ api: "showOpenFilePicker" }));
    return JSON.parse(reply) as { decision: string; files?: Array<Record<string, string>> };
  }

  it("reads a workspace `path` for an open picker", async () => {
    writeFileSync(join(root, "a.txt"), "hello");
    const reply = await pick([{ path: "a.txt" }]);
    expect(reply.decision).toBe("allow");
    expect(reply.files?.[0]).toMatchObject({
      name: "a.txt",
      contents: Buffer.from("hello").toString("base64"),
    });
  });

  it("denies an answer that fs_picker_respond would refuse", async () => {
    expect((await pick([{ name: "no-source.txt" }])).decision).toBe("deny");
    expect((await pick([{ path: "missing.txt" }])).decision).toBe("deny");
  });
});

describe("permission grants at open", () => {
  it.each([
    { mode: "attached" as const, calls: 0 },
    { mode: "incognito" as const, calls: 1 },
  ])("$mode: changes the context's grants $calls time(s)", async ({ mode, calls }) => {
    const { context } = await wire(mode);
    expect(context.clearPermissions).toHaveBeenCalledTimes(calls);
    expect(context.grantPermissions).toHaveBeenCalledTimes(calls);
  });
});

describe("emulation reapplied to new tabs", () => {
  const tab = (opener: unknown) =>
    Object.assign(new EventEmitter(), { opener: async () => opener, isClosed: () => false });

  it("attached: only popups of the session's own tab", async () => {
    const { context, page } = await wire("attached");
    const popup = tab(page);
    const nested = tab(popup);
    const foreign = tab(null);
    const otherPopup = tab(foreign);
    for (const p of [foreign, otherPopup, popup, nested]) context.emit("page", p);
    await vi.waitFor(() => expect(reapply).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 10));
    expect(context.newCDPSession.mock.calls).toEqual([[popup], [nested]]);
    expect(seedPopup.mock.calls).toEqual([[popup], [nested]]);
  });

  it("attached: lists the open popups of its own tab for a later change", async () => {
    const { context, page, entry } = await wire("attached");
    const popup = tab(page);
    const nested = tab(popup);
    const closed = tab(page);
    for (const p of [tab(null), popup, nested, closed]) context.emit("page", p);
    await vi.waitFor(() => expect(reapply).toHaveBeenCalledTimes(3));
    closed.emit("close");
    // The opener of `nested` is gone, and it is still the session's.
    nested.opener = async () => null;
    const seen: unknown[] = [];
    await entry.popups!.each(async (p) => void seen.push(p));
    expect(seen).toEqual([popup, nested]);
  });

  it("managed: every new tab", async () => {
    const { context, entry } = await wire("incognito");
    context.emit("page", tab(null));
    expect(entry.popups).toBeUndefined();
    await vi.waitFor(() => expect(reapply).toHaveBeenCalledTimes(1));
    // The init script on its own context covers a new tab.
    expect(seedPopup).not.toHaveBeenCalled();
  });
});
