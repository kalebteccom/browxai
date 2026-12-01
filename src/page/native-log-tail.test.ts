// Unit tests for native device log tailing (`NativeLogTail`, parsers, arg
// builders, mask-before-cut, ring eviction, PID restart, and cleanup).

import { describe, expect, it } from "vitest";
import type {
  NativeLifecycle,
  NativeLogSource,
  NativeLogStream,
  NativeSessionHandle,
} from "../engine/native-types.js";
import {
  logcatArgs,
  parseLogcatLine,
  parsePidof,
  pidOfArgs,
} from "../engine/adapters/android-app/adb-commands.js";
import { logStreamArgs, parseIosLogLine } from "../engine/adapters/ios/simctl.js";
import { EgressSanitiser } from "../util/egress-sanitiser.js";
import { SecretRegistry } from "../util/secrets.js";
import { MAX_CONSOLE_MESSAGE_CHARS } from "./console.js";
import {
  NATIVE_LOG_RING_CAP,
  NativeLogTail,
  readNativeDeviceLogs,
  stopNativeDeviceLogs,
} from "./native-log-tail.js";

class FakeStream implements NativeLogStream {
  private lineFn: ((line: string) => void) | null = null;
  private errFn: ((err: Error) => void) | null = null;
  private closeFn: (() => void) | null = null;
  stopped = false;
  closed = false;

  constructor(
    readonly scopeKey: string,
    private readonly initialLines: string[] = [],
    private readonly autoClose = false,
  ) {}

  onLine(listener: (rawLine: string) => void): void {
    this.lineFn = listener;
    for (const line of this.initialLines) listener(line);
    if (this.autoClose && !this.closed) {
      this.closed = true;
      queueMicrotask(() => this.closeFn?.());
    }
  }

  onError(listener: (err: Error) => void): void {
    this.errFn = listener;
  }

  onClose(listener: () => void): void {
    this.closeFn = listener;
    if (this.closed) listener();
  }

  push(line: string): void {
    if (!this.stopped) this.lineFn?.(line);
  }

  fail(err: Error): void {
    if (!this.stopped) this.errFn?.(err);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (!this.stopped) this.closeFn?.();
  }

  stop(): void {
    this.stopped = true;
  }
}

const UNUSED_LIFECYCLE = {} as NativeLifecycle;

function fakeHandle(deviceLogs?: NativeLogSource): NativeSessionHandle {
  return {
    engine: "android-app",
    platform: "android",
    deviceId: "emulator-5554",
    app: { appId: "com.acme.app" },
    lifecycle: UNUSED_LIFECYCLE,
    ...(deviceLogs ? { deviceLogs } : {}),
    close: async () => undefined,
  };
}

describe("Android logcat argv builders and parsers", () => {
  it("builds pidof and logcat argv without shell interpolation", () => {
    expect(pidOfArgs("com.acme.app", "emulator-5554")).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "pidof",
      "'com.acme.app'",
    ]);
    expect(logcatArgs("emulator-5554", 4242)).toEqual([
      "-s",
      "emulator-5554",
      "logcat",
      "-v",
      "threadtime",
      "--pid=4242",
    ]);
    expect(logcatArgs("emulator-5554")).toEqual([
      "-s",
      "emulator-5554",
      "logcat",
      "-v",
      "threadtime",
    ]);
  });

  it("parses pidof single, multi-pid, and empty output", () => {
    expect(parsePidof("4242\n")).toBe(4242);
    expect(parsePidof("4242 4243\n")).toBe(4242);
    expect(parsePidof("")).toBeNull();
    expect(parsePidof("not-a-pid")).toBeNull();
  });

  it("classifies Android logcat V/D/I -> log, W -> warn, E/F -> error and skips banners", () => {
    const now = 1_700_000_000_000;
    expect(parseLogcatLine("--------- beginning of main", now)).toBeNull();
    expect(parseLogcatLine("   ", now)).toBeNull();
    expect(
      parseLogcatLine("12-01 19:00:00.100  4242  4242 V ReactNative: verbose msg", now),
    ).toEqual({ ts: now, type: "log", text: "ReactNative: verbose msg" });
    expect(parseLogcatLine("12-01 19:00:00.101  4242  4242 D ReactNative: debug msg", now)).toEqual(
      { ts: now, type: "log", text: "ReactNative: debug msg" },
    );
    expect(parseLogcatLine("12-01 19:00:00.102  4242  4242 I ReactNative: info msg", now)).toEqual({
      ts: now,
      type: "log",
      text: "ReactNative: info msg",
    });
    expect(
      parseLogcatLine("12-01 19:00:00.103  4242  4242 W ReactNative: slow frame", now),
    ).toEqual({ ts: now, type: "warn", text: "ReactNative: slow frame" });
    expect(
      parseLogcatLine("12-01 19:00:00.104  4242  4242 E ReactNativeJS: TypeError boom", now),
    ).toEqual({ ts: now, type: "error", text: "ReactNativeJS: TypeError boom" });
    expect(parseLogcatLine("12-01 19:00:00.105  4242  4242 F libc: Fatal signal 11", now)).toEqual({
      ts: now,
      type: "error",
      text: "libc: Fatal signal 11",
    });
  });
});

