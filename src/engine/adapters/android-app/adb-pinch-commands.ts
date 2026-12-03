// PURE adb argv builders and output parsers for staging, verifying, launching,
// stopping, and cleaning up the Android multi-touch pinch DEX helper
// (RFC 0018 D2, D5, D10).
//
// Remote paths are strictly confined to `/data/local/tmp/browx-pinch-<16hex>`
// and `/data/local/tmp/browx-pinch-<16hex>/pinch.dex`. Every shell command is
// passed as a fixed positional `sh -c` script with parameters routed through
// `shellQuote` and never interpolated into the script body.

import { shellQuote } from "./adb-commands.js";
import type { PinchHelperArgTuple } from "./pinch-geometry.js";
import { ANDROID_PINCH_MAX_BYTES } from "./pinch-helper-pins.js";

export const PINCH_MAIN_CLASS = "com.kalebtec.browxai.pinch.PinchMain";
/** The stdin-fed secret text entry point in the same DEX (RFC 0019 D5). */
export const TEXT_MAIN_CLASS = "com.kalebtec.browxai.pinch.TextMain";

const PINCH_TOKEN_RE = /^[0-9a-f]{16}$/;
const PINCH_DIR_RE = /^\/data\/local\/tmp\/browx-pinch-[0-9a-f]{16}$/;
const PINCH_DEX_RE = /^\/data\/local\/tmp\/browx-pinch-[0-9a-f]{16}\/pinch\.dex$/;
const SHA256_LOWER_HEX_RE = /^[0-9a-f]{64}$/;
const PID_LINE_RE = /^PID:([1-9]\d*)$/;
const ERR_LINE_RE = /^ERR:([a-z0-9-]+)(?::(.*))?$/;

const HELPER_COORD_MIN = 0;
const HELPER_COORD_MAX = 16384;
const HELPER_DURATION_MIN = 50;
const HELPER_DURATION_MAX = 5000;
const HELPER_STEPS_MIN = 1;
const HELPER_STEPS_MAX = 100;

/** Plain mkdir (never `mkdir -p`) + private 0700 mode on the confined session directory. */
const MKDIR_PINCH_DIR_SCRIPT = 'mkdir "$1" && chmod 0700 "$1"';

/**
 * Single-invocation verification and exec (RFC 0018 D5):
 * Checks non-symlink directory/file, read-only file (`! -w`), `sha256sum`
 * presence, exact byte count, and exact SHA-256 prefix match before `exec`ing
 * `app_process` with `mainClass` and the remaining positional arguments. The
 * pinch and secret text entry points share this script and one staged DEX.
 */
function verifyAndExecScript(mainClass: string): string {
  return [
    'dir="$1"; dex="$2"; want_sha="$3"; want_bytes="$4"; shift 4',
    'if [ -L "$dir" ] || [ ! -d "$dir" ] || [ -L "$dex" ] || [ ! -f "$dex" ] || [ -w "$dex" ]; then',
    "  printf 'ERR:digest-mismatch:unsafe-staged-dex\\n'; exit 1",
    "fi",
    "if ! command -v sha256sum >/dev/null 2>&1; then",
    "  printf 'ERR:digest-unverifiable:sha256sum-missing\\n'; exit 1",
    "fi",
    "got_bytes=$(stat -c '%s' \"$dex\" 2>/dev/null) || { printf 'ERR:digest-mismatch:stat-failed\\n'; exit 1; }",
    'if [ "$got_bytes" != "$want_bytes" ]; then',
    "  printf 'ERR:digest-mismatch:size-mismatch\\n'; exit 1",
    "fi",
    "got_line=$(sha256sum \"$dex\" 2>/dev/null) || { printf 'ERR:digest-unverifiable:sha256sum-failed\\n'; exit 1; }",
    "got_sha=${got_line%%[[:space:]]*}",
    'if [ "$got_sha" != "$want_sha" ]; then',
    "  printf 'ERR:digest-mismatch:sha256-mismatch\\n'; exit 1",
    "fi",
    `exec env CLASSPATH="$dex" app_process / ${mainClass} "$@"`,
  ].join("\n");
}

