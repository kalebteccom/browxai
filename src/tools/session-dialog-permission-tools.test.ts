// `set_permission_policy` / `set_fs_picker_policy` refuse to move a policy off
// `ask-human` unless `human-gate-override` is active. Browser-free: the policy
// state classes are real, the session and gate are stubs. The real-Chromium
// proof lives in test/keystone/ask-human-gate.keystone.test.ts.

import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { z } from "zod";
import {
  prepareFsPickerRespondFiles,
  registerSessionDialogPermissionTools,
} from "./session-dialog-permission-tools.js";
import { PermissionPolicyState } from "../session/permission-policy.js";
import {
  FsPickerPolicyState,
  MAX_FS_PICKER_FILES,
  MAX_FS_PICKER_QUEUE_DEPTH,
} from "../session/fs-picker-policy.js";
import { newEmulationState } from "../session/emulation.js";
import type { Capability } from "../util/capabilities.js";
import type { SessionEntry } from "../session/registry.js";
import type { ToolResponse } from "./host.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;

function setup(opts: {
  override: boolean;
  permission?: object;
  fsPicker?: object;
  workspaceRoot?: string;
}) {
  const handlers: Record<string, Handler> = {};
  const permission = new PermissionPolicyState(opts.permission as never);
  const fsPicker = new FsPickerPolicyState(opts.fsPicker as never);
  const entry = {
    id: "default",
    mode: "incognito",
    permission,
    fsPicker,
    deviceEmulation: newEmulationState(),
    session: {
      engine: "chromium",
      playwright: () => ({
        page: {},
        context: {
          clearPermissions: async () => undefined,
          grantPermissions: async () => undefined,
          newCDPSession: async () => ({ send: async () => undefined, detach: async () => {} }),
        },
      }),
    },
  } as unknown as SessionEntry;
  const active = new Set<Capability>(["read", "navigation", "action", "human"]);
  if (opts.override) active.add("human-gate-override");
  const host = {
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
    gateCheck: (tool: string, extra?: readonly Capability[], reason?: string) => {
      for (const cap of extra ?? []) {
        if (active.has(cap)) continue;
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify({
                ok: false,
                tool,
                requiredCapability: cap,
                ...(reason ? { reason } : {}),
              }),
            },
          ],
        };
      }
      return null;
    },
    entryFor: async () => entry,
    workspace: { root: opts.workspaceRoot ?? "/nonexistent" },
  } as unknown as Parameters<typeof registerSessionDialogPermissionTools>[0];
  registerSessionDialogPermissionTools(host);
  return { handlers, permission, fsPicker };
}

const body = (r: ToolResponse) =>
  JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;

describe("set_permission_policy — ask-human gate", () => {
  it("refuses to leave ask-human without the capability and changes nothing", async () => {
    const { handlers, permission } = setup({ override: false, permission: { mode: "ask-human" } });
    const r = body(await handlers.set_permission_policy!({ mode: "allow" }));
    expect(r.ok).toBe(false);
    expect(r.requiredCapability).toBe("human-gate-override");
    expect(r.reason).toMatch(/off "ask-human"/);
    expect(permission.current()).toEqual({ mode: "ask-human" });
  });

  it("refuses a per-permission override that replaces an ask-human default", async () => {
    const { handlers, permission } = setup({ override: false, permission: { mode: "ask-human" } });
    const r = body(
      await handlers.set_permission_policy!({
        mode: "ask-human",
        perPermission: { camera: "allow" },
      }),
    );
    expect(r.requiredCapability).toBe("human-gate-override");
    expect(permission.current()).toEqual({ mode: "ask-human" });
  });

  it("refuses to replace a per-permission ask-human", async () => {
    const { handlers, permission } = setup({
      override: false,
      permission: { mode: "raise", perPermission: { camera: "ask-human" } },
    });
    const r = body(await handlers.set_permission_policy!({ mode: "allow" }));
    expect(r.requiredCapability).toBe("human-gate-override");
    expect(permission.modeFor("camera")).toBe("ask-human");
  });

  it("allows leaving ask-human when the operator enabled the capability", async () => {
    const { handlers, permission } = setup({ override: true, permission: { mode: "ask-human" } });
    const r = body(await handlers.set_permission_policy!({ mode: "allow" }));
    expect(r.ok).toBe(true);
    expect(permission.current().mode).toBe("allow");
  });
});

