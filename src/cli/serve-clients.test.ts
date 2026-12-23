import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { CLIENT_CLOSE_BOUND_MS, closeClients, type ServeClient } from "./serve-clients.js";

const client = (close: () => Promise<void>): ServeClient => ({ stream: new PassThrough(), close });
const never = (): Promise<void> => new Promise<void>(() => undefined);

describe("closeClients", () => {
  it("destroys the streams at once when every client closes, a failing one included", async () => {
    vi.useFakeTimers();
    try {
      const clients = [
        client(() => Promise.resolve()),
        client(() => Promise.reject(new Error("gone"))),
      ];
      await closeClients(
        clients,
        clients.map((c) => c.stream),
      );
      expect(clients.every((c) => c.stream.destroyed)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits one bound for several stuck clients, and destroys a stream with no client yet", async () => {
    vi.useFakeTimers();
    try {
      const stuck = [client(never), client(never), client(never)];
      const pending = new PassThrough();
      const streams = [...stuck.map((c) => c.stream), pending];
      let done = false;
      const closing = closeClients(stuck, streams).then(() => {
        done = true;
      });
      await vi.advanceTimersByTimeAsync(CLIENT_CLOSE_BOUND_MS - 1);
      expect(done).toBe(false);
      expect(streams.some((s) => s.destroyed)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await closing;
      expect(streams.every((s) => s.destroyed)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
