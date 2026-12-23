import { EventEmitter } from "node:events";
import type { CDPSession } from "playwright-core";
import { describe, expect, it, vi } from "vitest";
import { watchMutations } from "./mutation-watch.js";

function watched() {
  const cdp = Object.assign(new EventEmitter(), { send: vi.fn(async () => ({})) });
  const fired = vi.fn();
  const stop = watchMutations(cdp as unknown as CDPSession, fired);
  const request = (requestId: string, method: string) =>
    cdp.emit("Network.requestWillBeSent", { requestId, request: { method } });
  const response = (requestId: string, status: number) =>
    cdp.emit("Network.responseReceived", { requestId, response: { status } });
  return { cdp, fired, stop, request, response };
}

describe("watchMutations", () => {
  it("fires once for a write answered with a 2xx, and not for a read or an error", () => {
    const { fired, request, response } = watched();
    request("read", "GET");
    response("read", 200);
    request("refused", "POST");
    response("refused", 500);
    expect(fired).not.toHaveBeenCalled();
    request("saved", "PUT");
    response("saved", 204);
    response("saved", 204);
    expect(fired).toHaveBeenCalledTimes(1);
  });

  it("forgets a write that failed or was redirected to a read", () => {
    const { cdp, fired, request, response } = watched();
    request("lost", "POST");
    cdp.emit("Network.loadingFailed", { requestId: "lost" });
    response("lost", 200);
    request("form", "POST");
    request("form", "GET");
    response("form", 200);
    expect(fired).not.toHaveBeenCalled();
  });

  it("takes its listeners off", () => {
    const { cdp, stop } = watched();
    stop();
    expect(cdp.eventNames()).toEqual([]);
  });
});
