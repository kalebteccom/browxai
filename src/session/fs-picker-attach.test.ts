// The save-picker write binding takes a truncate size and write chunks from the
// page. Both are capped: a bad or oversized size is refused before anything is
// allocated or written, and one handle cannot send more than the cap in total.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import { FsPickerPolicyState, attachFsPickerPolicy } from "./fs-picker.js";
import {
  MAX_FS_PICKER_FILE_BYTES,
  MAX_FS_PICKER_HANDLES,
  rememberHandle,
  type WritableTarget,
} from "./fs-picker-attach.js";
import { BindingGuard, DEFAULT_BUDGETS } from "./binding-guard.js";

type Binding = (source: unknown, payload: string) => unknown;

function fakeContext(bindings: Map<string, Binding>): BrowserContext {
  return {
    exposeBinding: async (name: string, fn: Binding) => {
      bindings.set(name, fn);
    },
    addInitScript: async () => undefined,
    pages: () => [],
  } as unknown as BrowserContext;
}

let root: string;
let write: (op: string, data?: string | null) => Promise<unknown>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "browx-fs-picker-cap-"));
  const bindings = new Map<string, Binding>();
  const state = new FsPickerPolicyState({ mode: "allow" });
  state.pushResponse("showSaveFilePicker", [{ path: "out/save.bin" }]);
  await attachFsPickerPolicy(fakeContext(bindings), state, root, async () => null);
  const page = {};
  const check = (await bindings.get("__browx_fs_picker_check")!(
    { page },
    JSON.stringify({ api: "showSaveFilePicker" }),
  )) as string;
  const handleId = (JSON.parse(check) as { files: Array<{ handleId: string }> }).files[0]!.handleId;
  const binding = bindings.get("__browx_fs_picker_write")!;
  write = async (op, data = null) => binding({ page }, JSON.stringify({ handleId, op, data }));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const file = () => join(root, "out/save.bin");

describe("fs-picker truncate size", () => {
  for (const bad of ["-1", "NaN", "Infinity", "-Infinity", "1.5", "9007199254740993", "1e300"]) {
    it(`refuses ${bad}`, async () => {
      await expect(write("truncate", bad)).rejects.toThrow(/truncate refused/);
      expect(existsSync(file())).toBe(false);
    });
  }

  it("refuses a size over the cap without writing", async () => {
    await expect(write("truncate", String(MAX_FS_PICKER_FILE_BYTES + 1))).rejects.toThrow(
      /capped at/,
    );
    expect(existsSync(file())).toBe(false);
  });

  it("sets the file length for a size within the cap", async () => {
    await write("truncate", "4096");
    expect(statSync(file()).size).toBe(4096);
    await write("write", "abc");
    expect(statSync(file()).size).toBe(4099);
    await write("truncate", "2");
    expect(statSync(file()).size).toBe(2);
    await write("truncate");
    expect(statSync(file()).size).toBe(0);
  });

  it("accepts exactly the cap", async () => {
    await write("truncate", String(MAX_FS_PICKER_FILE_BYTES));
    expect(statSync(file()).size).toBe(MAX_FS_PICKER_FILE_BYTES);
  });
});

describe("fs-picker cumulative write cap", () => {
  const MiB = 1024 * 1024;
  const chunk = "b64:" + Buffer.alloc(10 * MiB).toString("base64");

  it("refuses the write that would take one handle past the cap", async () => {
    for (let i = 0; i < 5; i++) await write("write", chunk);
    expect(statSync(file()).size).toBe(50 * MiB);
    await expect(write("write", "x")).rejects.toThrow(/capped at/);
    expect(statSync(file()).size).toBe(50 * MiB);
  });

  it("counts bytes across truncates, so rewriting cannot reset the budget", async () => {
    for (let i = 0; i < 4; i++) await write("write", chunk);
    await write("truncate", "0");
    await write("write", chunk);
    await expect(write("write", chunk)).rejects.toThrow(/capped at/);
    expect(statSync(file()).size).toBe(10 * MiB);
  });

  it("refuses a write that would grow a truncated file past the cap", async () => {
    await write("truncate", String(MAX_FS_PICKER_FILE_BYTES - 1));
    await write("write", "x");
    await expect(write("write", "x")).rejects.toThrow(/capped at/);
    expect(statSync(file()).size).toBe(MAX_FS_PICKER_FILE_BYTES);
  });
});