describe("iOS simulator log stream argv builder and parser", () => {
  it("builds simctl spawn log stream argv with escaped process predicate", () => {
    expect(logStreamArgs("UDID-1", 'My"App')).toEqual([
      "simctl",
      "spawn",
      "UDID-1",
      "log",
      "stream",
      "--style",
      "ndjson",
      "--predicate",
      'process == "My\\"App"',
    ]);
    expect(logStreamArgs("UDID-1")).toEqual([
      "simctl",
      "spawn",
      "UDID-1",
      "log",
      "stream",
      "--style",
      "ndjson",
    ]);
  });

  it("classifies iOS Default/Info/Debug -> log and Error/Fault -> error", () => {
    const now = 1_700_000_000_000;
    expect(parseIosLogLine('Filtering the log data using "process == \\"App\\""', now)).toBeNull();
    expect(
      parseIosLogLine(
        JSON.stringify({
          timestamp: "2026-12-01T18:00:00.000Z",
          messageType: "Default",
          eventMessage: "App started",
        }),
        now,
      ),
    ).toEqual({
      ts: Date.parse("2026-12-01T18:00:00.000Z"),
      type: "log",
      text: "App started",
    });
    expect(
      parseIosLogLine(JSON.stringify({ messageType: "Info", eventMessage: "Loaded screen" }), now),
    ).toEqual({ ts: now, type: "log", text: "Loaded screen" });
    expect(
      parseIosLogLine(JSON.stringify({ messageType: "Debug", eventMessage: "Cache hit" }), now),
    ).toEqual({ ts: now, type: "log", text: "Cache hit" });
    expect(
      parseIosLogLine(
        JSON.stringify({ messageType: "Error", eventMessage: "Network timeout" }),
        now,
      ),
    ).toEqual({ ts: now, type: "error", text: "Network timeout" });
    expect(
      parseIosLogLine(
        JSON.stringify({ messageType: "Fault", eventMessage: "Assertion failed" }),
        now,
      ),
    ).toEqual({ ts: now, type: "error", text: "Assertion failed" });
  });
});