const VERIFY_AND_EXEC_PINCH_SCRIPT = verifyAndExecScript(PINCH_MAIN_CLASS);
const VERIFY_AND_EXEC_TEXT_SCRIPT = verifyAndExecScript(TEXT_MAIN_CLASS);

/** PID-identity-verified remote signal: confirms /proc/$pid/cmdline contains app_process before kill. */
function makeKillScript(signalFlag: "-TERM" | "-9"): string {
  return [
    'pid="$1"',
    "if [ -r \"/proc/$pid/cmdline\" ] && tr '\\0' ' ' < \"/proc/$pid/cmdline\" 2>/dev/null | grep -q 'app_process'; then",
    `  kill ${signalFlag} "$pid" 2>/dev/null || true`,
    "fi",
  ].join("\n");
}

const KILL_TERM_SCRIPT = makeKillScript("-TERM");
const KILL_KILL_SCRIPT = makeKillScript("-9");

/** Guarded session directory removal: refuses symlinks and non-directories before rm -rf. */
const REMOVE_PINCH_DIR_SCRIPT = 'if [ ! -L "$1" ] && [ -d "$1" ]; then rm -rf "$1"; fi';

function serialFlag(serial?: string): readonly string[] {
  return serial ? ["-s", serial] : [];
}

export function isManagedPinchDirPath(dir: string): boolean {
  return PINCH_DIR_RE.test(dir);
}

export function isManagedPinchDexPath(dexPath: string): boolean {
  return PINCH_DEX_RE.test(dexPath);
}

/** Derive confined remote directory and DEX paths for a 16-hex session token. */
export function pinchPathsForToken(token: string): {
  readonly remoteDir: string;
  readonly remoteDex: string;
} {
  if (!PINCH_TOKEN_RE.test(token)) {
    throw new Error(`android-pinch-unsafe-path: invalid session token "${token}".`);
  }
  const remoteDir = `/data/local/tmp/browx-pinch-${token}`;
  return {
    remoteDir,
    remoteDex: `${remoteDir}/pinch.dex`,
  };
}

function assertManagedPinchDir(dir: string): void {
  if (!isManagedPinchDirPath(dir)) {
    throw new Error(`android-pinch-unsafe-path: refused unmanaged pinch dir "${dir}".`);
  }
}

function assertManagedPinchDex(dexPath: string): void {
  if (!isManagedPinchDexPath(dexPath)) {
    throw new Error(`android-pinch-unsafe-path: refused unmanaged pinch dex "${dexPath}".`);
  }
}

function assertValidGestureArgs(args: readonly number[]): void {
  if (args.length !== 10) {
    throw new Error(`android-pinch-invalid-args: expected 10 gesture args, got ${args.length}.`);
  }
  for (let i = 0; i < 8; i += 1) {
    const val = args[i]!;
    if (!Number.isSafeInteger(val) || val < HELPER_COORD_MIN || val > HELPER_COORD_MAX) {
      throw new Error(
        `android-pinch-invalid-args: coordinate arg[${i}] must be integer in ${HELPER_COORD_MIN}..${HELPER_COORD_MAX}, got ${String(val)}.`,
      );
    }
  }
  const durationMs = args[8]!;
  if (
    !Number.isSafeInteger(durationMs) ||
    durationMs < HELPER_DURATION_MIN ||
    durationMs > HELPER_DURATION_MAX
  ) {
    throw new Error(
      `android-pinch-invalid-args: durationMs must be integer in ${HELPER_DURATION_MIN}..${HELPER_DURATION_MAX}, got ${String(durationMs)}.`,
    );
  }
  const steps = args[9]!;
  if (!Number.isSafeInteger(steps) || steps < HELPER_STEPS_MIN || steps > HELPER_STEPS_MAX) {
    throw new Error(
      `android-pinch-invalid-args: steps must be integer in ${HELPER_STEPS_MIN}..${HELPER_STEPS_MAX}, got ${String(steps)}.`,
    );
  }
}