describe("set_fs_picker_policy — ask-human gate", () => {
  it("refuses to leave ask-human without the capability and changes nothing", async () => {
    const { handlers, fsPicker } = setup({ override: false, fsPicker: { mode: "ask-human" } });
    const r = body(await handlers.set_fs_picker_policy!({ mode: "allow" }));
    expect(r.ok).toBe(false);
    expect(r.requiredCapability).toBe("human-gate-override");
    expect(fsPicker.current()).toEqual({ mode: "ask-human" });
  });

  it("refuses to replace a per-API ask-human, including through perAPI", async () => {
    const { handlers, fsPicker } = setup({
      override: false,
      fsPicker: { mode: "raise", perAPI: { showSaveFilePicker: "ask-human" } },
    });
    expect(body(await handlers.set_fs_picker_policy!({ mode: "deny" })).requiredCapability).toBe(
      "human-gate-override",
    );
    expect(
      body(
        await handlers.set_fs_picker_policy!({
          mode: "raise",
          perAPI: { showSaveFilePicker: "allow" },
        }),
      ).requiredCapability,
    ).toBe("human-gate-override");
    expect(fsPicker.modeFor("showSaveFilePicker")).toBe("ask-human");
  });

  it("allows leaving ask-human when the operator enabled the capability", async () => {
    const { handlers, fsPicker } = setup({ override: true, fsPicker: { mode: "ask-human" } });
    expect(body(await handlers.set_fs_picker_policy!({ mode: "allow" })).ok).toBe(true);
    expect(fsPicker.current().mode).toBe("allow");
  });
});

