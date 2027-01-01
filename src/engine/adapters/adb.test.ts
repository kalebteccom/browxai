import { describe, it, expect, vi, afterEach } from "vitest";

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFile: execFileMock };
});

import {
  ADB_DEVTOOLS_MAX_BYTES,
  CHROME_ANDROID_SOCKET,
  AdbNotInstalledError,
  NoAndroidDeviceError,
  ChromeSocketUnreachableError,
  defaultAdbRunner,
  defaultFetcher,
  forwardArgs,
  parseDevices,
  selectDevice,
  extractWsUrl,
  pickFreePort,
} from "./adb.js";

afterEach(() => {
  execFileMock.mockReset();
  vi.unstubAllGlobals();
});

// These exercise the PURE adb logic — argv construction, `adb devices` parsing,
// device selection, the /json/version → wsUrl extraction, and the structured
// errors — plus mocked default runner/fetcher paths without a device or binary.

describe("adb argv construction (execFile — no shell, no injection)", () => {
  it("builds the socket forward, defaulting to the Chrome browser socket", () => {
    expect(forwardArgs(9333)).toEqual(["forward", "tcp:9333", CHROME_ANDROID_SOCKET]);
    expect(CHROME_ANDROID_SOCKET).toBe("localabstract:chrome_devtools_remote");
  });
});

describe("parseDevices — `adb devices` output", () => {
  it("skips the header + blank lines and splits serial/state (tab or space)", () => {
    const out = [
      "List of devices attached",
      "ZY223abc\tdevice",
      "emulator-5554   device",
      "",
      "BADc0ffee\tunauthorized",
      "OFFLINE99\toffline",
    ].join("\n");
    expect(parseDevices(out)).toEqual([
      { serial: "ZY223abc", state: "device" },
      { serial: "emulator-5554", state: "device" },
      { serial: "BADc0ffee", state: "unauthorized" },
      { serial: "OFFLINE99", state: "offline" },
    ]);
  });

  it("skips `* daemon ...` startup lines so they are never parsed as physical devices", () => {
    const out = [
      "* daemon not running; starting now at tcp:5037",
      "* daemon started successfully",
      "List of devices attached",
      "emulator-5554\tdevice",
    ].join("\n");
    expect(parseDevices(out)).toEqual([{ serial: "emulator-5554", state: "device" }]);
  });
});

describe("selectDevice — ready-device resolution", () => {
  it("throws no-device naming the unauthorized/offline rows when none is ready", () => {
    const fn = () =>
      selectDevice([
        { serial: "BADc0ffee", state: "unauthorized" },
        { serial: "OFFLINE99", state: "offline" },
      ]);
    expect(fn).toThrow(NoAndroidDeviceError);
    expect(fn).toThrow(/no-device/);
    // names what the user must fix (the RSA prompt for unauthorized).
    expect(fn).toThrow(/unauthorized|RSA/);
  });

  it("throws no-device when the requested serial is not ready", () => {
    expect(() => selectDevice([{ serial: "A", state: "unauthorized" }], "A")).toThrow(
      NoAndroidDeviceError,
    );
  });

  it("throws a structured ambiguity error when several are ready + no serial", () => {
    const fn = () =>
      selectDevice([
        { serial: "A", state: "device" },
        { serial: "B", state: "device" },
      ]);
    expect(fn).toThrow(/ambiguous-device/);
    expect(fn).toThrow(/BROWX_ANDROID_SERIAL/);
  });
});

describe("extractWsUrl — /json/version → webSocketDebuggerUrl", () => {
  it("returns the browser-level ws endpoint connectOverCDP attaches to", () => {
    const body = {
      Browser: "Chrome/126.0.6478.0",
      webSocketDebuggerUrl: "ws://127.0.0.1:9333/devtools/browser/abc-123",
    };
    expect(extractWsUrl(body)).toBe("ws://127.0.0.1:9333/devtools/browser/abc-123");
  });

  it("throws chrome-socket-unreachable when the field is absent (Chrome closed)", () => {
    expect(() => extractWsUrl({ Browser: "Chrome/126" })).toThrow(ChromeSocketUnreachableError);
    expect(() => extractWsUrl(null)).toThrow(/chrome-socket-unreachable/);
    expect(() => extractWsUrl({ webSocketDebuggerUrl: "" })).toThrow(ChromeSocketUnreachableError);
  });
});

describe("structured error shapes", () => {
  it("AdbNotInstalledError names the requirement (adb-missing + platform-tools)", () => {
    const e = new AdbNotInstalledError();
    expect(e.name).toBe("AdbNotInstalledError");
    expect(e.message).toContain("adb-missing");
    expect(e.message).toContain("platform-tools");
  });
});

