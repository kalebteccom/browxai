import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { installCrashGuard, MAX_LOGGED_REJECTIONS } from "./crash-guard.js";

function guard() {
  const stderr = new EventEmitter();
  const target = Object.assign(new EventEmitter(), { stderr });
  const crash = vi.fn();
  const error = vi.fn();
  installCrashGuard({ crash }, target, { error });
  return { target, stderr, crash, error };
}

describe("installCrashGuard", () => {
  it("logs a stray rejection and does not stop the server", () => {
    const g = guard();
    g.target.emit("unhandledRejection", new Error("Target closed"));
    expect(g.crash).not.toHaveBeenCalled();
    expect(g.error).toHaveBeenCalledTimes(1);
    expect(g.error.mock.calls[0]![1].error).toContain("Target closed");
  });

  it("logs no URL query, fragment or userinfo", () => {
    const g = guard();
    const url = "https://bob:hunter2" + "@app.example/cb?code=s3cret#tok"; // split for the secret scan
    g.target.emit("unhandledRejection", new Error(`page.goto: failed at ${url}`));
    g.target.emit("unhandledRejection", `failed at ${url}`);
    for (const [, fields] of g.error.mock.calls) {
      expect(fields.error).toContain("https://app.example/cb");
      expect(fields.error).not.toMatch(/hunter2|s3cret|tok/);
    }
  });

  it("stops logging rejections past the limit, and says so on the last one", () => {
    const g = guard();
    for (let i = 0; i < MAX_LOGGED_REJECTIONS + 50; i++) g.target.emit("unhandledRejection", i);
    expect(g.error).toHaveBeenCalledTimes(MAX_LOGGED_REJECTIONS);
    expect(g.error.mock.lastCall![1].note).toBe("later ones are not logged");
  });

  it("hands an uncaught exception to the exit", () => {
    const g = guard();
    const err = new Error("boom");
    g.target.emit("uncaughtException", err);
    expect(g.crash).toHaveBeenCalledWith(err);
  });

  it("survives a standard error whose reader is gone", () => {
    const g = guard();
    // An EventEmitter throws on an `error` event nobody listens to, as a stream does.
    expect(() => g.stderr.emit("error", new Error("write EPIPE"))).not.toThrow();
    expect(g.error).not.toHaveBeenCalled();
  });
});