/** `adb [-s serial] shell sh -c 'mkdir "$1" && chmod 0700 "$1"' _ <remoteDir>`. */
export function mkdirPinchDirArgs(remoteDir: string, serial?: string): readonly string[] {
  assertManagedPinchDir(remoteDir);
  return [
    ...serialFlag(serial),
    "shell",
    "sh",
    "-c",
    shellQuote(MKDIR_PINCH_DIR_SCRIPT),
    "_",
    shellQuote(remoteDir),
  ];
}

/** `adb [-s serial] push <localDex> <remoteDex>`. */
export function pushPinchDexArgs(
  localDex: string,
  remoteDex: string,
  serial?: string,
): readonly string[] {
  if (!localDex.trim()) {
    throw new Error("android-pinch-unsafe-path: localDex path must be non-empty.");
  }
  assertManagedPinchDex(remoteDex);
  return [...serialFlag(serial), "push", localDex, remoteDex];
}

/** `adb [-s serial] shell chmod 0444 <remoteDex>` (required for Android 14+ read-only DEX). */
export function chmodPinchDexArgs(remoteDex: string, serial?: string): readonly string[] {
  assertManagedPinchDex(remoteDex);
  return [...serialFlag(serial), "shell", "chmod", "0444", shellQuote(remoteDex)];
}

/** The staged DEX a helper launch verifies on the device before `exec`. */
export interface StagedHelperDex {
  readonly remoteDir: string;
  readonly remoteDex: string;
  readonly expectedSha256: string;
  readonly expectedBytes: number;
  readonly serial?: string;
}

export interface VerifyAndExecPinchOpts extends StagedHelperDex {
  readonly gestureArgs: PinchHelperArgTuple;
}

/**
 * Single positional `sh -c` invocation that verifies non-symlink/read-only
 * state, byte size, and on-device `sha256sum` before `exec`ing `app_process`.
 */
export function verifyAndExecPinchArgs(opts: VerifyAndExecPinchOpts): readonly string[] {
  const prefix = verifyAndExecPrefix(VERIFY_AND_EXEC_PINCH_SCRIPT, opts);
  assertValidGestureArgs(opts.gestureArgs);
  return [...prefix, ...opts.gestureArgs.map((n) => String(n))];
}

/** The two secret text helper modes. Neither carries any typed byte. */
export type TextHelperMode = "type" | "clear-type";

/**
 * The same verify-then-`exec` invocation for the secret text entry point
 * (RFC 0019 D5). The only trailing argument is the fixed mode word: the text
 * itself travels on the child's stdin and never appears in this argv.
 */
export function verifyAndExecTextArgs(
  opts: StagedHelperDex & { readonly mode: TextHelperMode },
): readonly string[] {
  if (opts.mode !== "type" && opts.mode !== "clear-type") {
    throw new Error(`android-pinch-invalid-args: unknown text helper mode "${String(opts.mode)}".`);
  }
  return [...verifyAndExecPrefix(VERIFY_AND_EXEC_TEXT_SCRIPT, opts), opts.mode];
}

/** The fixed `adb shell sh -c <script> _ <dir> <dex> <sha> <bytes>` prefix,
 *  after confining the paths and validating the expected digest and size. */
function verifyAndExecPrefix(script: string, opts: StagedHelperDex): string[] {
  assertManagedPinchDir(opts.remoteDir);
  assertManagedPinchDex(opts.remoteDex);
  if (opts.remoteDex !== `${opts.remoteDir}/pinch.dex`) {
    throw new Error("android-pinch-unsafe-path: remoteDex must live directly inside remoteDir.");
  }
  if (!SHA256_LOWER_HEX_RE.test(opts.expectedSha256)) {
    throw new Error(
      "android-pinch-invalid-pin: expectedSha256 must be 64 lowercase hexadecimal characters.",
    );
  }
  if (
    !Number.isSafeInteger(opts.expectedBytes) ||
    opts.expectedBytes <= 0 ||
    opts.expectedBytes > ANDROID_PINCH_MAX_BYTES
  ) {
    throw new Error(
      `android-pinch-invalid-pin: expectedBytes must be integer in 1..${ANDROID_PINCH_MAX_BYTES}, got ${String(opts.expectedBytes)}.`,
    );
  }
  return [
    ...serialFlag(opts.serial),
    "shell",
    "sh",
    "-c",
    shellQuote(script),
    "_",
    shellQuote(opts.remoteDir),
    shellQuote(opts.remoteDex),
    shellQuote(opts.expectedSha256),
    shellQuote(String(opts.expectedBytes)),
  ];
}

