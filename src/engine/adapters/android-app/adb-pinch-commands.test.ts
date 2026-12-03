import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PINCH_MAIN_CLASS,
  TEXT_MAIN_CLASS,
  chmodPinchDexArgs,
  isManagedPinchDirPath,
  isManagedPinchDexPath,
  killRemotePinchArgs,
  mkdirPinchDirArgs,
  parsePinchOutput,
  parsePinchPidLine,
  pinchPathsForToken,
  pushPinchDexArgs,
  removePinchDirArgs,
  verifyAndExecPinchArgs,
  verifyAndExecTextArgs,
} from "./adb-pinch-commands.js";
import type { PinchHelperArgTuple } from "./pinch-geometry.js";

const VALID_TOKEN = "0123456789abcdef";
const VALID_DIR = `/data/local/tmp/browx-pinch-${VALID_TOKEN}`;
const VALID_DEX = `${VALID_DIR}/pinch.dex`;
const VALID_SHA = "a".repeat(64);
const VALID_GESTURE: PinchHelperArgTuple = [500, 1200, 460, 1200, 580, 1200, 620, 1200, 240, 12];

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/** Extract the shell script passed after `sh -c` in an adb shell argv array. */
function extractShScript(argv: readonly string[]): string {
  const idx = argv.indexOf("-c");
  expect(idx).toBeGreaterThan(-1);
  const quoted = argv[idx + 1]!;
  // Unwrap single-quoted shellQuote output.
  expect(quoted.startsWith("'") && quoted.endsWith("'")).toBe(true);
  return quoted.slice(1, -1).replaceAll("'\\''", "'");
}