describe("fs_picker_respond bounded reads and directory handling", () => {
  it("stages showDirectoryPicker with a workspace directory without calling readFileSync on it", async () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-fsp-"));
    try {
      mkdirSync(join(ws, "docs"));
      const { handlers, fsPicker } = setup({ override: false, workspaceRoot: ws });
      const res = body(
        await handlers.fs_picker_respond!({
          api: "showDirectoryPicker",
          files: [{ path: "docs" }],
        }),
      );
      expect(res.ok).toBe(true);
      const queued = fsPicker.dequeueResponse("showDirectoryPicker");
      expect(queued?.[0]?.name).toBe("docs");
      expect(queued?.[0]?.contents).toBeUndefined();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("skips readFileSync for showDirectoryPicker and showSaveFilePicker (helper level)", () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-fsp-dir-"));
    try {
      mkdirSync(join(ws, "picked-dir"));
      const dirPrepared = prepareFsPickerRespondFiles(ws, "showDirectoryPicker", [
        { path: "picked-dir" },
      ]);
      expect(dirPrepared).toEqual([{ path: "picked-dir" }]);

      const savePrepared = prepareFsPickerRespondFiles(ws, "showSaveFilePicker", [
        { path: "not-created-yet.txt" },
      ]);
      expect(savePrepared).toEqual([{ path: "not-created-yet.txt" }]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")(
    "refuses a symlink target on showOpenFilePicker",
    async () => {
      const ws = mkdtempSync(join(tmpdir(), "browx-fsp-"));
      try {
        const real = join(ws, "real.txt");
        writeFileSync(real, "hello", "utf8");
        symlinkSync(real, join(ws, "link.txt"));
        const { handlers } = setup({ override: false, workspaceRoot: ws });
        const res = body(
          await handlers.fs_picker_respond!({
            api: "showOpenFilePicker",
            files: [{ path: "link.txt" }],
          }),
        );
        expect(res.ok).toBe(false);
        expect(String(res.error)).toMatch(/symbolic link/);
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    },
  );

  it("rejects directories, oversize files, and >64 files for showOpenFilePicker", () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-fsp-open-"));
    try {
      mkdirSync(join(ws, "adir"));
      writeFileSync(join(ws, "six.bin"), "123456");

      expect(() =>
        prepareFsPickerRespondFiles(ws, "showOpenFilePicker", [{ path: "adir" }]),
      ).toThrow(/must be a regular file/);

      expect(() =>
        prepareFsPickerRespondFiles(ws, "showOpenFilePicker", [{ path: "six.bin" }], 5),
      ).toThrow(/per-file limit/);

      expect(() =>
        prepareFsPickerRespondFiles(
          ws,
          "showOpenFilePicker",
          [{ path: "six.bin" }, { path: "six.bin" }],
          10,
        ),
      ).toThrow(/total files size exceeds/);

      expect(() =>
        prepareFsPickerRespondFiles(
          ws,
          "showOpenFilePicker",
          [{ contents: Buffer.from("123456").toString("base64"), name: "a.bin" }],
          5,
        ),
      ).toThrow(/per-file limit/);

      expect(() =>
        prepareFsPickerRespondFiles(
          ws,
          "showOpenFilePicker",
          [
            { contents: Buffer.from("123456").toString("base64"), name: "a.bin" },
            { contents: Buffer.from("123456").toString("base64"), name: "b.bin" },
          ],
          10,
        ),
      ).toThrow(/total files size exceeds/);

      const tooMany = Array.from({ length: MAX_FS_PICKER_FILES + 1 }, () => ({
        contents: "AA==",
        name: "x.bin",
      }));
      expect(() => prepareFsPickerRespondFiles(ws, "showOpenFilePicker", tooMany)).toThrow(
        /cannot contain more than 64 entries/,
      );
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  it("caps FsPickerPolicyState.pushResponse queue depth per API", () => {
    const state = new FsPickerPolicyState({ mode: "allow" });
    for (let i = 0; i < MAX_FS_PICKER_QUEUE_DEPTH; i++) {
      state.pushResponse("showOpenFilePicker", [{ contents: "AA==", name: `f${i}` }]);
    }
    expect(() =>
      state.pushResponse("showOpenFilePicker", [{ contents: "AA==", name: "overflow" }]),
    ).toThrow(/queue for showOpenFilePicker is full/);
    // Independent API queue still accepts entries.
    expect(() => state.pushResponse("showSaveFilePicker", [{ path: "out.txt" }])).not.toThrow();
  });

  it("allows a trailing 0-byte regular file when remainingBytes is 0 and rejects whitespace-padded contents", () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-fsp-edge-"));
    try {
      writeFileSync(join(ws, "exact.bin"), "12345");
      writeFileSync(join(ws, "empty.bin"), "");
      const out = prepareFsPickerRespondFiles(
        ws,
        "showOpenFilePicker",
        [{ path: "exact.bin" }, { path: "empty.bin" }],
        5,
      );
      expect(out).toHaveLength(2);
      expect(out[1]?.contents).toBe("");

      expect(() =>
        prepareFsPickerRespondFiles(
          ws,
          "showOpenFilePicker",
          [{ contents: " ".repeat(2048), name: "pad.bin" }],
          5,
        ),
      ).toThrow(/per-file limit/);

      expect(() =>
        prepareFsPickerRespondFiles(
          ws,
          "showOpenFilePicker",
          [
            { contents: " ".repeat(600), name: "pad1.bin" },
            { contents: " ".repeat(600), name: "pad2.bin" },
          ],
          500,
        ),
      ).toThrow(/total files size exceeds/);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("policy setters — atomic against unavailable Playwright context and invalid dialog text", () => {
  it("set_permission_policy does not mutate state when requirePlaywright throws", async () => {
    const handlers: Record<string, Handler> = {};
    const permission = new PermissionPolicyState({ mode: "deny" });
    const entry = {
      id: "no-pw",
      mode: "incognito",
      permission,
      fsPicker: new FsPickerPolicyState({ mode: "deny" }),
      session: { engine: "safari" },
    } as unknown as SessionEntry;
    const host = {
      z,
      register: (name: string, _def: unknown, handler: Handler) => {
        handlers[name] = handler;
      },
      gateCheck: () => null,
      entryFor: async () => entry,
      workspace: { root: "/nonexistent" },
    } as unknown as Parameters<typeof registerSessionDialogPermissionTools>[0];
    registerSessionDialogPermissionTools(host);
    const res = body(await handlers.set_permission_policy!({ mode: "allow" }));
    expect(res.ok).toBe(false);
    expect(permission.current().mode).toBe("deny");
  });

  it("set_permission_policy forgets the grants it cleared", async () => {
    const handlers: Record<string, Handler> = {};
    const context = {
      clearPermissions: vi.fn(async () => undefined),
      grantPermissions: vi.fn(async () => undefined),
    };
    const permissions = new Map([["https://a.example", ["notifications"]]]);
    const entry = {
      id: "grants",
      mode: "incognito",
      permission: new PermissionPolicyState({ mode: "deny" }),
      deviceEmulation: { permissions },
      session: { engine: "chromium", playwright: () => ({ context }) },
    } as unknown as SessionEntry;
    const host = {
      z,
      register: (name: string, _def: unknown, handler: Handler) => {
        handlers[name] = handler;
      },
      gateCheck: () => null,
      entryFor: async () => entry,
      workspace: { root: "/nonexistent" },
    } as unknown as Parameters<typeof registerSessionDialogPermissionTools>[0];
    registerSessionDialogPermissionTools(host);
    const res = body(await handlers.set_permission_policy!({ mode: "ask-human" }));
    expect(res.ok).toBe(true);
    expect(permissions.size).toBe(0);
  });

  it("set_dialog_policy rejects non-string text for accept-prompt-with", async () => {
    const handlers: Record<string, Handler> = {};
    const entry = {
      id: "dlg",
      mode: "incognito",
      dialog: { set: () => ({ mode: "accept-prompt-with", text: "" }) },
    } as unknown as SessionEntry;
    const host = {
      z,
      register: (name: string, _def: unknown, handler: Handler) => {
        handlers[name] = handler;
      },
      gateCheck: () => null,
      entryFor: async () => entry,
      workspace: { root: "/nonexistent" },
    } as unknown as Parameters<typeof registerSessionDialogPermissionTools>[0];
    registerSessionDialogPermissionTools(host);
    const res = body(await handlers.set_dialog_policy!({ mode: "accept-prompt-with", text: null }));
    expect(res.ok).toBe(false);
    expect(String(res.error)).toMatch(/requires `text`/);
  });
});