/**
 * Send `TERM` or `KILL` to a remote `app_process` PID only after verifying
 * `/proc/$pid/cmdline` still belongs to `app_process` (RFC 0018 D10).
 */
export function killRemotePinchArgs(
  pid: number,
  signal: "TERM" | "KILL",
  serial?: string,
): readonly string[] {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(
      `android-pinch-invalid-args: pid must be a positive integer, got ${String(pid)}.`,
    );
  }
  const script = signal === "TERM" ? KILL_TERM_SCRIPT : KILL_KILL_SCRIPT;
  return [...serialFlag(serial), "shell", "sh", "-c", shellQuote(script), "_", String(pid)];
}

/** Guarded `rm -rf` of a confined pinch session directory (refuses symlinks). */
export function removePinchDirArgs(remoteDir: string, serial?: string): readonly string[] {
  assertManagedPinchDir(remoteDir);
  return [
    ...serialFlag(serial),
    "shell",
    "sh",
    "-c",
    shellQuote(REMOVE_PINCH_DIR_SCRIPT),
    "_",
    shellQuote(remoteDir),
  ];
}

/** Parse a `PID:<integer>` stdout line from PinchMain, or null if not a valid PID line. */
export function parsePinchPidLine(rawLine: string): number | null {
  const line = rawLine.replace(/\r$/, "").trim();
  const match = PID_LINE_RE.exec(line);
  if (!match) return null;
  const pid = Number(match[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

const TOKEN_TO_CODE: Readonly<Record<string, string>> = {
  "digest-mismatch": "android-pinch-digest-mismatch",
  "digest-unverifiable": "android-pinch-digest-unverifiable",
  "api-unsupported": "android-pinch-api-unsupported",
  "inject-denied": "android-pinch-inject-denied",
  timeout: "android-pinch-timeout",
  "invalid-args": "android-pinch-invalid-args",
  "inject-failed": "android-pinch-inject-failed",
};

export type PinchOutputParseResult =
  | { readonly ok: true; readonly pid: number | null }
  | {
      readonly ok: false;
      readonly pid: number | null;
      readonly code: string;
      readonly token: string;
      readonly detail: string;
    };

/** Parse combined stdout/stderr from `verifyAndExecPinchArgs` into a structured outcome. */
export function parsePinchOutput(stdout: string, stderr = ""): PinchOutputParseResult {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  let pid: number | null = null;
  let sawOk = false;
  let errMatch: { token: string; detail: string } | null = null;

  for (const line of lines) {
    if (pid === null) {
      const parsedPid = parsePinchPidLine(line);
      if (parsedPid !== null) {
        pid = parsedPid;
        continue;
      }
    }
    if (line === "OK") {
      sawOk = true;
      continue;
    }
    const match = ERR_LINE_RE.exec(line);
    if (match) {
      errMatch = {
        token: match[1]!,
        detail: (match[2] ?? "").trim(),
      };
    }
  }

  if (errMatch) {
    return {
      ok: false,
      pid,
      code: TOKEN_TO_CODE[errMatch.token] ?? "android-pinch-inject-failed",
      token: errMatch.token,
      detail: errMatch.detail,
    };
  }
  if (sawOk) {
    return { ok: true, pid };
  }

  const firstFallback =
    lines.find((line) => parsePinchPidLine(line) === null) ??
    stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ??
    "helper exited without OK";

  return {
    ok: false,
    pid,
    code: "android-pinch-inject-failed",
    token: "inject-failed",
    detail: firstFallback,
  };
}
