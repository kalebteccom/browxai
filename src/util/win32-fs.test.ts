import { describe, expect, it, vi } from "vitest";
import {
  expandTilde,
  getEnvValue,
  isSameOrWithinPath,
  prependEnvPath,
  renameSyncWithRetry,
  rmSyncWithRetry,
} from "./win32-fs.js";

function errno(code: string): NodeJS.ErrnoException {
  const err = new Error(`mock ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("renameSyncWithRetry", () => {
  it("retries transient EPERM/EBUSY/EACCES on win32 with bounded backoff", () => {
    const errors = [errno("EPERM"), errno("EBUSY"), errno("EACCES")];
    const delays: number[] = [];
    let calls = 0;
    renameSyncWithRetry("a.tmp", "a.json", {
      platform: "win32",
      rename: () => {
        const next = errors[calls++];
        if (next) throw next;
      },
      sleepSync: (ms) => delays.push(ms),
      baseDelayMs: 10,
    });
    expect(calls).toBe(4);
    expect(delays).toEqual([10, 20, 30]);
  });

  it("rethrows immediately on non-transient errors on win32", () => {
    const delays: number[] = [];
    let calls = 0;
    expect(() =>
      renameSyncWithRetry("a.tmp", "a.json", {
        platform: "win32",
        rename: () => {
          calls++;
          throw errno("ENOENT");
        },
        sleepSync: (ms) => delays.push(ms),
      }),
    ).toThrow(/ENOENT/);
    expect(calls).toBe(1);
    expect(delays).toEqual([]);
  });

  it("rethrows once maxAttempts are exhausted on win32", () => {
    let calls = 0;
    const delays: number[] = [];
    expect(() =>
      renameSyncWithRetry("a.tmp", "a.json", {
        platform: "win32",
        maxAttempts: 3,
        baseDelayMs: 5,
        rename: () => {
          calls++;
          throw errno("EBUSY");
        },
        sleepSync: (ms) => delays.push(ms),
      }),
    ).toThrow(/EBUSY/);
    expect(calls).toBe(3);
    expect(delays).toEqual([5, 10]);
  });

  it("does not retry on POSIX platforms", () => {
    let calls = 0;
    const sleepSync = vi.fn();
    expect(() =>
      renameSyncWithRetry("a.tmp", "a.json", {
        platform: "linux",
        rename: () => {
          calls++;
          throw errno("EPERM");
        },
        sleepSync,
      }),
    ).toThrow(/EPERM/);
    expect(calls).toBe(1);
    expect(sleepSync).not.toHaveBeenCalled();
  });
});

describe("rmSyncWithRetry", () => {
  it("passes maxRetries and retryDelay on win32", () => {
    const rm = vi.fn();
    rmSyncWithRetry("C:\\tmp\\dir", { platform: "win32", rm: rm as never });
    expect(rm).toHaveBeenCalledWith("C:\\tmp\\dir", {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 100,
    });
  });

  it("omits retry options on POSIX platforms", () => {
    const rm = vi.fn();
    rmSyncWithRetry("/tmp/dir", { platform: "darwin", rm: rm as never });
    expect(rm).toHaveBeenCalledWith("/tmp/dir", { recursive: true, force: true });
  });
});

describe("getEnvValue and prependEnvPath", () => {
  it("resolves env keys case-insensitively on win32 and strictly on POSIX", () => {
    const env = { Path: "C:\\Windows\\System32", ProgramFiles: "C:\\Program Files" };
    expect(getEnvValue(env, "PATH", "win32")).toBe("C:\\Windows\\System32");
    expect(getEnvValue(env, "PROGRAMFILES", "win32")).toBe("C:\\Program Files");
    expect(getEnvValue(env, "PATH", "linux")).toBeUndefined();
    expect(getEnvValue(env, "Path", "linux")).toBe("C:\\Windows\\System32");
  });

  it("updates existing Path in place with ; on win32 without duplicating PATH", () => {
    const updated = prependEnvPath({ Path: "C:\\Windows", OTHER: "1" }, "C:\\node", "win32");
    expect(updated).toEqual({ Path: "C:\\node;C:\\Windows", OTHER: "1" });
    expect("PATH" in updated).toBe(false);
  });

  it("prepends PATH with : on POSIX", () => {
    const updated = prependEnvPath({ PATH: "/usr/bin" }, "/opt/bin", "linux");
    expect(updated).toEqual({ PATH: "/opt/bin:/usr/bin" });
  });
});

describe("expandTilde", () => {
  it("expands bare ~, ~/sub, and ~\\sub while leaving ~other untouched", () => {
    expect(expandTilde("~", "C:\\Users\\demo")).toBe("C:\\Users\\demo");
    expect(expandTilde("~/profile", "/home/u")).toBe("/home/u/profile");
    expect(expandTilde("~\\profile", "C:\\Users\\demo")).toBe("C:\\Users\\demo\\profile");
    expect(expandTilde("~other/profile", "/home/u")).toBe("~other/profile");
  });
});

describe("isSameOrWithinPath", () => {
  it("handles case-folding, root trailing backslashes, and sibling prefixes on win32", () => {
    expect(isSameOrWithinPath("C:\\WS\\sub\\a.txt", "c:\\ws", "win32")).toBe(true);
    expect(isSameOrWithinPath("C:\\WS", "c:\\ws", "win32")).toBe(true);
    expect(isSameOrWithinPath("C:\\file.txt", "C:\\", "win32")).toBe(true);
    expect(isSameOrWithinPath("C:\\ws-other\\a.txt", "C:\\ws", "win32")).toBe(false);
    expect(isSameOrWithinPath("D:\\file.txt", "C:\\", "win32")).toBe(false);
  });

  it("stays case-sensitive on linux", () => {
    expect(isSameOrWithinPath("/tmp/WS/a.txt", "/tmp/ws", "linux")).toBe(false);
    expect(isSameOrWithinPath("/tmp/ws/a.txt", "/tmp/ws", "linux")).toBe(true);
  });
});
