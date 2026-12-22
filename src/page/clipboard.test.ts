import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess, spawn } from "node:child_process";
import { encodeWin32ClipboardUtf16Le, osClipboardWrite } from "./clipboard.js";

function makeFakeSpawn() {
  const calls: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
  let written: Buffer | string | undefined;
  const fakeSpawn = ((cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
    calls.push({ cmd, args, opts });
    const cp = new EventEmitter() as unknown as ChildProcess & {
      stdin: { end: (data: Buffer | string) => void };
    };
    cp.stdin = {
      on: () => undefined,
      end: (data: Buffer | string) => {
        written = data;
        queueMicrotask(() => cp.emit("close", 0));
      },
    } as never;
    return cp;
  }) as unknown as typeof spawn;
  return { fakeSpawn, calls, getWritten: () => written };
}

describe("osClipboardWrite (win32)", () => {
  it("spawns validated %SystemRoot%\\System32\\clip.exe with windowsHide and UTF-16LE BOM", async () => {
    const { fakeSpawn, calls, getWritten } = makeFakeSpawn();
    const text = "café 日本語 🚀";
    const res = await osClipboardWrite(text, {
      platform: "win32",
      env: { SystemRoot: "D:\\Windows" },
      spawn: fakeSpawn,
    });
    expect(res).toEqual({ ok: true, tool: "D:\\Windows\\System32\\clip.exe" });
    expect(calls).toEqual([
      {
        cmd: "D:\\Windows\\System32\\clip.exe",
        args: [],
        opts: { stdio: ["pipe", "ignore", "ignore"], windowsHide: true },
      },
    ]);
    const buf = getWritten();
    expect(Buffer.isBuffer(buf)).toBe(true);
    const raw = buf as Buffer;
    expect(raw.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    expect(raw.subarray(2).toString("utf16le")).toBe(text);
    expect(raw).toEqual(encodeWin32ClipboardUtf16Le(text));
  });

  it("falls back to C:\\Windows\\System32\\clip.exe when SystemRoot is unset or invalid", async () => {
    const { fakeSpawn, calls } = makeFakeSpawn();
    const res = await osClipboardWrite("hello", {
      platform: "win32",
      env: { SystemRoot: "\\\\evil\\share" },
      spawn: fakeSpawn,
    });
    expect(res).toEqual({ ok: true, tool: "C:\\Windows\\System32\\clip.exe" });
    expect(calls[0]!.cmd).toBe("C:\\Windows\\System32\\clip.exe");
  });
});

describe("osClipboardWrite with a tool that quits before reading its input", () => {
  it("reports the exit code when the write fails with EPIPE", async () => {
    const quits = (() => {
      const cp = new EventEmitter() as unknown as ChildProcess;
      const stdin = new EventEmitter() as EventEmitter & { end: () => void };
      // An EventEmitter throws on an `error` event nobody listens to, as a real socket does.
      stdin.end = () => {
        stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
        queueMicrotask(() => cp.emit("close", 1));
      };
      cp.stdin = stdin as never;
      return cp;
    }) as unknown as typeof spawn;
    expect(await osClipboardWrite("text", { platform: "linux", spawn: quits })).toEqual({
      ok: false,
      tool: "xclip",
      error: "exit 1",
    });
  });
});
