// Unit tests for native device log tailing (`NativeLogTail`, parsers, arg
// builders, mask-before-cut, ring eviction, PID restart, and cleanup).

import { afterEach, describe, expect, it, vi } from "vitest";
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
import {
  logStreamArgs,
  parseIosLogLine,
  sanitizeIosProcessName,
} from "../engine/adapters/ios/simctl.js";
import { EgressSanitiser } from "../util/egress-sanitiser.js";
import { SecretRegistry } from "../util/secrets.js";
import { MAX_CONSOLE_MESSAGE_CHARS } from "./console.js";
import {
  NATIVE_LOG_RING_CAP,
  NativeLogTail,
  readNativeDeviceLogs,
  refreshNativeDeviceLogs,
  stopNativeDeviceLogs,
  subscribeNativeDeviceLogs,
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
    // Control characters (CR/LF/NUL) are stripped; empty after stripping omits --predicate.
    expect(logStreamArgs("UDID-1", "My\r\n\0App")).toEqual([
      "simctl",
      "spawn",
      "UDID-1",
      "log",
      "stream",
      "--style",
      "ndjson",
      "--predicate",
      'process == "MyApp"',
    ]);
    expect(logStreamArgs("UDID-1", "\r\n\0  ")).toEqual([
      "simctl",
      "spawn",
      "UDID-1",
      "log",
      "stream",
      "--style",
      "ndjson",
    ]);
    expect(sanitizeIosProcessName("\r\n\0")).toBeUndefined();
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
    const userinfo = ["user", "pass"].join(":");
    const credUrl = `https://${userinfo}@api.example.com/v1/sessions/abcd1234efgh5678ijkl?token=${secretVal}`;
    const urlLine = `12-01 19:00:00.002  4242  4242 W Net: GET ${credUrl} bearer ${secretVal}`;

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

  it("masks a registered value before the line enters the ring, not only at read time", async () => {
    const secrets = new SecretRegistry();
    // Built at runtime so no credential-shaped literal sits in the source.
    const secretVal = ["ring", "Zq81", "wPx4", "tail"].join("-");
    secrets.register({ name: "APP_PASSWORD", value: secretVal });
    const masking = new EgressSanitiser(secrets);
    const plain = new EgressSanitiser(null);
    const stream = new FakeStream("pid:6060", [
      `12-01 19:00:00.001  6060  6060 D Ime: typed ${secretVal}`,
    ]);
    const tail = new NativeLogTail(
      {
        async resolveScope() {
          return { kind: "ok", scopeKey: "pid:6060", start: async () => stream };
        },
        parseLine: parseLogcatLine,
      },
      () => masking,
      { settleMs: 5, maxWaitMs: 50 },
    );

    const first = await tail.read(10, () => masking);
    expect(first.kind).toBe("rows");
    if (first.kind !== "rows") return;
    expect(first.rows.map((r) => r.text)).toEqual(["Ime: typed <APP_PASSWORD>"]);

    // A read through a sanitiser with no registry returns the ring as stored,
    // so a raw value there would surface here.
    const second = await tail.read(10, () => plain);
    expect(second.kind).toBe("rows");
    if (second.kind !== "rows") return;
    expect(second.rows.map((r) => r.text)).toEqual(["Ime: typed <APP_PASSWORD>"]);
    expect(JSON.stringify(second)).not.toContain(secretVal);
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

  it("stops a stream that finishes starting after stopNativeDeviceLogs (close-during-start)", async () => {
    let resolveStart!: (s: NativeLogStream) => void;
    const spawned: FakeStream[] = [];
    const handle = fakeHandle({
      async resolveScope() {
        return {
          kind: "ok",
          scopeKey: "app:com.acme.app:pid:4242",
          appKey: "com.acme.app",
          start: () =>
            new Promise<NativeLogStream>((resolve) => {
              resolveStart = resolve;
            }),
        };
      },
      parseLine: parseLogcatLine,
    });
    const egress = new EgressSanitiser(null);

    const pendingRead = readNativeDeviceLogs(handle, 10, () => egress);
    // Let resolveScope() finish so start() is awaiting.
    await Promise.resolve();
    await Promise.resolve();
    stopNativeDeviceLogs(handle);

    const lateStream = new FakeStream("app:com.acme.app:pid:4242", [
      "12-01 19:00:00.001 4242 4242 I App: too-late",
    ]);
    spawned.push(lateStream);
    resolveStart(lateStream);

    const res = await pendingRead;
    expect(res).toMatchObject({
      kind: "refusal",
      error: expect.stringMatching(/^native-log-closed:/),
    });
    expect(lateStream.stopped).toBe(true);
    expect(spawned.filter((s) => !s.stopped)).toHaveLength(0);
  });

  it("serialises overlapping console_read calls so exactly one live stream is spawned", async () => {
    let resolveStart!: (s: NativeLogStream) => void;
    const spawned: FakeStream[] = [];
    const tail = new NativeLogTail(
      {
        async resolveScope() {
          return {
            kind: "ok",
            scopeKey: "app:com.acme.app:pid:4242",
            appKey: "com.acme.app",
            start: () =>
              new Promise<NativeLogStream>((resolve) => {
                resolveStart = resolve;
              }),
          };
        },
        parseLine: parseLogcatLine,
      },
      () => new EgressSanitiser(null),
      { settleMs: 5, maxWaitMs: 30 },
    );
    const egress = new EgressSanitiser(null);

    const p1 = tail.read(10, () => egress);
    const p2 = tail.read(10, () => egress);
    await Promise.resolve();
    await Promise.resolve();

    const sharedStream = new FakeStream(
      "app:com.acme.app:pid:4242",
      ["12-01 19:00:00.001 4242 4242 I App: shared-line"],
      true,
    );
    spawned.push(sharedStream);
    resolveStart(sharedStream);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(spawned).toHaveLength(1);
    expect(r1.kind).toBe("rows");
    expect(r2.kind).toBe("rows");
    if (r1.kind === "rows" && r2.kind === "rows") {
      expect(r1.rows.map((r) => r.text)).toEqual(["App: shared-line"]);
      expect(r2.rows.map((r) => r.text)).toEqual(["App: shared-line"]);
    }
    tail.stop();
  });

  it("clears buffered lines when switching apps, while preserving lines across a same-app PID restart", async () => {
    let appId = "com.acme.alpha";
    let pid = 1001;
    const tail = new NativeLogTail(
      {
        async resolveScope() {
          const scopeKey = `app:${appId}:pid:${pid}`;
          return {
            kind: "ok",
            scopeKey,
            appKey: appId,
            start: async () =>
              new FakeStream(
                scopeKey,
                [`12-01 19:00:00.001 ${pid} ${pid} I Tag: from-${appId}-${pid}`],
                true,
              ),
          };
        },
        parseLine: parseLogcatLine,
      },
      () => new EgressSanitiser(null),
      { settleMs: 5, maxWaitMs: 30 },
    );
    const egress = new EgressSanitiser(null);

    const r1 = await tail.read(10, () => egress);
    expect(r1.kind).toBe("rows");
    if (r1.kind !== "rows") return;
    expect(r1.rows.map((r) => r.text)).toEqual(["Tag: from-com.acme.alpha-1001"]);

    // Same app restarted under a new PID: earlier crash/startup lines stay in the ring.
    pid = 1002;
    const r2 = await tail.read(10, () => egress);
    expect(r2.kind).toBe("rows");
    if (r2.kind !== "rows") return;
    expect(r2.rows.map((r) => r.text)).toEqual([
      "Tag: from-com.acme.alpha-1001",
      "Tag: from-com.acme.alpha-1002",
    ]);

    // Switching to a different app clears the ring so alpha's lines never bleed into beta.
    appId = "com.acme.beta";
    pid = 2001;
    const r3 = await tail.read(10, () => egress);
    expect(r3.kind).toBe("rows");
    if (r3.kind !== "rows") return;
    expect(r3.rows.map((r) => r.text)).toEqual(["Tag: from-com.acme.beta-2001"]);
    expect(JSON.stringify(r3.rows)).not.toContain("alpha");
    tail.stop();
  });

  it("streams masked live rows to replay subscribers and stops the child on unsubscribe when console_read never ran", async () => {
    const secrets = new SecretRegistry();
    const secretVal = "LIVE_SUB_SECRET_778899";
    secrets.register({ name: "SUB_KEY", value: secretVal });
    const egress = new EgressSanitiser(secrets);

    let activeStream: FakeStream | undefined;
    const handle = fakeHandle({
      async resolveScope() {
        return {
          kind: "ok",
          scopeKey: "app:com.acme.app:pid:5050",
          appKey: "com.acme.app",
          start: async () => {
            activeStream = new FakeStream("pid:5050", []);
            return activeStream;
          },
        };
      },
      parseLine: parseLogcatLine,
    });

    const received: Array<{ type: string; text: string }> = [];
    const unsub = await subscribeNativeDeviceLogs(
      handle,
      (row) => received.push({ type: row.type, text: row.text }),
      () => egress,
    );
    expect(activeStream).toBeDefined();
    expect(activeStream!.stopped).toBe(false);

    activeStream!.push(`12-01 19:00:00.001  5050  5050 W Auth: leaked ${secretVal}`);
    expect(received).toEqual([{ type: "warn", text: "Auth: leaked <SUB_KEY>" }]);

    unsub();
    expect(activeStream!.stopped).toBe(true);
    stopNativeDeviceLogs(handle);
  });

  it("returns a no-op unsubscribe on scope refusal without spawning a stream", async () => {
    let startCalls = 0;
    const handle = fakeHandle({
      async resolveScope() {
        return {
          kind: "refusal",
          error: "ios-device-log-unsupported: real device has no log stream",
        };
      },
      parseLine: parseLogcatLine,
    });
    const unsub = await subscribeNativeDeviceLogs(
      handle,
      () => {
        startCalls += 1;
      },
      () => new EgressSanitiser(null),
    );
    unsub();
    expect(startCalls).toBe(0);
    stopNativeDeviceLogs(handle);
  });

  it("evicts stale ring lines on refreshScope() across an app switch while keeping lines on same-app PID restart", async () => {
    let appId = "com.acme.alpha";
    let pid = 1001;
    const handle = fakeHandle({
      async resolveScope() {
        const scopeKey = `app:${appId}:pid:${pid}`;
        return {
          kind: "ok",
          scopeKey,
          appKey: appId,
          start: async () =>
            new FakeStream(
              scopeKey,
              [`12-01 19:00:00.001 ${pid} ${pid} I Tag: from-${appId}-${pid}`],
              false,
            ),
        };
      },
      parseLine: parseLogcatLine,
    });
    const egress = new EgressSanitiser(null);

    // 1. console_read populates the ring on alpha (PID 1001).
    const r1 = await readNativeDeviceLogs(handle, 10, () => egress);
    expect(r1.kind).toBe("rows");
    if (r1.kind !== "rows") return;
    expect(r1.rows.map((r) => r.text)).toEqual(["Tag: from-com.acme.alpha-1001"]);

    // 2. Replay subscribes; same-app PID restart to 1002 keeps alpha's earlier lines.
    const unsub = await subscribeNativeDeviceLogs(
      handle,
      () => undefined,
      () => egress,
    );
    pid = 1002;
    await refreshNativeDeviceLogs(handle);
    const r2 = await readNativeDeviceLogs(handle, 10, () => egress);
    expect(r2.kind).toBe("rows");
    if (r2.kind !== "rows") return;
    expect(r2.rows.map((r) => r.text)).toEqual([
      "Tag: from-com.acme.alpha-1001",
      "Tag: from-com.acme.alpha-1002",
    ]);

    // 3. app_launch switches to beta (PID 2001) and calls refreshNativeDeviceLogs:
    //    must evict alpha's lines so a later console_read never leaks alpha under beta.
    appId = "com.acme.beta";
    pid = 2001;
    await refreshNativeDeviceLogs(handle);
    const r3 = await readNativeDeviceLogs(handle, 10, () => egress);
    expect(r3.kind).toBe("rows");
    if (r3.kind !== "rows") return;
    expect(r3.rows.map((r) => r.text)).toEqual(["Tag: from-com.acme.beta-2001"]);
    expect(JSON.stringify(r3.rows)).not.toContain("alpha");

    unsub();
    stopNativeDeviceLogs(handle);
  });
});

describe("NativeLogTail wait for a new stream's first output", () => {
  const HEADER = "--------- beginning of main";
  const row = (text: string): string => `12-01 19:00:00.001  4242  4242 I App: ${text}`;
  const getEgress = (): EgressSanitiser => new EgressSanitiser(null);

  afterEach(() => {
    vi.useRealTimers();
  });

  async function begin(): Promise<{
    stream: FakeStream;
    tail: NativeLogTail;
    read: () => Promise<{ done: boolean; rows: string[] }>;
  }> {
    vi.useFakeTimers();
    const stream = new FakeStream("pid:4242");
    const tail = new NativeLogTail(
      {
        async resolveScope() {
          return { kind: "ok", scopeKey: "pid:4242", start: async () => stream };
        },
        parseLine: parseLogcatLine,
      },
      getEgress,
    );
    const read = async (): Promise<{ done: boolean; rows: string[] }> => {
      const state = { done: false, rows: [] as string[] };
      void tail.read(10, getEgress).then((r) => {
        state.done = true;
        if (r.kind === "rows") state.rows = r.rows.map((x) => x.text);
      });
      await vi.advanceTimersByTimeAsync(0);
      return state;
    };
    return { stream, tail, read };
  }

  it("waits for a first line that takes over a second, then settles", async () => {
    const { stream, tail, read } = await begin();
    const res = await read();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(res.done).toBe(false);
    stream.push(row("late"));
    await vi.advanceTimersByTimeAsync(40);
    expect(res).toEqual({ done: true, rows: ["App: late"] });
    tail.stop();
  });

  it("gives rows that trail a header longer than the row debounce", async () => {
    const { stream, tail, read } = await begin();
    const res = await read();
    stream.push(HEADER);
    await vi.advanceTimersByTimeAsync(200);
    expect(res.done).toBe(false);
    stream.push(row("after-header"));
    await vi.advanceTimersByTimeAsync(40);
    expect(res).toEqual({ done: true, rows: ["App: after-header"] });
    tail.stop();
  });

  it("returns empty after a header with no rows, and after 2 s of silence", async () => {
    const header = await begin();
    const afterHeader = await header.read();
    header.stream.push(HEADER);
    await vi.advanceTimersByTimeAsync(250);
    expect(afterHeader).toEqual({ done: true, rows: [] });
    header.tail.stop();

    const quiet = await begin();
    const silent = await quiet.read();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(silent.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(silent).toEqual({ done: true, rows: [] });
    // Only the first read of a stream waits.
    const again = await quiet.read();
    expect(again.done).toBe(true);
    quiet.tail.stop();
  });

  it("bounds the burst of an app that never stops logging", async () => {
    const { stream, tail, read } = await begin();
    const res = await read();
    for (let i = 0; i < 12; i++) {
      stream.push(row(`n${i}`));
      await vi.advanceTimersByTimeAsync(25);
    }
    expect(res.done).toBe(true);
    tail.stop();
  });

  it("makes a read wait on a stream replay capture started, but not the subscribe", async () => {
    const { stream, tail, read } = await begin();
    // Resolves with no timer advanced.
    await tail.subscribe(() => undefined, getEgress);
    const res = await read();
    expect(res.done).toBe(false);
    stream.push(row("shared"));
    await vi.advanceTimersByTimeAsync(40);
    expect(res).toEqual({ done: true, rows: ["App: shared"] });
    tail.stop();
  });

  it("returns at once when the stream closes or errors", async () => {
    for (const end of ["close", "error"] as const) {
      const { stream, tail, read } = await begin();
      const res = await read();
      if (end === "close") stream.close();
      else stream.fail(new Error("adb gone"));
      await vi.advanceTimersByTimeAsync(0);
      expect(res.done, end).toBe(true);
      tail.stop();
    }
  });
});
