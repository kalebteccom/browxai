// The save-picker write binding takes a truncate size and write chunks from the
// page. Both are capped: a bad or oversized size is refused before anything is
// allocated or written, and one handle cannot send more than the cap in total.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext } from "playwright-core";
import { FsPickerPolicyState, attachFsPickerPolicy } from "./fs-picker.js";
import { MAX_FS_PICKER_FILE_BYTES } from "./fs-picker-attach.js";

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