describe("fs-picker createWritable", () => {
  let writer: (n: number, op: string, data?: string | null) => Promise<unknown>;

  beforeEach(async () => {
    const bindings = new Map<string, Binding>();
    const state = new FsPickerPolicyState({ mode: "allow" });
    state.pushResponse("showSaveFilePicker", [{ path: "out/save.bin" }]);
    await attachFsPickerPolicy(fakeContext(bindings), state, root, async () => null);
    const page = {};
    const check = (await bindings.get("__browx_fs_picker_check")!(
      { page },
      JSON.stringify({ api: "showSaveFilePicker" }),
    )) as string;
    const handleId = (JSON.parse(check) as { files: Array<{ handleId: string }> }).files[0]!
      .handleId;
    const binding = bindings.get("__browx_fs_picker_write")!;
    writer = async (n, op, data = null) =>
      binding({ page }, JSON.stringify({ handleId, writer: n, op, data }));
  });

  const text = () => readFileSync(file(), "utf8");

  async function writeFirst(): Promise<void> {
    await writer(1, "open");
    await writer(1, "write", "first");
  }

  it("starts over after close()", async () => {
    await writeFirst();
    await writer(1, "close");
    await writer(2, "open");
    await writer(2, "write", "second");
    await writer(2, "close");
    expect(text()).toBe("second");
  });

  it("starts over without close()", async () => {
    await writeFirst();
    await writer(2, "open");
    await writer(2, "write", "second");
    expect(text()).toBe("second");
  });

  it("keeps the existing data when asked, and writes after it", async () => {
    await writeFirst();
    await writer(2, "open", "keep");
    await writer(2, "write", "+more");
    expect(text()).toBe("first+more");
  });

  it("ignores close() and abort() of an older writable, and rejects its writes", async () => {
    await writeFirst();
    await writer(2, "open");
    await writer(1, "close");
    await writer(1, "abort");
    await expect(writer(1, "write", "stale")).rejects.toThrow(/replaced/);
    await expect(writer(1, "truncate", "0")).rejects.toThrow(/replaced/);
    await writer(2, "write", "second");
    expect(text()).toBe("second");
  });

  it("rejects a new writable on a handle that had a chunk shed", async () => {
    const tight = new BindingGuard({
      budgets: {
        ...DEFAULT_BUDGETS,
        write: { ...DEFAULT_BUDGETS.write, burst: 2, refillPerSec: 0 },
      },
    });
    const bindings = new Map<string, Binding>();
    const state = new FsPickerPolicyState({ mode: "allow" });
    state.pushResponse("showSaveFilePicker", [{ path: "out/shed.bin" }]);
    await attachFsPickerPolicy(fakeContext(bindings), state, root, async () => null, tight);
    const page = {};
    const check = (await bindings.get("__browx_fs_picker_check")!(
      { page },
      JSON.stringify({ api: "showSaveFilePicker" }),
    )) as string;
    const handleId = (JSON.parse(check) as { files: Array<{ handleId: string }> }).files[0]!
      .handleId;
    const binding = bindings.get("__browx_fs_picker_write")!;
    const send = (op: string, n: number, from: object = page) =>
      binding({ page: from }, JSON.stringify({ handleId, writer: n, op, data: "x" }));
    await send("open", 1);
    await send("write", 1);
    void send("write", 1); // over budget: shed, never settles
    // Another page has its own budget, so this call reaches the handler.
    await expect((async () => send("open", 2, {}))()).rejects.toThrow(/dropped/);
  });

  it("holds the byte total across writables", async () => {
    const chunk = "b64:" + Buffer.alloc(10 * 1024 * 1024).toString("base64");
    for (let n = 1; n <= 5; n++) {
      await writer(n, "open");
      await writer(n, "write", chunk);
    }
    await writer(6, "open");
    await expect(writer(6, "write", "x")).rejects.toThrow(/capped at/);
  });
});