describe("NativeLogTail lazy lifecycle, ring cap, PID restart, and mask-before-cut", () => {
  it("starts lazily, drops oldest beyond ring cap, re-scopes on PID change, and stops on cleanup", async () => {
    let currentPid = 1001;
    const spawned: FakeStream[] = [];
    const source: NativeLogSource = {
      async resolveScope() {
        const key = `pid:${currentPid}`;
        return {
          kind: "ok",
          scopeKey: key,
          start: async () => {
            const s = new FakeStream(
              key,
              currentPid === 1001
                ? [
                    "12-01 19:00:00.001  1001  1001 I App: boot-1",
                    "12-01 19:00:00.002  1001  1001 W App: warn-1",
                  ]
                : ["12-01 19:00:01.001  2002  2002 E App: crash-2"],
            );
            spawned.push(s);
            return s;
          },
        };
      },
      parseLine: parseLogcatLine,
    };

    const handle = fakeHandle(source);
    const egress = new EgressSanitiser(null);
    // Lazy: zero streams spawned before the first read.
    expect(spawned).toHaveLength(0);

    const first = await readNativeDeviceLogs(handle, 50, () => egress);
    expect(spawned).toHaveLength(1);
    expect(first.kind).toBe("rows");
    if (first.kind !== "rows") return;
    expect(first.rows.map((r) => `${r.type}:${r.text}`)).toEqual([
      "log:App: boot-1",
      "warn:App: warn-1",
    ]);

    // Second read with same PID reuses the running stream without respawning.
    spawned[0]!.push("12-01 19:00:00.003  1001  1001 E App: err-live");
    const second = await readNativeDeviceLogs(handle, 50, () => egress);
    expect(spawned).toHaveLength(1);
    expect(second.kind).toBe("rows");
    if (second.kind !== "rows") return;
    expect(second.rows.at(-1)).toMatchObject({ type: "error", text: "App: err-live" });

    // PID changes (app restart): old stream stops, new stream starts.
    currentPid = 2002;
    const afterRestart = await readNativeDeviceLogs(handle, 50, () => egress);
    expect(spawned).toHaveLength(2);
    expect(spawned[0]!.stopped).toBe(true);
    expect(spawned[1]!.stopped).toBe(false);
    expect(afterRestart.kind).toBe("rows");
    if (afterRestart.kind !== "rows") return;
    expect(afterRestart.rows.at(-1)).toMatchObject({ type: "error", text: "App: crash-2" });

    // Ring buffer drops oldest when pushed past NATIVE_LOG_RING_CAP.
    for (let i = 0; i < NATIVE_LOG_RING_CAP + 25; i++) {
      spawned[1]!.push(`12-01 19:00:02.000  2002  2002 I App: line-${i}`);
    }
    const capped = await readNativeDeviceLogs(handle, 500, () => egress);
    expect(capped.kind).toBe("rows");
    if (capped.kind !== "rows") return;
    expect(capped.rows).toHaveLength(NATIVE_LOG_RING_CAP);
    expect(capped.rows[0]!.text).toBe("App: line-25");
    expect(capped.rows.at(-1)!.text).toBe(`App: line-${NATIVE_LOG_RING_CAP + 24}`);

    // Session cleanup stops the active child stream.
    stopNativeDeviceLogs(handle);
    expect(spawned[1]!.stopped).toBe(true);
  });

  it("masks registered secrets BEFORE cutting across the 8192-char boundary and sanitises URLs", async () => {
    const secrets = new SecretRegistry();
    const secretVal = "SUPER_SECRET_TOKEN_XYZ_987654321";
    secrets.register({ name: "API_TOKEN", value: secretVal });
    const egress = new EgressSanitiser(secrets);

    // Place the secret straddling MAX_CONSOLE_MESSAGE_CHARS (8192).
    const prefixLen = MAX_CONSOLE_MESSAGE_CHARS - 8;
    const boundaryLine = `12-01 19:00:00.001  4242  4242 I Net: ${"a".repeat(prefixLen)}${secretVal}${"z".repeat(40)}`;
    const urlLine = `12-01 19:00:00.002  4242  4242 W Net: GET https://user:pass@api.example.com/v1/sessions/abcd1234efgh5678ijkl?token=${secretVal} bearer ${secretVal}`;

    const tail = new NativeLogTail(
      {
        async resolveScope() {
          return {
            kind: "ok",
            scopeKey: "pid:4242",
            start: async () => new FakeStream("pid:4242", [boundaryLine, urlLine], true),
          };
        },
        parseLine: parseLogcatLine,
      },
      () => egress,
      { settleMs: 5, maxWaitMs: 50 },
    );

    const out = await tail.read(10, () => egress);
    expect(out.kind).toBe("rows");
    if (out.kind !== "rows") return;
    expect(out.rows).toHaveLength(2);
    // Neither full secret nor partial head before the 8192 cut may survive.
    expect(out.rows[0]!.text).not.toContain(secretVal);
    expect(out.rows[0]!.text).not.toContain("SUPER_SECRET");
    expect(out.rows[0]!.text).toContain("[truncated");
    // URL userinfo/query/token segment sanitised AND bare secret masked.
    expect(out.rows[1]!.text).not.toContain("user:pass");
    expect(out.rows[1]!.text).not.toContain(secretVal);
    expect(out.rows[1]!.text).toContain("https://api.example.com/v1/sessions/:id?…");
    expect(out.rows[1]!.text).toContain("bearer <API_TOKEN>");
    tail.stop();
  });

  it("stops an active stream and propagates structured refusals (real iPhone / physical Android unscoped)", async () => {
    let activeStream: FakeStream | undefined;
    let shouldRefuse = false;
    const handle = fakeHandle({
      async resolveScope() {
        if (shouldRefuse) {
          return {
            kind: "refusal",
            error: "android-device-logcat-unscoped: PID not running",
            hint: "Launch an allowlisted app first.",
          };
        }
        return {
          kind: "ok",
          scopeKey: "pid:4242",
          start: async () => {
            activeStream = new FakeStream("pid:4242", ["12-01 19:00:00.001 4242 4242 I A: hi"]);
            return activeStream;
          },
        };
      },
      parseLine: parseLogcatLine,
    });
    const egress = new EgressSanitiser(null);

    const ok = await readNativeDeviceLogs(handle, 10, () => egress);
    expect(ok.kind).toBe("rows");
    expect(activeStream?.stopped).toBe(false);

    shouldRefuse = true;
    const refused = await readNativeDeviceLogs(handle, 10, () => egress);
    expect(refused).toMatchObject({
      kind: "refusal",
      error: expect.stringMatching(/^android-device-logcat-unscoped:/),
    });
    expect(activeStream?.stopped).toBe(true);
    stopNativeDeviceLogs(handle);
  });
});
