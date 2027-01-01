// macOS helper connector unit tests: the bounded on-demand start when the
// default socket is gone. Launch, clock, sleep and socket are all fakes, so no
// process starts and no socket opens.

import { describe, expect, it } from "vitest";
import {
  connectMacosHelper,
  MACOS_AUTOSTART_DEFAULTS,
  type ConnectMacosOptions,
  type MacosAutoStartState,
  type MacosHelperAutoStart,
} from "./connect-macos.js";
import { DesktopError } from "./desktop-errors.js";
import type { DesktopTransport } from "./desktop-protocol.js";

const HOME = "/Users/tester";
const SOCKET = `${HOME}/Library/Application Support/Browxai/run/desktop-helper.sock`;
const MARKER = `${HOME}/Library/Application Support/Browxai/run/desktop-helper.stopped`;

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`connect ${code}`), { code });
}

const transport: DesktopTransport = {
  send: () => undefined,
  onData: () => undefined,
  onClose: () => undefined,
  close: () => undefined,
};

interface Harness {
  opts: ConnectMacosOptions;
  connects: string[];
  launches: number;
  sleeps: number[];
  stoppedChecks: string[];
  clock: { t: number };
}

/** `answers` lists what each connect attempt does: a code to fail with, or "ok". */
function harness(
  answers: (string | Error)[],
  auto: Partial<MacosHelperAutoStart> & { markerFrom?: number; state?: MacosAutoStartState } = {},
  extra: Partial<ConnectMacosOptions> = {},
): Harness {
  const { markerFrom, ...overrides } = auto;
  const h: Harness = {
    opts: {},
    connects: [],
    launches: 0,
    sleeps: [],
    stoppedChecks: [],
    clock: { t: 1_000_000 },
  };
  const autoStart: MacosHelperAutoStart = {
    launch: async () => {
      h.launches += 1;
    },
    stopped: async (path) => {
      h.stoppedChecks.push(path);
      return markerFrom !== undefined && h.stoppedChecks.length >= markerFrom;
    },
    now: () => h.clock.t,
    sleep: async (ms) => {
      h.sleeps.push(ms);
      h.clock.t += ms;
    },
    state: {},
    ...overrides,
  };
  h.opts = {
    home: HOME,
    env: {},
    autoStart,
    connectSocket: async (path) => {
      h.connects.push(path);
      const next = answers.shift() ?? "ENOENT";
      if (next === "ok") return transport;
      throw typeof next === "string" ? errno(next) : next;
    },
    ...extra,
  };
  return h;
}

async function refusal(p: Promise<unknown>): Promise<DesktopError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(DesktopError);
  return err as DesktopError;
}

