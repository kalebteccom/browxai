// Shared stand-in `adb` fixture for CI keystones.
//
// The `android-app` engine invokes `execFile("adb", argv)` on every call, so
// placing a POSIX `adb` executable first on `PATH` lets a keystone drive the
// real `createServer` with `native-device` enabled, without an Android SDK or
// emulator. Every invocation's exact argv is appended as a JSON line to a log
// file, and the stand-in answers `devices`, `getprop`, `dumpsys window`,
// `uiautomator dump`, `screencap`, `wm size`, `pm`, `am`, `cmd package`, and
// `input` from a mutable JSON state file.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

export interface FakeAdbDevice {
  serial: string;
  state?: string;
  model?: string;
  release?: string;
  sdk?: number;
  bootCompleted?: string;
}

export interface FakeAdbOptions {
  /** Attached rows returned by `adb devices`. Default: one emulator. */
  devices?: FakeAdbDevice[];
  /** `package/activity` for `dumpsys window`, or null for no focus window. */
  foreground?: string | null;
  /** UiAutomator XML dump returned by `exec-out uiautomator dump /dev/tty`. */
  hierarchy?: string;
  /** Installed third-party packages returned by `pm list packages -3`. */
  packages?: string[];
  /** Installed system packages returned by `pm list packages -s`. */
  systemPackages?: string[];
  /** Display size returned by `wm size`. Default: `"1080x2220"`. */
  screenSize?: string;
  /** Optional basename -> package name map served by a stand-in `aapt2` binary
   *  installed alongside `adb` in `binDir`. Unknown basenames exit non-zero. */
  aapt2Packages?: Record<string, string>;
  /** Optional package -> running PID map for `adb shell pidof <pkg>`. */
  pids?: Record<string, number | null>;
  /** Lines emitted by `adb logcat` when no PID-specific lines match. */
  logcatLines?: string[];
  /** Optional PID string -> logcat lines map for `adb logcat --pid=<pid>`. */
  logcatByPid?: Record<string, string[]>;
  /** How long fake `adb shell screenrecord` runs before exiting naturally (ms). Default 15000. */
  screenrecordDurationMs?: number;
  /** Base64 bytes written by fake `adb shell screenrecord`. Defaults to an MP4 ftyp header. */
  screenrecordPayloadBase64?: string;
}

interface FakeAdbState {
  devices: FakeAdbDevice[];
  foreground: string | null;
  hierarchy: string;
  packages: string[];
  systemPackages: string[];
  screenSize: string;
  aapt2Packages: Record<string, string>;
  pids: Record<string, number | null>;
  logcatLines: string[];
  logcatByPid: Record<string, string[]>;
  screenrecordDurationMs: number;
  screenrecordPayloadBase64: string;
}

export interface FakeAdbHandle {
  readonly binDir: string;
  readonly logPath: string;
  readonly statePath: string;
  /** Simulated device `/data/local/tmp/` directory for `screenrecord` / `pull` / `rm`. */
  readonly remoteDir: string;
  /** Prepend `binDir` onto `process.env.PATH` and return a restore function. */
  installOnPath(): () => void;
  /** Patch the live state read by subsequent fake `adb` calls. */
  update(patch: Partial<FakeAdbOptions>): void;
  /** Every `adb` invocation logged so far, as its exact argv array. */
  readLog(): string[][];
  /** Every logged invocation flattened to `"arg1 arg2 ..."` for quick assertions. */
  readLogLines(): string[];
  /** Clear the invocation log. */
  clearLog(): void;
  /** Restore `PATH` if still installed and remove the temp directory. */
  cleanup(): void;
}

/** A realistic UiAutomator dump with a button and a password EditText so
 *  `snapshot`, `click`, `fill` and `act_and_diff` keystones share one default. */
export const DEFAULT_FAKE_HIERARCHY =
  "<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>" +
  '<hierarchy rotation="0">' +
  '<node index="0" text="" resource-id="" class="android.widget.FrameLayout" ' +
  'package="com.acme.app" content-desc="" checkable="false" checked="false" ' +
  'clickable="false" enabled="true" focusable="false" focused="false" ' +
  'scrollable="false" long-clickable="false" password="false" selected="false" ' +
  'bounds="[0,0][1080,2220]">' +
  '<node index="0" text="Submit" resource-id="com.acme.app:id/submit-btn" ' +
  'class="android.widget.Button" package="com.acme.app" content-desc="" ' +
  'checkable="false" checked="false" clickable="true" enabled="true" ' +
  'focusable="true" focused="false" scrollable="false" long-clickable="false" ' +
  'password="false" selected="false" bounds="[100,200][400,300]" />' +
  '<node index="1" text="" resource-id="com.acme.app:id/password-field" ' +
  'class="android.widget.EditText" package="com.acme.app" content-desc="Password" ' +
  'checkable="false" checked="false" clickable="true" enabled="true" ' +
  'focusable="true" focused="false" scrollable="false" long-clickable="false" ' +
  'password="true" selected="false" bounds="[100,360][980,460]" />' +
  "</node></hierarchy>";