describe("confined path validation and argv builders", () => {
  it("confines remote pinch directories and DEX paths strictly to /data/local/tmp/browx-pinch-<16hex>", () => {
    expect(pinchPathsForToken(VALID_TOKEN)).toEqual({
      remoteDir: VALID_DIR,
      remoteDex: VALID_DEX,
    });
    expect(isManagedPinchDirPath(VALID_DIR)).toBe(true);
    expect(isManagedPinchDexPath(VALID_DEX)).toBe(true);

    const badDirs = [
      "/data/local/tmp",
      "/data/local/tmp/browx-pinch-short",
      "/data/local/tmp/browx-pinch-0123456789ABCDEF",
      `${VALID_DIR}/extra`,
      `${VALID_DIR}/../other`,
      "/sdcard/Download/browx-0123456789abcdef",
      `${VALID_DIR}; rm -rf /`,
    ];
    for (const bad of badDirs) {
      expect(isManagedPinchDirPath(bad), bad).toBe(false);
      expect(() => mkdirPinchDirArgs(bad)).toThrow(/android-pinch-unsafe-path/);
      expect(() => removePinchDirArgs(bad)).toThrow(/android-pinch-unsafe-path/);
    }

    const badDexes = [
      `${VALID_DIR}/other.dex`,
      "/data/local/tmp/pinch.dex",
      `${VALID_DIR}/sub/pinch.dex`,
    ];
    for (const bad of badDexes) {
      expect(isManagedPinchDexPath(bad), bad).toBe(false);
      expect(() => chmodPinchDexArgs(bad)).toThrow(/android-pinch-unsafe-path/);
      expect(() => pushPinchDexArgs("/local/pinch.dex", bad)).toThrow(/android-pinch-unsafe-path/);
    }
    expect(() => pinchPathsForToken("not-hex-16-chars")).toThrow(/android-pinch-unsafe-path/);
  });

  it("builds plain mkdir (never mkdir -p), push, chmod 0444, and guarded rm -rf argv arrays", () => {
    const mk = mkdirPinchDirArgs(VALID_DIR, "emulator-5554");
    expect(mk.slice(0, 5)).toEqual(["-s", "emulator-5554", "shell", "sh", "-c"]);
    const mkScript = extractShScript(mk);
    expect(mkScript).toContain('mkdir "$1"');
    expect(mkScript).not.toContain("mkdir -p");
    expect(mkScript).toContain('chmod 0700 "$1"');
    expect(mk.at(-1)).toBe(`'${VALID_DIR}'`);

    expect(pushPinchDexArgs("/host/pinch.dex", VALID_DEX, "emulator-5554")).toEqual([
      "-s",
      "emulator-5554",
      "push",
      "/host/pinch.dex",
      VALID_DEX,
    ]);

    expect(chmodPinchDexArgs(VALID_DEX, "emulator-5554")).toEqual([
      "-s",
      "emulator-5554",
      "shell",
      "chmod",
      "0444",
      `'${VALID_DEX}'`,
    ]);

    const rm = removePinchDirArgs(VALID_DIR, "emulator-5554");
    const rmScript = extractShScript(rm);
    expect(rmScript).toContain('[ ! -L "$1" ]');
    expect(rmScript).toContain('[ -d "$1" ]');
    expect(rmScript).toContain('rm -rf "$1"');
  });

  it("builds a single-invocation positional verify+exec sh -c command with 10 validated integer args", () => {
    const argv = verifyAndExecPinchArgs({
      remoteDir: VALID_DIR,
      remoteDex: VALID_DEX,
      expectedSha256: VALID_SHA,
      expectedBytes: 4096,
      gestureArgs: VALID_GESTURE,
      serial: "emulator-5554",
    });

    expect(argv.slice(0, 5)).toEqual(["-s", "emulator-5554", "shell", "sh", "-c"]);
    const script = extractShScript(argv);
    expect(script).toContain('[ -L "$dir" ]');
    expect(script).toContain('[ -L "$dex" ]');
    expect(script).toContain('[ -w "$dex" ]');
    expect(script).toContain("command -v sha256sum");
    expect(script).toContain("stat -c '%s'");
    expect(script).toContain(`exec env CLASSPATH="$dex" app_process / ${PINCH_MAIN_CLASS} "$@"`);
    // Values are passed positionally, never interpolated into script text.
    expect(script).not.toContain(VALID_DIR);
    expect(script).not.toContain(VALID_SHA);
    expect(argv.slice(-10)).toEqual(VALID_GESTURE.map(String));
  });

  it("rejects mismatched dir/dex, invalid digests, invalid byte caps, and non-integer gesture args", () => {
    const otherDir = "/data/local/tmp/browx-pinch-fedcba9876543210";
    expect(() =>
      verifyAndExecPinchArgs({
        remoteDir: otherDir,
        remoteDex: VALID_DEX,
        expectedSha256: VALID_SHA,
        expectedBytes: 1024,
        gestureArgs: VALID_GESTURE,
      }),
    ).toThrow(/android-pinch-unsafe-path/);

    expect(() =>
      verifyAndExecPinchArgs({
        remoteDir: VALID_DIR,
        remoteDex: VALID_DEX,
        expectedSha256: "INVALID",
        expectedBytes: 1024,
        gestureArgs: VALID_GESTURE,
      }),
    ).toThrow(/android-pinch-invalid-pin/);

    expect(() =>
      verifyAndExecPinchArgs({
        remoteDir: VALID_DIR,
        remoteDex: VALID_DEX,
        expectedSha256: VALID_SHA,
        expectedBytes: 70_000,
        gestureArgs: VALID_GESTURE,
      }),
    ).toThrow(/android-pinch-invalid-pin/);

    expect(() =>
      verifyAndExecPinchArgs({
        remoteDir: VALID_DIR,
        remoteDex: VALID_DEX,
        expectedSha256: VALID_SHA,
        expectedBytes: 1024,
        gestureArgs: [500.5, 1200, 460, 1200, 580, 1200, 620, 1200, 240, 12],
      }),
    ).toThrow(/android-pinch-invalid-args/);
  });

  it("launches the secret text entry point with the same verify script and only a mode word", () => {
    const base = {
      remoteDir: VALID_DIR,
      remoteDex: VALID_DEX,
      expectedSha256: VALID_SHA,
      expectedBytes: 4096,
      serial: "emulator-5554",
    };
    const argv = verifyAndExecTextArgs({ ...base, mode: "clear-type" });
    const script = extractShScript(argv);
    expect(script).toContain('[ -w "$dex" ]');
    expect(script).toContain("command -v sha256sum");
    expect(script).toContain(`exec env CLASSPATH="$dex" app_process / ${TEXT_MAIN_CLASS} "$@"`);
    expect(script).not.toContain(PINCH_MAIN_CLASS);
    expect(argv.slice(-5)).toEqual([
      `'${VALID_DIR}'`,
      `'${VALID_DEX}'`,
      `'${VALID_SHA}'`,
      "'4096'",
      "clear-type",
    ]);
    expect(verifyAndExecTextArgs({ ...base, mode: "type" }).at(-1)).toBe("type");
    expect(() => verifyAndExecTextArgs({ ...base, mode: "secret" as unknown as "type" })).toThrow(
      /android-pinch-invalid-args/,
    );
    expect(() =>
      verifyAndExecTextArgs({ ...base, expectedSha256: "INVALID", mode: "type" }),
    ).toThrow(/android-pinch-invalid-pin/);
  });

  it("builds /proc/$pid/cmdline-verified TERM and KILL commands", () => {
    const term = killRemotePinchArgs(4321, "TERM", "emulator-5554");
    const termScript = extractShScript(term);
    expect(termScript).toContain("/proc/$pid/cmdline");
    expect(termScript).toContain("app_process");
    expect(termScript).toContain('kill -TERM "$pid"');
    expect(term.at(-1)).toBe("4321");

    const kill = killRemotePinchArgs(4321, "KILL");
    const killScript = extractShScript(kill);
    expect(killScript).toContain("/proc/$pid/cmdline");
    expect(killScript).toContain('kill -9 "$pid"');

    expect(() => killRemotePinchArgs(0, "TERM")).toThrow(/android-pinch-invalid-args/);
    expect(() => killRemotePinchArgs(-5, "KILL")).toThrow(/android-pinch-invalid-args/);
    expect(() => killRemotePinchArgs(1.5, "TERM")).toThrow(/android-pinch-invalid-args/);
  });
});