describe("fs-picker handle map cap", () => {
  // A guard with no call budget limit, so the test can mint handles quickly.
  const roomy = new BindingGuard({
    budgets: {
      ...DEFAULT_BUDGETS,
      decision: { ...DEFAULT_BUDGETS.decision, burst: 1e9, maxInFlight: 1e9, frameBurst: 0 },
    },
  });

  async function setup(): Promise<{
    open: () => Promise<string>;
    save: () => Promise<string>;
    write: (handleId: string, op: string, data?: string) => Promise<unknown>;
    state: FsPickerPolicyState;
  }> {
    const bindings = new Map<string, Binding>();
    const state = new FsPickerPolicyState({ mode: "allow" });
    await attachFsPickerPolicy(fakeContext(bindings), state, root, async () => null, roomy);
    const page = {};
    const check = bindings.get("__browx_fs_picker_check")!;
    const pick = async (api: string) =>
      (
        JSON.parse((await check({ page }, JSON.stringify({ api }))) as string) as {
          files: Array<{ handleId: string }>;
        }
      ).files[0]!.handleId;
    const w = bindings.get("__browx_fs_picker_write")!;
    return {
      open: () => pick("showOpenFilePicker"),
      save: async () => {
        state.pushResponse("showSaveFilePicker", [{ path: "out/kept.bin" }]);
        return pick("showSaveFilePicker");
      },
      write: async (handleId, op, data) =>
        w({ page }, JSON.stringify({ handleId, op, data: data ?? null })),
      state,
    };
  }

  it("keeps an open save handle writable while a page mints read-only handles past the cap", async () => {
    const { open, save, write } = await setup();
    const kept = await save();
    for (let i = 0; i < MAX_FS_PICKER_HANDLES * 2; i++) await open();
    await write(kept, "write", "still here");
    expect(statSync(join(root, "out/kept.bin")).size).toBe("still here".length);
  });

  it("holds the map at the cap: closed handles go first, then read-only, then the oldest", () => {
    const handles = new Map<string, WritableTarget>();
    const mk = (path: string | null, closed = false): WritableTarget => ({
      api: "showSaveFilePicker",
      path,
      truncated: false,
      closed,
      bytesWritten: 0,
      fileBytes: 0,
    });
    rememberHandle(handles, "save-old", mk("/w/a"));
    rememberHandle(handles, "ro", mk(null));
    rememberHandle(handles, "closed", mk("/w/b", true));
    for (let i = 3; i < MAX_FS_PICKER_HANDLES; i++) rememberHandle(handles, `s${i}`, mk("/w/c"));
    expect(handles.size).toBe(MAX_FS_PICKER_HANDLES);
    rememberHandle(handles, "n1", mk("/w/d"));
    expect(handles.has("closed")).toBe(false);
    rememberHandle(handles, "n2", mk("/w/d"));
    expect(handles.has("ro")).toBe(false);
    rememberHandle(handles, "n3", mk("/w/d"));
    expect(handles.has("save-old")).toBe(false);
    expect(handles.size).toBe(MAX_FS_PICKER_HANDLES);
    expect(handles.has("n3")).toBe(true);
  });
});

describe("fs-picker callers and handle ids", () => {
  const frame = (url: string, parent: unknown = null) => ({
    url: () => url,
    parentFrame: () => parent,
  });
  const main = frame("https://app.test/");
  const page = { mainFrame: () => main };

  async function attach() {
    const bindings = new Map<string, Binding>();
    const state = new FsPickerPolicyState({ mode: "allow" });
    state.pushResponse("showSaveFilePicker", [{ path: "out/frame.bin" }]);
    await attachFsPickerPolicy(fakeContext(bindings), state, root, async () => null);
    const call = async (from: unknown) =>
      JSON.parse(
        (await bindings.get("__browx_fs_picker_check")!(
          { page, frame: from },
          JSON.stringify({ api: "showSaveFilePicker" }),
        )) as string,
      ) as { decision: string; files?: Array<{ handleId: string }> };
    return { state, call };
  }

  it("denies a cross-origin frame and keeps the staged file for the page", async () => {
    const { state, call } = await attach();
    expect(await call(frame("https://ads.test/", main))).toEqual({ decision: "deny" });
    expect(state.since(0)).toMatchObject([{ handledAs: "refused" }]);
    expect((await call(frame("about:blank", main))).decision).toBe("allow");
  });

  it("hands out ids a page cannot guess", async () => {
    const { call } = await attach();
    expect((await call(main)).files![0]!.handleId).toMatch(/^h1-[0-9a-f]{24}$/);
  });
});
