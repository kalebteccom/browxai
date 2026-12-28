// The page-side writable, run here against a fake `window`: what each call hands
// the write binding, and in which order.

import { describe, it, expect } from "vitest";
import { FS_PICKER_PAGE_SCRIPT } from "./fs-picker-page-script.js";

interface Sent {
  op: string;
  data: unknown;
}

interface Writable {
  write(data: unknown): Promise<unknown>;
  close(): Promise<unknown>;
}

async function openWritable(): Promise<{ writable: Writable; sent: Sent[] }> {
  const sent: Sent[] = [];
  const window: Record<string, unknown> = {
    __browx_fs_picker_check: async () =>
      JSON.stringify({ decision: "allow", files: [{ handleId: "h1", name: "out.bin" }] }),
    __browx_fs_picker_write: async (payload: string) => {
      const { op, data } = JSON.parse(payload) as Sent;
      sent.push({ op, data });
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  new Function("window", `return ${FS_PICKER_PAGE_SCRIPT}`)(window);
  const pick = window.showSaveFilePicker as () => Promise<{
    createWritable(): Promise<Writable>;
  }>;
  const writable = await (await pick()).createWritable();
  sent.length = 0;
  return { writable, sent };
}

const bytesOf = (s: Sent): Buffer => Buffer.from(String(s.data).slice("b64:".length), "base64");

describe("fs-picker writable", () => {
  it("sends the bytes of a Blob, bare or in a write command", async () => {
    const { writable, sent } = await openWritable();
    await writable.write(new Blob(["bare"]));
    await writable.write({ type: "write", data: new Blob(["wrapped"]) });
    expect(sent.map((s) => bytesOf(s).toString())).toEqual(["bare", "wrapped"]);
  });

  it("keeps the order of calls that were not awaited", async () => {
    const { writable, sent } = await openWritable();
    await Promise.all([writable.write(new Blob(["one"])), writable.write("two"), writable.close()]);
    expect(sent.map((s) => s.op)).toEqual(["write", "write", "close"]);
    expect(bytesOf(sent[0]!).toString()).toBe("one");
    expect(sent[1]!.data).toBe("two");
  });

  it("encodes a chunk of several megabytes whole", async () => {
    const { writable, sent } = await openWritable();
    const chunk = new Uint8Array(3 * 1024 * 1024 + 7).map((_, i) => i % 251);
    await writable.write(chunk);
    expect(bytesOf(sent[0]!).equals(Buffer.from(chunk))).toBe(true);
  });
});