describe("parsePinchPidLine and parsePinchOutput", () => {
  it("parses PID lines and OK/ERR helper responses cleanly", () => {
    expect(parsePinchPidLine("PID:12345\r")).toBe(12345);
    expect(parsePinchPidLine("PID:0")).toBeNull();
    expect(parsePinchPidLine("PID:abc")).toBeNull();
    expect(parsePinchPidLine("OK")).toBeNull();

    expect(parsePinchOutput("PID:7788\nOK\n")).toEqual({ ok: true, pid: 7788 });

    expect(parsePinchOutput("PID:7788\nERR:inject-denied:SecurityException\n")).toEqual({
      ok: false,
      pid: 7788,
      code: "android-pinch-inject-denied",
      token: "inject-denied",
      detail: "SecurityException",
    });

    expect(parsePinchOutput("ERR:digest-mismatch:sha256-mismatch\n")).toEqual({
      ok: false,
      pid: null,
      code: "android-pinch-digest-mismatch",
      token: "digest-mismatch",
      detail: "sha256-mismatch",
    });

    expect(parsePinchOutput("ERR:digest-unverifiable:sha256sum-missing\n")).toEqual({
      ok: false,
      pid: null,
      code: "android-pinch-digest-unverifiable",
      token: "digest-unverifiable",
      detail: "sha256sum-missing",
    });

    expect(parsePinchOutput("PID:99\n", "app_process crashed\nsecond line")).toEqual({
      ok: false,
      pid: 99,
      code: "android-pinch-inject-failed",
      token: "inject-failed",
      detail: "app_process crashed",
    });
  });
});

