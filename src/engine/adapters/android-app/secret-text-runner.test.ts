// Unit tests for blind secret typing over the stdin-fed text helper
// (RFC 0019 S2). The fixture secret is assembled from pieces at runtime, and
// every assertion that matters is about where it did NOT go: argv, adb text
// calls, and error messages.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AndroidDevice, type AndroidDeviceIO } from "./device.js";
import { AndroidDeviceRateLimiter, DEFAULT_ANDROID_DEVICE_LIMITS } from "./device-limits.js";
import { AndroidPhoneDevice } from "./phone-device.js";
import { ANDROID_PINCH_DEX_PATH_ENV } from "./pinch-helper-pins.js";
import type { AndroidPinchExit, AndroidPinchProcess } from "./pinch-process.js";
import {
  REQUIRE_MASKED_INPUT_ENV,
  SECRET_MAX_BYTES,
  SECRET_SETTLE_MS,
  assertTypeableSecret,
  showPasswordArgs,
  showPasswordVerdict,
  splitSecret,
} from "./secret-text-runner.js";

const EMULATOR = "emulator-5554";
const PHONE = "0123456789TEXT";
/** 36 printable characters, so three chunks: 16, 16 and 4. */
const SECRET = ["Q7", "m!", "Zr", "-k", "9"].join("").repeat(4);
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function overrideEnv(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "browxtextrun"));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  const dexPath = join(dir, "helper.dex");
  writeFileSync(dexPath, Buffer.from("fake-dex-for-text-runner-tests", "utf8"));
  chmodSync(dexPath, 0o400);
  return { [ANDROID_PINCH_DEX_PATH_ENV]: dexPath };
}

function finishedProcess(exit: AndroidPinchExit): AndroidPinchProcess {
  const lines = exit.stdout.split("\n").filter(Boolean);
  return {
    done: true,
    exited: Promise.resolve(exit),
    onStdoutLine(listener) {
      for (const line of lines) listener(line);
    },
    stop: () => Promise.resolve(exit),
  };
}

interface Recorder {
  readonly io: AndroidDeviceIO;
  readonly text: string[][];
  readonly spawns: { argv: string[]; stdin: string }[];
}

function recorder(
  stdoutFor: (index: number) => string = () => "PID:4242\nOK\n",
  textFor: (args: readonly string[]) => string = () => "",
): Recorder {
  const text: string[][] = [];
  const spawns: { argv: string[]; stdin: string }[] = [];
  const io: AndroidDeviceIO = {
    text: async (args) => {
      text.push([...args]);
      if (args.includes("dumpsys") && args.includes("window")) {
        return "  mCurrentFocus=Window{1 u0 com.acme.app/.MainActivity}\n";
      }
      return textFor(args);
    },
    binary: async () => Buffer.alloc(0),
    spawnPinch: (args, opts) => {
      // Copy now: the runner zeroes its buffer once the child exits.
      spawns.push({ argv: [...args], stdin: opts?.stdin ? opts.stdin.toString("utf8") : "" });
      const stdout = stdoutFor(spawns.length - 1);
      return finishedProcess({
        code: stdout.includes("OK") ? 0 : 1,
        signal: null,
        stdout,
        stderr: "",
      });
    },
  };
  return { io, text, spawns };
}

describe("secret value checks and chunking", () => {
  it("splits into chunks of at most 16 characters", () => {
    expect(splitSecret(SECRET).map((c) => c.length)).toEqual([16, 16, 4]);
    expect(splitSecret(SECRET).join("")).toBe(SECRET);
  });

  it("refuses an over-long or non-ASCII value without naming it or its length", () => {
    const long = "a".repeat(SECRET_MAX_BYTES + 1);
    expect(() => assertTypeableSecret(long)).toThrow(/^native-secret-too-long: /);
    expect(() => assertTypeableSecret(long)).not.toThrow(String(SECRET_MAX_BYTES + 1));
    const accented = ["caf", "é"].join("");
    expect(() => assertTypeableSecret(accented)).toThrow(/^native-secret-unsupported-chars: /);
    expect(() => assertTypeableSecret(`a\tb`)).toThrow(/^native-secret-unsupported-chars: /);
    expect(() => assertTypeableSecret(SECRET)).not.toThrow();
  });

  it("treats only show_password 0 as masked, and refuses on demand", () => {
    expect(showPasswordVerdict("0", {})).toEqual([]);
    for (const raw of ["1", "null", "", null]) {
      expect(showPasswordVerdict(raw, {})).toHaveLength(1);
      expect(() => showPasswordVerdict(raw, { [REQUIRE_MASKED_INPUT_ENV]: "1" })).toThrow(
        /^native-secret-show-password-enabled: /,
      );
    }
    expect(showPasswordArgs(PHONE)).toEqual([
      "-s",
      PHONE,
      "shell",
      "settings",
      "get",
      "system",
      "show_password",
    ]);
  });
});