describe("defaultAdbRunner — errors, timeouts, and optional AbortSignal", () => {
  it("maps ENOENT to AdbNotInstalledError", async () => {
    execFileMock.mockImplementation((_cmd, _args, _opts, cb) => {
      const err = Object.assign(new Error("spawn adb ENOENT"), { code: "ENOENT" });
      cb(err, "", "");
    });
    await expect(defaultAdbRunner(["devices"])).rejects.toBeInstanceOf(AdbNotInstalledError);
  });

  it("reports explicit timeout when killed=true or code=ETIMEDOUT", async () => {
    execFileMock.mockImplementationOnce((_cmd, _args, _opts, cb) => {
      const err = Object.assign(new Error("Command failed"), { killed: true });
      cb(err, "", "");
    });
    await expect(defaultAdbRunner(["devices"])).rejects.toThrow(/timed out after 10000ms/);

    execFileMock.mockImplementationOnce((_cmd, _args, _opts, cb) => {
      const err = Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
      cb(err, "", "");
    });
    await expect(defaultAdbRunner(["shell", "pidof", "pkg"])).rejects.toThrow(
      /timed out after 10000ms/,
    );
  });

  it("trims stderr and passes optional AbortSignal without misreporting aborts as timeouts", async () => {
    const controller = new AbortController();
    execFileMock.mockImplementationOnce((_cmd, _args, opts, cb) => {
      expect(opts.signal).toBe(controller.signal);
      cb(new Error("exit 1"), "", "  device offline  \n");
    });
    await expect(defaultAdbRunner(["devices"], controller.signal)).rejects.toThrow(
      "adb devices failed: device offline",
    );

    controller.abort();
    execFileMock.mockImplementationOnce((_cmd, _args, opts, cb) => {
      expect(opts.signal).toBe(controller.signal);
      const err = Object.assign(new Error("aborted"), { killed: true, code: "ABORT_ERR" });
      cb(err, "", "");
    });
    await expect(defaultAdbRunner(["devices"], controller.signal)).rejects.toThrow(
      "adb devices failed: aborted",
    );
  });

  it("does not mislabel ERR_CHILD_PROCESS_STDIO_MAXBUFFER as a timeout", async () => {
    execFileMock.mockImplementationOnce((_cmd, _args, _opts, cb) => {
      const err = Object.assign(new Error("maxBuffer length exceeded"), {
        killed: true,
        code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
      });
      cb(err, "", "");
    });
    await expect(defaultAdbRunner(["devices"])).rejects.toThrow(
      "adb devices failed: maxBuffer length exceeded",
    );
  });
});

describe("defaultFetcher — ChromeSocketUnreachableError wrapping", () => {
  it("wraps network errors (including cause), non-OK HTTP responses, and JSON parse errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") });
      }),
    );
    await expect(defaultFetcher("http://127.0.0.1:9333/json/version")).rejects.toThrow(
      /fetch failed \(ECONNREFUSED\)/,
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: "ECONNRESET" });
      }),
    );
    await expect(defaultFetcher("http://127.0.0.1:9333/json/version")).rejects.toThrow(
      /fetch failed \(ECONNRESET\)/,
    );

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: null });
      }),
    );
    let nullCauseErr: unknown;
    try {
      await defaultFetcher("http://127.0.0.1:9333/json/version");
    } catch (err) {
      nullCauseErr = err;
    }
    expect(nullCauseErr).toBeInstanceOf(ChromeSocketUnreachableError);
    const nullCauseMsg = (nullCauseErr as Error).message;
    expect(nullCauseMsg).toContain("fetch failed");
    expect(nullCauseMsg).not.toContain("(null)");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("fetch failed", { cause: { foo: 1 } });
      }),
    );
    let objCauseErr: unknown;
    try {
      await defaultFetcher("http://127.0.0.1:9333/json/version");
    } catch (err) {
      objCauseErr = err;
    }
    expect(objCauseErr).toBeInstanceOf(ChromeSocketUnreachableError);
    const objCauseMsg = (objCauseErr as Error).message;
    expect(objCauseMsg).toContain("fetch failed");
    expect(objCauseMsg).not.toContain("[object Object]");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })),
    );
    await expect(defaultFetcher("http://127.0.0.1:9333/json/version")).rejects.toThrow(/HTTP 503/);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => {
          throw new SyntaxError("Unexpected token < in JSON");
        },
      })),
    );
    await expect(defaultFetcher("http://127.0.0.1:9333/json/version")).rejects.toThrow(
      ChromeSocketUnreachableError,
    );
  });

  it("enforces redirect: error and cancels oversized streaming responses past 1 MiB", async () => {
    let cancelled = false;
    let initSeen: RequestInit | undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        initSeen = init;
        const chunk = new Uint8Array(ADB_DEVTOOLS_MAX_BYTES / 2 + 1);
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent < 3) {
              sent += 1;
              controller.enqueue(chunk);
            } else {
              controller.close();
            }
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, { status: 200 });
      }),
    );
    await expect(defaultFetcher("http://127.0.0.1:9333/json/version")).rejects.toThrow(
      /exceeded 1048576 bytes/,
    );
    expect(initSeen?.redirect).toBe("error");
    expect(cancelled).toBe(true);
  });
});

describe("pickFreePort — loopback port selection", () => {
  it("returns a usable port in range (real bind/release, no device)", async () => {
    const port = await pickFreePort();
    expect(port).toBeGreaterThan(0);
    expect(port).toBeLessThan(65536);
  });
});