describe.skipIf(process.platform === "win32")("POSIX sh execution of generated scripts", () => {
  it("mkdir refuses pre-existing dirs/symlinks and guarded rm -rf leaves symlink targets intact", () => {
    const base = makeTempDir("browx-pinch-sh-");
    const mkScript = extractShScript(mkdirPinchDirArgs(VALID_DIR));
    const rmScript = extractShScript(removePinchDirArgs(VALID_DIR));

    const targetDir = join(base, "session-dir");
    execFileSync("sh", ["-c", mkScript, "_", targetDir]);
    expect(existsSync(targetDir)).toBe(true);

    // Second plain mkdir MUST fail (never mkdir -p).
    expect(() => execFileSync("sh", ["-c", mkScript, "_", targetDir], { stdio: "pipe" })).toThrow();

    // Symlink must NOT be followed by guarded rm -rf.
    const victim = join(base, "victim");
    mkdirSync(victim);
    writeFileSync(join(victim, "keep.txt"), "keep");
    const linkDir = join(base, "link-dir");
    symlinkSync(victim, linkDir);

    execFileSync("sh", ["-c", rmScript, "_", linkDir]);
    expect(existsSync(join(victim, "keep.txt"))).toBe(true);

    // Real directory IS removed.
    execFileSync("sh", ["-c", rmScript, "_", targetDir]);
    expect(existsSync(targetDir)).toBe(false);
  });

  const isNonRoot = typeof process.getuid === "function" && process.getuid() !== 0;

  it.skipIf(!isNonRoot)(
    "verifyAndExecPinchArgs validates non-symlink, read-only, size, and sha256sum before exec",
    () => {
      const base = makeTempDir("browx-pinch-verify-");
      const binDir = join(base, "bin");
      mkdirSync(binDir);

      // Cross-platform mock stat (-c '%s'), sha256sum, and app_process shims.
      writeFileSync(
        join(binDir, "stat"),
        `#!/bin/sh\nwc -c < "$3" | tr -d '[:space:]'\nprintf '\\n'\n`,
      );
      chmodSync(join(binDir, "stat"), 0o755);

      writeFileSync(
        join(binDir, "sha256sum"),
        `#!/bin/sh\nnode -e 'const fs=require("fs"),c=require("crypto");const h=c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex");console.log(h+"  "+process.argv[1]);' "$1"\n`,
      );
      chmodSync(join(binDir, "sha256sum"), 0o755);

      writeFileSync(
        join(binDir, "app_process"),
        `#!/bin/sh\nprintf 'PID:4242\\n'\nprintf 'ARGS:%s|%s\\n' "$CLASSPATH" "$*"\nprintf 'OK\\n'\n`,
      );
      chmodSync(join(binDir, "app_process"), 0o755);

      const script = extractShScript(
        verifyAndExecPinchArgs({
          remoteDir: VALID_DIR,
          remoteDex: VALID_DEX,
          expectedSha256: VALID_SHA,
          expectedBytes: 128,
          gestureArgs: VALID_GESTURE,
        }),
      );

      const stagedDir = join(base, "staged");
      mkdirSync(stagedDir, { mode: 0o700 });
      const dex = join(stagedDir, "pinch.dex");
      const payload = Buffer.from("fake-dex-bytes-for-verify");
      const sha = createHash("sha256").update(payload).digest("hex");
      writeFileSync(dex, payload);
      chmodSync(dex, 0o444);

      const env = { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` };

      // 1. Happy path: executes app_process with CLASSPATH and exact 10 integer args.
      const okOut = execFileSync(
        "sh",
        [
          "-c",
          script,
          "_",
          stagedDir,
          dex,
          sha,
          String(payload.length),
          ...VALID_GESTURE.map(String),
        ],
        { encoding: "utf8", env },
      );
      expect(okOut).toContain("PID:4242");
      expect(okOut).toContain(`ARGS:${dex}|/ ${PINCH_MAIN_CLASS} ${VALID_GESTURE.join(" ")}`);
      expect(parsePinchOutput(okOut)).toEqual({ ok: true, pid: 4242 });

      // 2. Wrong sha256 fails closed without executing app_process.
      let wrongShaOut = "";
      try {
        execFileSync(
          "sh",
          [
            "-c",
            script,
            "_",
            stagedDir,
            dex,
            "0".repeat(64),
            String(payload.length),
            ...VALID_GESTURE.map(String),
          ],
          { encoding: "utf8", env },
        );
      } catch (err) {
        wrongShaOut = String((err as { stdout?: string }).stdout ?? "");
      }
      expect(parsePinchOutput(wrongShaOut).ok).toBe(false);
      expect(wrongShaOut).toContain("ERR:digest-mismatch:sha256-mismatch");
      expect(wrongShaOut).not.toContain("PID:4242");

      // 3. Writable DEX fails closed without executing app_process.
      chmodSync(dex, 0o644);
      let writableOut = "";
      try {
        execFileSync(
          "sh",
          [
            "-c",
            script,
            "_",
            stagedDir,
            dex,
            sha,
            String(payload.length),
            ...VALID_GESTURE.map(String),
          ],
          { encoding: "utf8", env },
        );
      } catch (err) {
        writableOut = String((err as { stdout?: string }).stdout ?? "");
      }
      expect(writableOut).toContain("ERR:digest-mismatch:unsafe-staged-dex");
      expect(writableOut).not.toContain("PID:4242");
    },
  );
});