describe("connectMacosHelper auto-start", () => {
  it("connects on the first try without starting anything", async () => {
    const h = harness(["ok"]);
    const driver = await connectMacosHelper(h.opts);
    expect(driver).toBeDefined();
    expect(h.connects).toEqual([SOCKET]);
    expect(h.launches).toBe(0);
    expect(h.stoppedChecks).toEqual([]);
  });

  it("keeps the old refusal when no auto-start is passed", async () => {
    const h = harness(["ENOENT"]);
    const { autoStart: _unused, ...plain } = h.opts;
    const err = await refusal(connectMacosHelper(plain));
    expect(err.code).toBe("macos-app-helper-missing");
    expect(err.message).toContain(`(${SOCKET})`);
    expect(h.connects).toHaveLength(1);
    expect(h.launches).toBe(0);
  });

  it.each(["ENOENT", "ECONNREFUSED"])(
    "starts the helper once on %s and connects when it answers",
    async (code) => {
      const h = harness([code, code, "ok"]);
      await connectMacosHelper(h.opts);
      expect(h.launches).toBe(1);
      expect(h.connects).toEqual([SOCKET, SOCKET, SOCKET]);
      expect(h.sleeps).toEqual([MACOS_AUTOSTART_DEFAULTS.pollMs, MACOS_AUTOSTART_DEFAULTS.pollMs]);
    },
  );

  it("refuses with desktop-stopped-by-operator and starts nothing while the Stop marker exists", async () => {
    const h = harness(["ENOENT"], { markerFrom: 1 });
    const err = await refusal(connectMacosHelper(h.opts));
    expect(err.code).toBe("desktop-stopped-by-operator");
    expect(err.message).toContain(MARKER);
    expect(h.stoppedChecks).toEqual([MARKER]);
    expect(h.launches).toBe(0);
    expect(h.connects).toHaveLength(1);
  });

  it("stops waiting when the operator stops the helper during the wait", async () => {
    const h = harness(["ENOENT", "ENOENT", "ENOENT"], { markerFrom: 3 });
    const err = await refusal(connectMacosHelper(h.opts));
    expect(err.code).toBe("desktop-stopped-by-operator");
    expect(h.launches).toBe(1);
    expect(h.connects).toHaveLength(2);
  });

  it("refuses with the reason when the bundle check refuses the start", async () => {
    const h = harness(["ENOENT"], {
      launch: async () => {
        throw new Error("the helper team differs from Browxai.app's");
      },
    });
    const err = await refusal(connectMacosHelper(h.opts));
    expect(err.code).toBe("macos-app-helper-missing");
    expect(err.message).toContain("Auto-start refused: the helper team differs from Browxai.app's");
    expect(h.connects).toHaveLength(1);
  });

  it("gives up after the bounded wait with a clear refusal", async () => {
    const h = harness([], { waitMs: 1_000, pollMs: 250 });
    const err = await refusal(connectMacosHelper(h.opts));
    expect(err.code).toBe("macos-app-helper-missing");
    expect(err.message).toContain("did not answer within 1 s");
    expect(h.launches).toBe(1);
    // One first try, then one retry per 250 ms poll inside the 1,000 ms wait.
    expect(h.connects).toHaveLength(5);
    expect(h.sleeps.reduce((a, b) => a + b, 0)).toBe(1_000);
  });

  it("never starts twice inside the cooldown, and again once it has passed", async () => {
    const state: MacosAutoStartState = {};
    const first = harness([], { waitMs: 500, state });
    await refusal(connectMacosHelper(first.opts));
    expect(first.launches).toBe(1);

    const second = harness([], { waitMs: 500, state });
    second.clock.t = first.clock.t + 1_000;
    await refusal(connectMacosHelper(second.opts));
    expect(second.launches).toBe(0);
    expect(second.connects.length).toBeGreaterThan(1);

    const third = harness(["ENOENT", "ok"], { state });
    third.clock.t = first.clock.t + MACOS_AUTOSTART_DEFAULTS.cooldownMs;
    await connectMacosHelper(third.opts);
    expect(third.launches).toBe(1);
  });

  it("starts the helper once for two sessions that open at the same moment", async () => {
    const state: MacosAutoStartState = {};
    const a = harness(["ENOENT", "ok"], { state });
    const b = harness(["ENOENT", "ok"], { state });
    b.clock = a.clock;
    await Promise.all([connectMacosHelper(a.opts), connectMacosHelper(b.opts)]);
    expect(a.launches + b.launches).toBe(1);
  });

  it("gives two concurrent sessions the one failed start's reason, fast", async () => {
    const state: MacosAutoStartState = {};
    let launches = 0;
    let fail: (err: Error) => void = () => undefined;
    const pending = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    const launch = async () => {
      launches += 1;
      return pending;
    };
    const a = harness(["ENOENT"], { state, launch });
    const b = harness(["ENOENT"], { state, launch });
    b.clock = a.clock;
    const both = Promise.all([
      refusal(connectMacosHelper(a.opts)),
      refusal(connectMacosHelper(b.opts)),
    ]);
    await new Promise((r) => setTimeout(r, 0));
    fail(new Error("browxai is not running from Browxai.app"));
    const [errA, errB] = await both;
    expect(launches).toBe(1);
    for (const err of [errA, errB]) {
      expect(err.code).toBe("macos-app-helper-missing");
      expect(err.message).toContain("Auto-start refused: browxai is not running from Browxai.app");
    }
    expect(a.sleeps).toEqual([]);
    expect(b.sleeps).toEqual([]);
    expect(state.inFlight).toBeUndefined();
  });

  it("fails fast inside the cooldown after a failed start, and retries after it", async () => {
    const state: MacosAutoStartState = {};
    const failing = async () => {
      throw new Error("the helper signature does not verify");
    };
    const first = harness(["ENOENT"], { state, launch: failing });
    await refusal(connectMacosHelper(first.opts));
    expect(state.lastFailureReason).toBe("the helper signature does not verify");

    let launches = 0;
    const counting = async () => {
      launches += 1;
      throw new Error("the helper signature does not verify");
    };
    const second = harness(["ENOENT"], { state, launch: counting });
    second.clock.t = first.clock.t + 1_000;
    const err = await refusal(connectMacosHelper(second.opts));
    expect(err.message).toContain("Auto-start refused: the helper signature does not verify");
    expect(launches).toBe(0);
    expect(second.sleeps).toEqual([]);
    expect(second.connects).toHaveLength(1);

    const third = harness(["ENOENT", "ok"], { state });
    third.clock.t = first.clock.t + MACOS_AUTOSTART_DEFAULTS.cooldownMs;
    await connectMacosHelper(third.opts);
    expect(third.launches).toBe(1);
    expect(state.lastFailureReason).toBeUndefined();
  });

  it("never starts the helper for an overridden socket path and explains why", async () => {
    const h = harness(["ENOENT"], {}, { env: { BROWX_DESKTOP_HELPER_SOCKET: "/tmp/dev.sock" } });
    const err = await refusal(connectMacosHelper(h.opts));
    expect(err.code).toBe("macos-app-helper-missing");
    expect(err.message).toContain(
      "(BROWX_DESKTOP_HELPER_SOCKET is set, so auto-start is disabled)",
    );
    expect(h.connects).toEqual(["/tmp/dev.sock"]);
    expect(h.launches).toBe(0);
    expect(h.stoppedChecks).toEqual([]);
  });

  it("omits the env-override hint when socketPath is passed programmatically", async () => {
    const h = harness(["ENOENT"], {}, { socketPath: "/tmp/explicit.sock" });
    const err = await refusal(connectMacosHelper(h.opts));
    expect(err.code).toBe("macos-app-helper-missing");
    expect(err.message).not.toContain("BROWX_DESKTOP_HELPER_SOCKET");
    expect(h.connects).toEqual(["/tmp/explicit.sock"]);
    expect(h.launches).toBe(0);
  });

  it.each(["EACCES", "EPERM"])(
    "does not start on %s and reports an actionable permission diagnostic",
    async (code) => {
      const h = harness([code]);
      const err = await refusal(connectMacosHelper(h.opts));
      expect(err.code).toBe("macos-app-helper-missing");
      expect(err.message).toContain(`permission denied (${code})`);
      expect(err.message).toContain("ownership and permissions");
      expect(err.message).toContain(`connect ${code}`);
      expect(err.message).not.toContain("Install and start Browxai.app");
      expect(h.launches).toBe(0);
    },
  );

  it("treats ENOTSOCK as a missing socket and auto-starts the helper", async () => {
    const h = harness(["ENOTSOCK", "ok"]);
    await connectMacosHelper(h.opts);
    expect(h.launches).toBe(1);
    expect(h.connects).toEqual([SOCKET, SOCKET]);
  });

  it("starts the retry deadline after a slow auto.launch completes", async () => {
    const h = harness(["ENOENT", "ENOENT", "ok"], {
      waitMs: 500,
      pollMs: 250,
      launch: async () => {
        h.launches += 1;
        h.clock.t += 600;
      },
    });
    await connectMacosHelper(h.opts);
    expect(h.launches).toBe(1);
    expect(h.sleeps).toEqual([250, 250]);
    expect(h.connects).toEqual([SOCKET, SOCKET, SOCKET]);
  });

  it("clamps pollMs to at least 1 ms", async () => {
    const h = harness(["ENOENT", "ok"], { waitMs: 5, pollMs: 0 });
    await connectMacosHelper(h.opts);
    expect(h.sleeps).toEqual([1]);
  });

  it("clears stale lastFailureReason when the first connect succeeds after a manual start", async () => {
    const state: MacosAutoStartState = {
      lastStartAt: 1_000_000,
      lastFailureReason: "previous launch failure",
    };
    const h = harness(["ok"], { state });
    await connectMacosHelper(h.opts);
    expect(state.lastFailureReason).toBeUndefined();
    expect(h.launches).toBe(0);
  });

  it("passes a socket safety refusal through without starting", async () => {
    const unsafe = new DesktopError("desktop-helper-unsafe-path", "socket owned by another user");
    const h = harness([unsafe]);
    const err = await refusal(connectMacosHelper(h.opts));
    expect(err).toBe(unsafe);
    expect(h.launches).toBe(0);
  });
});