/** Minimal valid 1x1 transparent PNG (67 bytes, valid PNG signature). */
const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
/** Minimal 32-byte ISO BMFF MP4 `ftypisom` header for fake `screenrecord`. */
const DEFAULT_MP4_BASE64 = "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDE=";

function shSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function buildDriverSource(statePath: string, logPath: string, remoteDir: string): string {
  return [
    'import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";',
    'import { basename, dirname, join } from "node:path";',
    `const STATE_PATH = ${JSON.stringify(statePath)};`,
    `const LOG_PATH = ${JSON.stringify(logPath)};`,
    `const REMOTE_DIR = ${JSON.stringify(remoteDir)};`,
    `const PNG_BYTES = Buffer.from(${JSON.stringify(PNG_1X1_BASE64)}, "base64");`,
    `const DEFAULT_MP4_B64 = ${JSON.stringify(DEFAULT_MP4_BASE64)};`,
    "function main() {",
    "const args = process.argv.slice(2);",
    'appendFileSync(LOG_PATH, JSON.stringify(args) + "\\n");',
    'const state = JSON.parse(readFileSync(STATE_PATH, "utf8"));',
    'let serial = "";',
    "let rest = args;",
    'if (args[0] === "-s" && args.length >= 2) {',
    "  serial = args[1];",
    "  rest = args.slice(2);",
    "}",
    "function unquote(raw) {",
    '  if (typeof raw !== "string") return "";',
    '  if (raw.length >= 2 && raw.startsWith("\'") && raw.endsWith("\'")) {',
    "    return raw.slice(1, -1).replaceAll(\"'\\\\''\", \"'\");",
    "  }",
    "  return raw;",
    "}",
    'if (rest[0] === "devices") {',
    '  let out = "List of devices attached\\n";',
    "  for (const d of state.devices ?? []) {",
    '    out += `${d.serial}\\t${d.state ?? "device"}\\n`;',
    "  }",
    '  process.stdout.write(out + "\\n");',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "exec-out" && rest[1] === "uiautomator") {',
    "  process.stdout.write(`${state.hierarchy}\\nUI hierchary dumped to: /dev/tty\\n`);",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "exec-out" && rest[1] === "screencap") {',
    "  process.stdout.write(PNG_BYTES);",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "getprop") {',
    "  const dev = (state.devices ?? []).find((d) => d.serial === serial) ?? {};",
    "  const prop = unquote(rest[2]);",
    '  if (prop === "ro.product.model") process.stdout.write(`${dev.model ?? "Pixel 8"}\\n`);',
    '  else if (prop === "ro.build.version.release") process.stdout.write(`${dev.release ?? "14"}\\n`);',
    '  else if (prop === "ro.build.version.sdk") process.stdout.write(`${dev.sdk ?? 34}\\n`);',
    '  else if (prop === "sys.boot_completed") process.stdout.write(`${dev.bootCompleted ?? "1"}\\n`);',
    '  else process.stdout.write("\\n");',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "dumpsys" && rest[2] === "window") {',
    "  if (state.foreground) {",
    "    process.stdout.write(`  mCurrentFocus=Window{1234567 u0 ${state.foreground}}\\n`);",
    "  } else {",
    '    process.stdout.write("  mCurrentFocus=null\\n");',
    "  }",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "wm" && rest[2] === "size") {',
    '  process.stdout.write(`Physical size: ${state.screenSize ?? "1080x2220"}\\n`);',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "pm" && rest[2] === "list" && rest[3] === "packages") {',
    '  const pkgs = rest.includes("-s")',
    "    ? (state.systemPackages ?? [])",
    '    : rest.includes("-3")',
    "      ? (state.packages ?? [])",
    "      : [...(state.packages ?? []), ...(state.systemPackages ?? [])];",
    '  process.stdout.write(pkgs.map((p) => `package:${p}`).join("\\n") + (pkgs.length ? "\\n" : ""));',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "cmd" && rest[2] === "package" && rest[3] === "resolve-activity") {',
    "  const pkg = unquote(rest[rest.length - 1]);",
    "  process.stdout.write(`priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true\\n${pkg}/.MainActivity\\n`);",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "pm" && rest[2] === "clear") {',
    '  process.stdout.write("Success\\n");',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "am" && rest[2] === "start") {',
    '  process.stdout.write("Starting: Intent { act=android.intent.action.MAIN }\\n");',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "install" || rest[0] === "uninstall") {',
    '  process.stdout.write("Success\\n");',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "pidof") {',
    "  const pkg = unquote(rest[2]);",
    "  const pid = (state.pids ?? {})[pkg];",
    '  if (typeof pid === "number" && pid > 0) {',
    "    process.stdout.write(`${pid}\\n`);",
    "    process.exit(0);",
    "  }",
    "  process.exit(1);",
    "}",
    'if (rest[0] === "logcat") {',
    '  const pidArg = rest.find((a) => a.startsWith("--pid="));',
    '  const pidKey = pidArg ? pidArg.slice("--pid=".length) : "";',
    "  const lines =",
    "    pidKey && state.logcatByPid && Array.isArray(state.logcatByPid[pidKey])",
    "      ? state.logcatByPid[pidKey]",
    "      : (state.logcatLines ?? []);",
    '  if (lines.length) process.stdout.write(lines.join("\\n") + "\\n");',
    '  process.on("SIGTERM", () => process.exit(0));',
    '  process.on("SIGINT", () => process.exit(0));',
    "  setTimeout(() => process.exit(0), 15_000);",
    "  return;",
    "}",
    'if (rest[0] === "shell" && rest[1] === "screenrecord") {',
    "  const remotePath = unquote(rest[rest.length - 1]);",
    "  const name = basename(remotePath);",
    '  const payload = Buffer.from(state.screenrecordPayloadBase64 || DEFAULT_MP4_B64, "base64");',
    "  let done = false;",
    "  const finish = () => {",
    "    if (done) return;",
    "    done = true;",
    "    mkdirSync(REMOTE_DIR, { recursive: true });",
    "    writeFileSync(join(REMOTE_DIR, name), payload);",
    "    process.exit(0);",
    "  };",
    '  process.on("SIGINT", finish);',
    '  process.on("SIGTERM", finish);',
    '  const ms = typeof state.screenrecordDurationMs === "number" ? state.screenrecordDurationMs : 15_000;',
    "  setTimeout(finish, ms);",
    "  return;",
    "}",
    'if (rest[0] === "pull") {',
    '  const remoteName = basename(rest[1] ?? "");',
    "  const localPath = rest[2];",
    "  const src = join(REMOTE_DIR, remoteName);",
    "  if (!localPath || !existsSync(src)) {",
    '    process.stderr.write("adb: error: failed to stat remote object\\n");',
    "    process.exit(1);",
    "  }",
    "  mkdirSync(dirname(localPath), { recursive: true });",
    "  copyFileSync(src, localPath);",
    '  process.stdout.write("1 file pulled.\\n");',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "rm") {',
    "  const target = unquote(rest[rest.length - 1]);",
    "  rmSync(join(REMOTE_DIR, basename(target)), { force: true });",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "emu" && rest[1] === "kill") {',
    '  process.stdout.write("OK\\n");',
    "  process.exit(0);",
    "}",
    "process.exit(0);",
    "}",
    "main();",
    "",
  ].join("\n");
}