describe("AndroidDevice.typeSecret (emulator)", () => {
  it("refuses with native-secret-helper-unavailable when no DEX is configured, touching no adb", async () => {
    const rec = recorder();
    const dev = new AndroidDevice(EMULATOR, rec.io);
    await expect(dev.prepareSecretTyping({})).rejects.toThrow(
      /^native-secret-helper-unavailable: /,
    );
    await expect(
      dev.typeSecret({ value: SECRET, clear: true, beforeChunk: async () => undefined, env: {} }),
    ).rejects.toThrow(/^native-secret-helper-unavailable: /);
    expect(rec.text).toEqual([]);
    expect(rec.spawns).toEqual([]);
  });

  it("sends each chunk over stdin only, clears on the first, and checks around every chunk", async () => {
    const rec = recorder();
    const dev = new AndroidDevice(EMULATOR, rec.io);
    const env = overrideEnv();
    await expect(dev.prepareSecretTyping(env)).resolves.toEqual({ warnings: [] });
    let checks = 0;
    const report = await dev.typeSecret({
      value: SECRET,
      clear: true,
      beforeChunk: async () => {
        checks += 1;
      },
      env,
    });
    expect(report).toEqual({ warnings: [] });
    // One check before each of the three chunks, and one after the last.
    expect(checks).toBe(4);
    expect(rec.spawns.map((s) => s.stdin)).toEqual(splitSecret(SECRET));
    expect(rec.spawns.map((s) => s.argv.at(-1))).toEqual(["clear-type", "type", "type"]);
    for (const { argv } of rec.spawns) {
      expect(argv.join(" ")).toContain("com.kalebtec.browxai.pinch.TextMain");
      for (const chunk of splitSecret(SECRET)) expect(argv.join(" ")).not.toContain(chunk);
    }
    // Staged once: plain mkdir, push, chmod 0444. No adb text call carries the value.
    expect(rec.text.filter((a) => a.includes("push"))).toHaveLength(1);
    for (const args of rec.text) {
      for (const chunk of splitSecret(SECRET)) expect(args.join(" ")).not.toContain(chunk);
    }
  });

  it("stops at a failed check and sends no later chunk", async () => {
    const rec = recorder();
    const dev = new AndroidDevice(EMULATOR, rec.io);
    let checks = 0;
    await expect(
      dev.typeSecret({
        value: SECRET,
        clear: false,
        beforeChunk: async () => {
          checks += 1;
          if (checks === 2) throw new Error("native-secret-focus-lost: moved");
        },
        env: overrideEnv(),
      }),
    ).rejects.toThrow(/^native-secret-focus-lost: /);
    expect(rec.spawns).toHaveLength(1);
    expect(rec.spawns[0]!.argv.at(-1)).toBe("type");
  });

  it("checks once more after the last chunk, so focus lost during it is reported", async () => {
    const rec = recorder();
    const dev = new AndroidDevice(EMULATOR, rec.io);
    let checks = 0;
    await expect(
      dev.typeSecret({
        value: SECRET,
        clear: true,
        beforeChunk: async () => {
          checks += 1;
          if (checks === 4) throw new Error("native-secret-focus-lost: moved");
        },
        env: overrideEnv(),
      }),
    ).rejects.toThrow(/^native-secret-focus-lost: /);
    expect(rec.spawns).toHaveLength(3);
  });

  it("maps helper refusals to named codes and drops a DEX that failed verification", async () => {
    const chars = recorder(() => "PID:7\nERR:unsupported-chars:no key mapping\n");
    const env = overrideEnv();
    const typeWith = (io: AndroidDeviceIO) =>
      new AndroidDevice(EMULATOR, io).typeSecret({
        value: SECRET,
        clear: true,
        beforeChunk: async () => undefined,
        env,
      });
    await expect(typeWith(chars.io)).rejects.toThrow(/^native-secret-unsupported-chars: /);
    expect(chars.spawns).toHaveLength(1);

    const tampered = recorder(() => "ERR:digest-mismatch:sha256-mismatch\n");
    const err: unknown = await typeWith(tampered.io).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/^native-secret-helper-unavailable: /);
    expect((err as Error).message).not.toContain(SECRET.slice(0, 16));
    expect(tampered.text.some((a) => a.join(" ").includes("rm -rf"))).toBe(true);
  }, 15_000);
});

describe("AndroidPhoneDevice blind secret rails", () => {
  function phone(rec: Recorder, sleeps: number[]) {
    return new AndroidPhoneDevice({
      serial: PHONE,
      io: rec.io,
      apps: ["com.acme.app"],
      appId: "com.acme.app",
      schemes: [],
      limits: new AndroidDeviceRateLimiter({ ...DEFAULT_ANDROID_DEVICE_LIMITS }),
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
  }

  it("fences the foreground before every chunk and waits the settle window", async () => {
    const rec = recorder();
    const sleeps: number[] = [];
    await phone(rec, sleeps).typeSecret({
      value: SECRET,
      clear: true,
      beforeChunk: async () => undefined,
      env: overrideEnv(),
    });
    const fences = rec.text.filter((a) => a.includes("dumpsys") && a.includes("window"));
    expect(fences).toHaveLength(3);
    expect(sleeps).toEqual([SECRET_SETTLE_MS]);
    expect(rec.spawns.map((s) => s.stdin).join("")).toBe(SECRET);
  });

  it("warns when show_password is not 0, and refuses under the masked-input switch", async () => {
    const echo = recorder(undefined, (args) => (args.includes("show_password") ? "1\n" : ""));
    const env = overrideEnv();
    const dev = phone(echo, []);
    const ready = await dev.prepareSecretTyping(env);
    expect(ready.warnings).toHaveLength(1);
    expect(ready.warnings[0]).toContain("show_password");
    await expect(
      dev.prepareSecretTyping({ ...env, [REQUIRE_MASKED_INPUT_ENV]: "1" }),
    ).rejects.toThrow(/^native-secret-show-password-enabled: /);

    const masked = recorder(undefined, (args) => (args.includes("show_password") ? "0\n" : ""));
    await expect(phone(masked, []).prepareSecretTyping(env)).resolves.toEqual({ warnings: [] });
  });

  it("reports a transport drop as unconfirmed and never retries", async () => {
    const dropped = recorder(() => "");
    await expect(
      phone(dropped, []).typeSecret({
        value: SECRET,
        clear: true,
        beforeChunk: async () => undefined,
        env: overrideEnv(),
      }),
    ).rejects.toThrow(/^android-device-input-unconfirmed: /);
    expect(dropped.spawns).toHaveLength(1);
  });
});
