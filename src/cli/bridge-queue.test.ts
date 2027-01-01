import { describe, expect, it } from "vitest";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { SendQueue } from "./bridge-queue.js";

const message = (id: number, pad = ""): JSONRPCMessage => ({
  jsonrpc: "2.0",
  id,
  method: "ping",
  params: { pad },
});

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe("SendQueue", () => {
  it("writes one message at a time, in the order they were pushed", async () => {
    const started: number[] = [];
    const finish: Array<() => void> = [];
    const queue = new SendQueue({
      send: (m) => {
        started.push((m as { id: number }).id);
        return new Promise<void>((resolve) => finish.push(resolve));
      },
      highWaterBytes: 1_000_000,
      onError: () => undefined,
    });
    queue.push(message(1));
    queue.push(message(2));
    await turn();
    expect(started).toEqual([1]);
    finish[0]!();
    await turn();
    expect(started).toEqual([1, 2]);
    finish[1]!();
    await queue.idle();
    expect(queue.paused).toBe(false);
  });

  it("reports a failed write and carries on with the next message", async () => {
    const errors: unknown[] = [];
    const sent: number[] = [];
    const queue = new SendQueue({
      send: (m) => {
        const id = (m as { id: number }).id;
        if (id === 1) return Promise.reject(new Error("write failed"));
        sent.push(id);
        return Promise.resolve();
      },
      highWaterBytes: 1_000_000,
      onError: (err) => errors.push(err),
    });
    queue.push(message(1));
    queue.push(message(2));
    await queue.idle();
    expect(errors).toHaveLength(1);
    expect(sent).toEqual([2]);
  });

  it("drops what is still queued when it is disposed, and resumes a paused source", async () => {
    const flow: string[] = [];
    const sent: number[] = [];
    let release: () => void = () => undefined;
    const queue = new SendQueue({
      send: (m) => {
        sent.push((m as { id: number }).id);
        return new Promise<void>((resolve) => (release = resolve));
      },
      flow: { pause: () => flow.push("pause"), resume: () => flow.push("resume") },
      highWaterBytes: 50,
      onError: () => undefined,
    });
    queue.push(message(1));
    queue.push(message(2, "x".repeat(100)));
    await turn();
    expect(queue.paused).toBe(true);
    queue.dispose();
    expect(flow).toEqual(["pause", "resume"]);
    release();
    await queue.idle();
    queue.push(message(3));
    await queue.idle();
    expect(sent).toEqual([1]);
  });

  it("measures queued backlog in UTF-8 bytes rather than UTF-16 code units", async () => {
    const flow: string[] = [];
    let release: () => void = () => undefined;
    const queue = new SendQueue({
      send: () => new Promise<void>((resolve) => (release = resolve)),
      flow: { pause: () => flow.push("pause"), resume: () => flow.push("resume") },
      // Each CJK char is 1 UTF-16 code unit but 3 UTF-8 bytes; emoji is 2 vs 4.
      highWaterBytes: 100,
      onError: () => undefined,
    });

    const cjk = message(2, "中".repeat(20));
    const cjkJson = JSON.stringify(cjk);
    expect(cjkJson.length).toBeLessThanOrEqual(100);
    expect(Buffer.byteLength(cjkJson, "utf8")).toBeGreaterThan(100);

    queue.push(message(1));
    queue.push(cjk);
    expect(queue.paused).toBe(true);
    expect(flow).toEqual(["pause"]);

    await turn();
    release();
    await turn();
    release();
    await queue.idle();
    expect(queue.paused).toBe(false);
    expect(flow).toEqual(["pause", "resume"]);

    // Emoji: UTF-16 length is 100 (<= 105), UTF-8 byte length is 140 (> 105).
    const emojiFlow: string[] = [];
    let releaseEmoji: () => void = () => undefined;
    const emojiQueue = new SendQueue({
      send: () => new Promise<void>((resolve) => (releaseEmoji = resolve)),
      flow: { pause: () => emojiFlow.push("pause"), resume: () => emojiFlow.push("resume") },
      highWaterBytes: 105,
      onError: () => undefined,
    });
    const emoji = message(2, "😀".repeat(20));
    const emojiJson = JSON.stringify(emoji);
    expect(emojiJson.length).toBeLessThanOrEqual(105);
    expect(Buffer.byteLength(emojiJson, "utf8")).toBeGreaterThan(105);

    emojiQueue.push(message(1));
    emojiQueue.push(emoji);
    expect(emojiQueue.paused).toBe(true);
    expect(emojiFlow).toEqual(["pause"]);

    await turn();
    releaseEmoji();
    await turn();
    releaseEmoji();
    await emojiQueue.idle();
    expect(emojiQueue.paused).toBe(false);
    expect(emojiFlow).toEqual(["pause", "resume"]);

    // Verify dequeue subtracted UTF-8 bytes identically: a tiny follow-up backlog does not pause.
    let releaseSmall: () => void = () => undefined;
    const smallQueue = new SendQueue({
      send: () => new Promise<void>((resolve) => (releaseSmall = resolve)),
      flow: { pause: () => emojiFlow.push("pause2"), resume: () => emojiFlow.push("resume2") },
      highWaterBytes: 105,
      onError: () => undefined,
    });
    smallQueue.push(message(1));
    smallQueue.push(emoji);
    expect(smallQueue.paused).toBe(true);
    await turn();
    releaseSmall();
    await turn();
    releaseSmall();
    await smallQueue.idle();
    smallQueue.push(message(3));
    smallQueue.push(message(4));
    expect(smallQueue.paused).toBe(false);
    await turn();
    releaseSmall();
    await turn();
    releaseSmall();
    await smallQueue.idle();
    expect(emojiFlow).toEqual(["pause", "resume", "pause2", "resume2"]);
  });
});