/** Create an isolated stand-in `adb` fixture directory with an executable `adb`
 *  wrapper, mutable JSON state, and an argv JSONL log. */
export function createFakeAdb(options: FakeAdbOptions = {}): FakeAdbHandle {
  const root = mkdtempSync(join(tmpdir(), "browx-fake-adb-"));
  const binDir = join(root, "bin");
  const remoteDir = join(root, "remote");
  const statePath = join(root, "state.json");
  const logPath = join(root, "adb.jsonl");
  const driverPath = join(root, "fake-adb-driver.mjs");
  const aapt2DriverPath = join(root, "fake-aapt2-driver.mjs");
  const adbPath = join(binDir, "adb");
  const aapt2Path = join(binDir, "aapt2");

  let state: FakeAdbState = {
    devices: options.devices ?? [{ serial: "emulator-5554" }],
    foreground:
      options.foreground !== undefined ? options.foreground : "com.acme.app/.MainActivity",
    hierarchy: options.hierarchy ?? DEFAULT_FAKE_HIERARCHY,
    packages: options.packages ?? ["com.acme.app"],
    systemPackages: options.systemPackages ?? ["com.android.settings"],
    screenSize: options.screenSize ?? "1080x2220",
    aapt2Packages: options.aapt2Packages ?? {},
    pids: options.pids ?? { "com.acme.app": 4242 },
    logcatLines: options.logcatLines ?? [],
    logcatByPid: options.logcatByPid ?? {},
    screenrecordDurationMs: options.screenrecordDurationMs ?? 15_000,
    screenrecordPayloadBase64: options.screenrecordPayloadBase64 ?? DEFAULT_MP4_BASE64,
  };

  mkdirSync(binDir, { recursive: true });
  mkdirSync(remoteDir, { recursive: true });
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  writeFileSync(logPath, "");
  writeFileSync(driverPath, buildDriverSource(statePath, logPath, remoteDir));
  const binScript = `#!/bin/sh\nexec ${shSingleQuote(process.execPath)} ${shSingleQuote(driverPath)} "$@"\n`;
  writeFileSync(adbPath, binScript);
  chmodSync(adbPath, 0o755);

  const aapt2DriverSource = [
    'import { readFileSync } from "node:fs";',
    'import { basename } from "node:path";',
    `const STATE_PATH = ${JSON.stringify(statePath)};`,
    "const args = process.argv.slice(2);",
    'const state = JSON.parse(readFileSync(STATE_PATH, "utf8"));',
    'if (args[0] === "version" || args[0] === "--version") {',
    '  process.stdout.write("Android Asset Packaging Tool (aapt) 2:19-fake\\n");',
    "  process.exit(0);",
    "}",
    'if (args[0] === "dump" && args[1] === "packagename" && args[2]) {',
    "  const map = state.aapt2Packages ?? {};",
    "  const pkg = map[basename(args[2])];",
    "  if (pkg) {",
    '    process.stdout.write(pkg + "\\n");',
    "    process.exit(0);",
    "  }",
    "}",
    'process.stderr.write("error: failed to open APK\\n");',
    "process.exit(1);",
    "",
  ].join("\n");
  writeFileSync(aapt2DriverPath, aapt2DriverSource);
  writeFileSync(
    aapt2Path,
    `#!/bin/sh\nexec ${shSingleQuote(process.execPath)} ${shSingleQuote(aapt2DriverPath)} "$@"\n`,
  );
  chmodSync(aapt2Path, 0o755);

  let restorePath: (() => void) | undefined;

  return {
    binDir,
    logPath,
    statePath,
    remoteDir,
    installOnPath() {
      const prior = process.env.PATH;
      process.env.PATH = prior ? `${binDir}${delimiter}${prior}` : binDir;
      let restored = false;
      const restore = () => {
        if (restored) return;
        restored = true;
        if (prior === undefined) delete process.env.PATH;
        else process.env.PATH = prior;
        if (restorePath === restore) restorePath = undefined;
      };
      restorePath = restore;
      return restore;
    },
    update(patch) {
      state = {
        ...state,
        ...(patch.devices !== undefined ? { devices: patch.devices } : {}),
        ...(patch.foreground !== undefined ? { foreground: patch.foreground } : {}),
        ...(patch.hierarchy !== undefined ? { hierarchy: patch.hierarchy } : {}),
        ...(patch.packages !== undefined ? { packages: patch.packages } : {}),
        ...(patch.systemPackages !== undefined ? { systemPackages: patch.systemPackages } : {}),
        ...(patch.screenSize !== undefined ? { screenSize: patch.screenSize } : {}),
        ...(patch.aapt2Packages !== undefined ? { aapt2Packages: patch.aapt2Packages } : {}),
        ...(patch.pids !== undefined ? { pids: patch.pids } : {}),
        ...(patch.logcatLines !== undefined ? { logcatLines: patch.logcatLines } : {}),
        ...(patch.logcatByPid !== undefined ? { logcatByPid: patch.logcatByPid } : {}),
        ...(patch.screenrecordDurationMs !== undefined
          ? { screenrecordDurationMs: patch.screenrecordDurationMs }
          : {}),
        ...(patch.screenrecordPayloadBase64 !== undefined
          ? { screenrecordPayloadBase64: patch.screenrecordPayloadBase64 }
          : {}),
      };
      writeFileSync(statePath, JSON.stringify(state, null, 2));
    },
    readLog() {
      if (!existsSync(logPath)) return [];
      const raw = readFileSync(logPath, "utf8").trim();
      if (!raw) return [];
      return raw.split("\n").map((line) => JSON.parse(line) as string[]);
    },
    readLogLines() {
      return this.readLog().map((argv) => argv.join(" "));
    },
    clearLog() {
      writeFileSync(logPath, "");
    },
    cleanup() {
      restorePath?.();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
