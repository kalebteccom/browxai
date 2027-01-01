import { PassThrough } from "node:stream";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ANSWER_GRACE_MS, ClientWatchedStdio } from "./stdio-client-watch.js";

afterEach(() => {
  vi.useRealTimers();
});

async function connected() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const onGone = vi.fn();
  const received: JSONRPCMessage[] = [];
  const t = new ClientWatchedStdio(onGone, stdin, stdout);
  t.onmessage = (m) => void received.push(m);
  await t.start();
  const ask = async (id: number): Promise<void> => {
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" })}\n`);
    await vi.waitFor(() => expect(received).toHaveLength(id));
  };
  const answer = (id: number) => t.send({ jsonrpc: "2.0", id, result: {} });
  /** Everything written so far. One `read()` returns only the first chunk since Node 26. */
  const written = (): string => {
    let out = "";
    for (let chunk; (chunk = stdout.read() as Buffer | null) !== null;) out += String(chunk);
    return out;
  };
  return { stdin, stdout, onGone, ask, answer, written };
}

describe("ClientWatchedStdio", () => {
  it("reports the client gone when its input ends and nothing is owed", async () => {
    const c = await connected();
    await c.ask(1);
    await c.answer(1);
    expect(c.onGone).not.toHaveBeenCalled();
    c.stdin.end();
    await vi.waitFor(() => expect(c.onGone).toHaveBeenCalledWith("standard input closed"));
    expect(c.onGone).toHaveBeenCalledTimes(1);
  });

  it("writes the answers still owed first", async () => {
    const c = await connected();
    await c.ask(1);
    await c.ask(2);
    c.stdin.end();
    await new Promise((r) => setImmediate(r));
    await c.answer(1);
    await new Promise((r) => setImmediate(r));
    expect(c.onGone).not.toHaveBeenCalled();
    await c.answer(2);
    await vi.waitFor(() => expect(c.onGone).toHaveBeenCalledTimes(1));
    expect(c.written()).toContain('"id":2');
  });

  it("waits a bounded time for an answer that never comes", async () => {
    const c = await connected();
    await c.ask(1);
    vi.useFakeTimers();
    c.stdin.emit("end");
    vi.advanceTimersByTime(ANSWER_GRACE_MS - 1);
    expect(c.onGone).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(c.onGone).toHaveBeenCalledTimes(1);
  });

  it("reports the client gone when a write fails, whatever is owed", async () => {
    const c = await connected();
    await c.ask(1);
    c.stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
    expect(c.onGone).toHaveBeenCalledWith("standard output closed");
  });

  it("detaches listeners and suppresses onGone after close()", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const onGone = vi.fn();
    const t = new ClientWatchedStdio(onGone, stdin, stdout);
    await t.start();
    const endBefore = stdin.listenerCount("end");
    const closeBefore = stdin.listenerCount("close");
    const errBefore = stdout.listenerCount("error");
    expect(endBefore).toBeGreaterThan(0);
    expect(closeBefore).toBeGreaterThan(0);
    expect(errBefore).toBeGreaterThan(0);
    await t.close();
    expect(stdin.listenerCount("end")).toBe(endBefore - 1);
    expect(stdin.listenerCount("close")).toBe(closeBefore - 1);
    expect(stdout.listenerCount("error")).toBe(errBefore - 1);
    stdin.end();
    await new Promise((r) => setImmediate(r));
    expect(onGone).not.toHaveBeenCalled();
  });

  it("clears cancelled requests so stdin end finishes promptly", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const onGone = vi.fn();
    const received: JSONRPCMessage[] = [];
    const t = new ClientWatchedStdio(onGone, stdin, stdout);
    t.onmessage = (m) => void received.push(m);
    await t.start();
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`);
    stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 1 },
      })}\n`,
    );
    await vi.waitFor(() => expect(received).toHaveLength(2));
    stdin.end();
    await vi.waitFor(() => expect(onGone).toHaveBeenCalledWith("standard input closed"));
    await t.close();
  });

  it("rejects send() when stdout closes while waiting for drain", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough({ highWaterMark: 1 });
    const onGone = vi.fn();
    const t = new ClientWatchedStdio(onGone, stdin, stdout);
    await t.start();
    const pending = t.send({
      jsonrpc: "2.0",
      id: 1,
      result: { pad: "x".repeat(64) },
    });
    stdout.destroy();
    await expect(pending).rejects.toThrow("standard output closed");
    await t.close();
  });

  it("reports standard output closed when stdout is already ended on stdin EOF", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const onGone = vi.fn();
    const t = new ClientWatchedStdio(onGone, stdin, stdout);
    await t.start();
    stdout.end();
    stdin.end();
    await vi.waitFor(() => expect(onGone).toHaveBeenCalledWith("standard output closed"));
    await t.close();
  });

  it("clears owed request id even if send() throws", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const onGone = vi.fn();
    const received: JSONRPCMessage[] = [];
    const t = new ClientWatchedStdio(onGone, stdin, stdout);
    t.onmessage = (m) => void received.push(m);
    await t.start();
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" })}\n`);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    await expect(
      t.send({ jsonrpc: "2.0", id: 9, result: cyclic } as unknown as JSONRPCMessage),
    ).rejects.toThrow();
    stdin.end();
    await vi.waitFor(() => expect(onGone).toHaveBeenCalledWith("standard input closed"));
    await t.close();
  });

  it("ignores undefined-id requests so stdin end finishes promptly", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const onGone = vi.fn();
    const t = new ClientWatchedStdio(onGone, stdin, stdout);
    const inner = (t as unknown as { inner: { onmessage?: (m: JSONRPCMessage) => void } }).inner;
    await t.start();
    inner.onmessage?.({
      jsonrpc: "2.0",
      id: undefined,
      method: "tools/list",
    } as unknown as JSONRPCMessage);
    stdin.end();
    await vi.waitFor(() => expect(onGone).toHaveBeenCalledWith("standard input closed"));
    await t.close();
  });

  it("does not leak duplicate listeners when start() is called twice", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const onGone = vi.fn();
    const t = new ClientWatchedStdio(onGone, stdin, stdout);
    await t.start();
    const endCount = stdin.listenerCount("end");
    const errCount = stdout.listenerCount("error");
    await expect(t.start()).rejects.toThrow();
    expect(stdin.listenerCount("end")).toBe(endCount);
    expect(stdout.listenerCount("error")).toBe(errCount);
    await t.close();
  });

  it("rejects send() immediately and clears owed when stdout is already destroyed or closed", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const onGone = vi.fn();
    const received: JSONRPCMessage[] = [];
    const t = new ClientWatchedStdio(onGone, stdin, stdout);
    t.onmessage = (m) => void received.push(m);
    await t.start();
    stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" })}\n`);
    await vi.waitFor(() => expect(received).toHaveLength(1));
    stdout.destroy();
    await expect(t.send({ jsonrpc: "2.0", id: 11, result: {} })).rejects.toThrow(
      "standard output closed",
    );
    expect((t as unknown as { owed: Set<unknown> }).owed.size).toBe(0);
    await t.close();
    await expect(t.send({ jsonrpc: "2.0", id: 12, result: {} })).rejects.toThrow(
      "standard output closed",
    );
  });

  it("rejects send() immediately when stdout is already writableEnded", async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const onGone = vi.fn();
    const t = new ClientWatchedStdio(onGone, stdin, stdout);
    await t.start();
    stdout.end();
    await expect(t.send({ jsonrpc: "2.0", id: 13, result: {} })).rejects.toThrow(
      "standard output closed",
    );
    await t.close();
  });
});
