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
});
