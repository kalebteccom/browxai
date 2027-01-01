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
  readdirSync,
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
  /** Lines returned by `adb shell cat /proc/net/unix` (for WebView socket discovery). */
  unixSockets?: string[];
  /** Map from remote socket name (e.g. `localabstract:chrome_devtools_remote`) to
   *  local loopback target TCP port that `adb forward tcp:<port> <socket>` proxies to. */
  forwardTargets?: Record<string, number>;
  /** Packages that should fail `run-as <pkg>` with `package not debuggable`. */
  nonDebuggablePackages?: string[];
  /** Outcome simulated by fake `app_process` pinch helper (`"ok"` by default). */
  pinchMode?: "ok" | "inject-denied" | "api-unsupported" | "timeout" | "digest-unverifiable";
  /** Fake PID printed on line 1 (`PID:<n>`) by fake `app_process`. Default 9191. */
  pinchFakePid?: number;
  /** Optional delay in ms before fake `app_process` prints `OK` (for mid-gesture abort tests). */
  pinchDelayMs?: number;
  /** Optional host file written as soon as fake `app_process` emits `PID:<n>` (ready sentinel). */
  pinchStartedSentinelPath?: string | null;
  /** Outcome of the fake secret text helper (`TextMain`). Default `"ok"`. */
  textMode?: "ok" | "unsupported-chars";
  /** After this many text helper runs, swap the hierarchy for `hierarchyAfterText`
   *  (simulates focus leaving the password field mid-typing). Null disables. */
  textFocusLossAfter?: number | null;
  /** The hierarchy served once `textFocusLossAfter` text runs completed. */
  hierarchyAfterText?: string | null;
  /** Output of `adb shell settings get system show_password`. Default `"null"`. */
  showPassword?: string;
  /** Strings the stand-in watches for in its own environment; any hit is logged. */
  watchValues?: string[];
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
  unixSockets: string[];
  forwardTargets: Record<string, number>;
  nonDebuggablePackages: string[];
  pinchMode: "ok" | "inject-denied" | "api-unsupported" | "timeout" | "digest-unverifiable";
  pinchFakePid: number;
  pinchDelayMs: number;
  pinchStartedSentinelPath: string | null;
  textMode: "ok" | "unsupported-chars";
  textFocusLossAfter: number | null;
  hierarchyAfterText: string | null;
  showPassword: string;
  watchValues: string[];
}

/** One run of the fake secret text helper: its mode word and the bytes it read on stdin. */
export interface FakeTextRun {
  mode: string;
  stdin: string;
}

export interface FakeAdbHandle {
  readonly binDir: string;
  readonly logPath: string;
  readonly statePath: string;
  /** Every fake text helper run, in order. */
  readTextRuns(): FakeTextRun[];
  /** argv heads of invocations whose environment held a watched value. */
  readEnvHits(): string[];
  /** Simulated device `/data/local/tmp/` directory for `screenrecord` / `pull` / `rm`. */
  readonly remoteDir: string;
  /** Simulated device filesystem root for scratch (`/sdcard/Download/...`) and `run-as` app-data. */
  readonly deviceFsDir: string;
  /** Prepend `binDir` onto `process.env.PATH` and return a restore function. */
  installOnPath(): () => void;
  /** Patch the live state read by subsequent fake `adb` calls. */
  update(patch: Partial<FakeAdbOptions>): void;
  /** Currently active forwarded local TCP ports that have not yet been removed. */
  activeForwards(): number[];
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

function buildForwardProxySource(): string {
  return [
    'import { writeFileSync } from "node:fs";',
    'import { connect, createServer } from "node:net";',
    "const localPort = Number(process.argv[2]);",
    "const targetPort = Number(process.argv[3]);",
    "const readyFile = process.argv[4];",
    "const sockets = new Set();",
    "const server = createServer((client) => {",
    '  const upstream = connect(targetPort, "127.0.0.1");',
    "  sockets.add(client);",
    "  sockets.add(upstream);",
    "  const drop = () => {",
    "    sockets.delete(client);",
    "    sockets.delete(upstream);",
    "    client.destroy();",
    "    upstream.destroy();",
    "  };",
    '  client.on("error", drop);',
    '  upstream.on("error", drop);',
    '  client.on("close", () => { sockets.delete(client); upstream.end(); });',
    '  upstream.on("close", () => { sockets.delete(upstream); client.end(); });',
    "  client.pipe(upstream);",
    "  upstream.pipe(client);",
    "});",
    "function shutdown() {",
    "  for (const s of sockets) s.destroy();",
    "  server.close(() => process.exit(0));",
    "  setTimeout(() => process.exit(0), 200).unref();",
    "}",
    'process.on("SIGTERM", shutdown);',
    'process.on("SIGINT", shutdown);',
    'server.on("error", () => process.exit(1));',
    'server.listen(localPort, "127.0.0.1", () => {',
    '  if (readyFile) writeFileSync(readyFile, "ready\\n");',
    "});",
    "setTimeout(shutdown, 180_000).unref();",
    "",
  ].join("\n");
}

interface DriverPaths {
  statePath: string;
  logPath: string;
  remoteDir: string;
  deviceFsDir: string;
  forwardsDir: string;
  proxyPath: string;
  textLogPath: string;
  envHitsPath: string;
}

/** The fake `TextMain` and `settings get` branches, spliced into the driver
 *  before the pinch branch. `verifyStaged` is shared with the pinch branch. */
function textHelperBranch(): string[] {
  return [
    'if (rest[0] === "shell" && rest[1] === "settings" && rest[2] === "get") {',
    '  process.stdout.write(`${state.showPassword ?? "null"}\\n`);',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "sh" && rest[2] === "-c" && unquote(rest[3]).includes("com.kalebtec.browxai.pinch.TextMain")) {',
    "  const posArgs = rest.slice(5).map(unquote);",
    "  verifyStaged(posArgs);",
    "  const input = readFileSync(0);",
    '  appendFileSync(TEXT_LOG_PATH, JSON.stringify({ mode: posArgs[4], b64: input.toString("base64") }) + "\\n");',
    "  process.stdout.write(`PID:${state.pinchFakePid ?? 9191}\\n`);",
    '  if (state.textMode === "unsupported-chars") {',
    '    process.stdout.write("ERR:unsupported-chars:no key mapping on the virtual keyboard\\n");',
    "    process.exit(1);",
    "  }",
    "  const runs = (state.textRuns ?? 0) + 1;",
    "  state.textRuns = runs;",
    '  if (typeof state.textFocusLossAfter === "number" && runs >= state.textFocusLossAfter && state.hierarchyAfterText) {',
    "    state.hierarchy = state.hierarchyAfterText;",
    "  }",
    "  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));",
    '  process.stdout.write("OK\\n");',
    "  process.exit(0);",
    "}",
  ];
}

function buildDriverSource(paths: DriverPaths): string {
  const { statePath, logPath, remoteDir, deviceFsDir, forwardsDir, proxyPath } = paths;
  return [
    'import { spawn } from "node:child_process";',
    'import { createHash } from "node:crypto";',
    'import { appendFileSync, chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";',
    'import { basename, dirname, join } from "node:path";',
    `const STATE_PATH = ${JSON.stringify(statePath)};`,
    `const LOG_PATH = ${JSON.stringify(logPath)};`,
    `const TEXT_LOG_PATH = ${JSON.stringify(paths.textLogPath)};`,
    `const ENV_HITS_PATH = ${JSON.stringify(paths.envHitsPath)};`,
    `const REMOTE_DIR = ${JSON.stringify(remoteDir)};`,
    `const DEVICE_FS_DIR = ${JSON.stringify(deviceFsDir)};`,
    `const FORWARDS_DIR = ${JSON.stringify(forwardsDir)};`,
    `const PROXY_PATH = ${JSON.stringify(proxyPath)};`,
    `const PNG_BYTES = Buffer.from(${JSON.stringify(PNG_1X1_BASE64)}, "base64");`,
    `const DEFAULT_MP4_B64 = ${JSON.stringify(DEFAULT_MP4_BASE64)};`,
    "function sleepSync(ms) {",
    "  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
    "}",
    "function hostDevicePath(remotePath) {",
    '  const rel = String(remotePath || "").replace(/^\\/+/, "");',
    "  return join(DEVICE_FS_DIR, rel);",
    "}",
    "function formatStat(p) {",
    "  let st;",
    "  try { st = lstatSync(p); } catch { return null; }",
    "  if (st.isSymbolicLink()) return `symbolic link:${st.size}\\n`;",
    "  if (st.isDirectory()) return `directory:${st.size}\\n`;",
    "  if (st.isFile()) return `regular file:${st.size}\\n`;",
    "  return `other:${st.size}\\n`;",
    "}",
    "function main() {",
    // The engine starts a recording as one shell line that prints the recorder's PID.
    // It is logged and answered as the plain argv, and the PID is this process.
    "const PID_TAIL = / & echo \\$!; wait \\$!$/;",
    "const given = process.argv.slice(2);",
    "const printsPid = PID_TAIL.test(given.at(-1) ?? '');",
    "const args = printsPid",
    "  ? [...given.slice(0, -1), ...given.at(-1).replace(PID_TAIL, '').split(' ')]",
    "  : given;",
    'appendFileSync(LOG_PATH, JSON.stringify(args) + "\\n");',
    'const state = JSON.parse(readFileSync(STATE_PATH, "utf8"));',
    "const watch = Array.isArray(state.watchValues) ? state.watchValues : [];",
    'if (watch.length > 0 && Object.values(process.env).some((v) => typeof v === "string" && watch.some((w) => v.includes(w)))) {',
    '  appendFileSync(ENV_HITS_PATH, JSON.stringify(args.slice(0, 4)) + "\\n");',
    "}",
    "function verifyStaged(posArgs) {",
    "  const [dir, dex, wantSha, wantBytesRaw] = posArgs;",
    "  const hostDir = hostDevicePath(dir);",
    "  const hostDex = hostDevicePath(dex);",
    "  let dirSt;",
    "  let dexSt;",
    "  try {",
    "    dirSt = lstatSync(hostDir);",
    "    dexSt = lstatSync(hostDex);",
    "  } catch {",
    '    process.stdout.write("ERR:digest-mismatch:unsafe-staged-dex\\n");',
    "    process.exit(1);",
    "  }",
    "  if (dirSt.isSymbolicLink() || !dirSt.isDirectory() || dexSt.isSymbolicLink() || !dexSt.isFile() || (dexSt.mode & 0o222) !== 0) {",
    '    process.stdout.write("ERR:digest-mismatch:unsafe-staged-dex\\n");',
    "    process.exit(1);",
    "  }",
    '  if (state.pinchMode === "digest-unverifiable") {',
    '    process.stdout.write("ERR:digest-unverifiable:sha256sum-missing\\n");',
    "    process.exit(1);",
    "  }",
    "  const bytes = readFileSync(hostDex);",
    "  if (bytes.length !== Number(wantBytesRaw)) {",
    '    process.stdout.write("ERR:digest-mismatch:size-mismatch\\n");',
    "    process.exit(1);",
    "  }",
    '  const gotSha = createHash("sha256").update(bytes).digest("hex");',
    "  if (gotSha !== wantSha) {",
    '    process.stdout.write("ERR:digest-mismatch:sha256-mismatch\\n");',
    "    process.exit(1);",
    "  }",
    "}",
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
    "  if (printsPid) process.stdout.write(`${process.pid}\\n`);",
    '  const ms = typeof state.screenrecordDurationMs === "number" ? state.screenrecordDurationMs : 15_000;',
    "  setTimeout(finish, ms);",
    "  return;",
    "}",
    'if (rest[0] === "shell" && rest[1] === "kill" && rest[2] === "-INT") {',
    "  try {",
    '    process.kill(Number(rest[3]), "SIGINT");',
    "  } catch {}",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "pm" && (rest[2] === "grant" || rest[2] === "revoke")) {',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "mkdir") {',
    "  const target = unquote(rest[rest.length - 1]);",
    "  mkdirSync(hostDevicePath(target), { recursive: true });",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "chmod") {',
    "  const mode = Number.parseInt(unquote(rest[2]), 8);",
    "  const target = unquote(rest[3]);",
    "  if (Number.isFinite(mode) && target) {",
    "    chmodSync(hostDevicePath(target), mode);",
    "  }",
    "  process.exit(0);",
    "}",
    ...textHelperBranch(),
    'if (rest[0] === "shell" && rest[1] === "sh" && rest[2] === "-c") {',
    "  const script = unquote(rest[3]);",
    "  const posArgs = rest.slice(5).map(unquote);",
    '  if (script.includes(\'mkdir "$1" && chmod 0700 "$1"\')) {',
    "    const targetDir = hostDevicePath(posArgs[0]);",
    "    mkdirSync(dirname(targetDir), { recursive: true });",
    "    try {",
    "      mkdirSync(targetDir);",
    "      chmodSync(targetDir, 0o700);",
    "    } catch {",
    '      process.stderr.write("mkdir: cannot create directory: File exists\\n");',
    "      process.exit(1);",
    "    }",
    "    process.exit(0);",
    "  }",
    '  if (script.includes(\'[ ! -L "$1" ] && [ -d "$1" ]\') && script.includes(\'rm -rf "$1"\')) {',
    "    const targetDir = hostDevicePath(posArgs[0]);",
    "    try {",
    "      const st = lstatSync(targetDir);",
    "      if (!st.isSymbolicLink() && st.isDirectory()) {",
    "        rmSync(targetDir, { recursive: true, force: true });",
    "      }",
    "    } catch {}",
    "    process.exit(0);",
    "  }",
    '  if (script.includes("/proc/$pid/cmdline") && script.includes("app_process")) {',
    "    process.exit(0);",
    "  }",
    '  if (script.includes("com.kalebtec.browxai.pinch.PinchMain")) {',
    "    verifyStaged(posArgs);",
    '    const fakePid = typeof state.pinchFakePid === "number" ? state.pinchFakePid : 9191;',
    "    process.stdout.write(`PID:${fakePid}\\n`);",
    "    if (state.pinchStartedSentinelPath) {",
    "      writeFileSync(state.pinchStartedSentinelPath, `${fakePid}\\n`);",
    "    }",
    '    if (state.pinchMode === "inject-denied") {',
    '      process.stdout.write("ERR:inject-denied:SecurityException\\n");',
    "      process.exit(1);",
    "    }",
    '    if (state.pinchMode === "api-unsupported") {',
    '      process.stdout.write("ERR:api-unsupported:sdk below minimum\\n");',
    "      process.exit(1);",
    "    }",
    '    if (state.pinchMode === "timeout") {',
    '      process.stdout.write("ERR:timeout:deadline exceeded\\n");',
    "      process.exit(1);",
    "    }",
    '    const delayMs = typeof state.pinchDelayMs === "number" ? state.pinchDelayMs : 0;',
    "    if (delayMs > 0) {",
    '      process.on("SIGTERM", () => process.exit(143));',
    "      setTimeout(() => {",
    '        process.stdout.write("OK\\n");',
    "        process.exit(0);",
    "      }, delayMs);",
    "      return;",
    "    }",
    '    process.stdout.write("OK\\n");',
    "    process.exit(0);",
    "  }",
    "  const target = posArgs[0];",
    "  const prefixes = posArgs.slice(1);",
    "  for (const p of prefixes) {",
    "    try {",
    "      if (lstatSync(hostDevicePath(p)).isSymbolicLink()) {",
    '        process.stdout.write("symbolic link:0\\n");',
    "        process.exit(0);",
    "      }",
    "    } catch {}",
    "  }",
    "  const out = formatStat(hostDevicePath(target));",
    "  if (!out) {",
    '    process.stderr.write("stat: No such file or directory\\n");',
    "    process.exit(1);",
    "  }",
    "  process.stdout.write(out);",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "stat") {',
    "  const target = unquote(rest[rest.length - 1]);",
    "  const out = formatStat(hostDevicePath(target));",
    "  if (!out) {",
    '    process.stderr.write("stat: No such file or directory\\n");',
    "    process.exit(1);",
    "  }",
    "  process.stdout.write(out);",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "run-as") {',
    "  const pkg = unquote(rest[2]);",
    "  if ((state.nonDebuggablePackages ?? []).includes(pkg)) {",
    "    process.stderr.write(`run-as: package not debuggable: ${pkg}\\n`);",
    "    process.exit(1);",
    "  }",
    '  const appRoot = join(DEVICE_FS_DIR, "app-data", pkg);',
    '  if (rest[3] === "stat") {',
    "    const rel = unquote(rest[rest.length - 1]);",
    "    const out = formatStat(join(appRoot, rel));",
    "    if (!out) {",
    '      process.stderr.write("stat: No such file or directory\\n");',
    "      process.exit(1);",
    "    }",
    "    process.stdout.write(out);",
    "    process.exit(0);",
    "  }",
    '  if (rest[3] === "sh" && rest[4] === "-c") {',
    "    const script = unquote(rest[5]);",
    "    const posArgs = rest.slice(7).map(unquote);",
    '    if (script.includes("stat -c")) {',
    "      const target = posArgs[0];",
    "      const prefixes = posArgs.slice(1);",
    "      for (const p of prefixes) {",
    "        try {",
    "          if (lstatSync(join(appRoot, p)).isSymbolicLink()) {",
    '            process.stdout.write("symbolic link:0\\n");',
    "            process.exit(0);",
    "          }",
    "        } catch {}",
    "      }",
    "      const out = formatStat(join(appRoot, target));",
    "      if (!out) {",
    '        process.stderr.write("stat: No such file or directory\\n");',
    "        process.exit(1);",
    "      }",
    "      process.stdout.write(out);",
    "      process.exit(0);",
    "    }",
    '    if (script.includes("mkdir -p")) {',
    "      const src = hostDevicePath(posArgs[0]);",
    "      const dst = join(appRoot, posArgs[1]);",
    "      const prefixes = posArgs.slice(2);",
    "      try {",
    "        if (lstatSync(src).isSymbolicLink()) {",
    '          process.stderr.write("native-file-symlink-refused:src\\n");',
    "          process.exit(2);",
    "        }",
    "      } catch {}",
    "      for (const p of prefixes) {",
    "        try {",
    "          if (lstatSync(join(appRoot, p)).isSymbolicLink()) {",
    "            process.stderr.write(`native-file-symlink-refused:${p}\\n`);",
    "            process.exit(2);",
    "          }",
    "        } catch {}",
    "      }",
    "      try {",
    "        if (lstatSync(dst).isDirectory()) {",
    "          process.stderr.write(`native-file-not-regular:${posArgs[1]}\\n`);",
    "          process.exit(2);",
    "        }",
    "      } catch {}",
    "      mkdirSync(dirname(dst), { recursive: true });",
    "      copyFileSync(src, dst);",
    "      process.exit(0);",
    "    }",
    "    const src = join(appRoot, posArgs[0]);",
    "    const dst = hostDevicePath(posArgs[1]);",
    "    const prefixes = posArgs.slice(2);",
    "    try {",
    "      if (lstatSync(dst).isSymbolicLink()) {",
    '        process.stderr.write("native-file-symlink-refused:dst\\n");',
    "        process.exit(2);",
    "      }",
    "    } catch {}",
    "    for (const p of prefixes) {",
    "      try {",
    "        if (lstatSync(join(appRoot, p)).isSymbolicLink()) {",
    "          process.stderr.write(`native-file-symlink-refused:${p}\\n`);",
    "          process.exit(2);",
    "        }",
    "      } catch {}",
    "    }",
    "    mkdirSync(dirname(dst), { recursive: true });",
    "    copyFileSync(src, dst);",
    "    process.exit(0);",
    "  }",
    '  if (rest[3] === "cp") {',
    "    const src = join(appRoot, unquote(rest[4]));",
    "    const dst = hostDevicePath(unquote(rest[5]));",
    "    mkdirSync(dirname(dst), { recursive: true });",
    "    copyFileSync(src, dst);",
    "    process.exit(0);",
    "  }",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "push") {',
    "  const localPath = rest[1];",
    "  const remotePath = rest[2];",
    "  if (!localPath || !remotePath || !existsSync(localPath)) {",
    '    process.stderr.write("adb: error: cannot stat local file\\n");',
    "    process.exit(1);",
    "  }",
    "  const dst = hostDevicePath(remotePath);",
    "  mkdirSync(dirname(dst), { recursive: true });",
    "  copyFileSync(localPath, dst);",
    '  process.stdout.write("1 file pushed.\\n");',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "pull") {',
    '  const remoteArg = rest[1] ?? "";',
    "  const localPath = rest[2];",
    "  const devSrc = hostDevicePath(remoteArg);",
    "  const tmpSrc = join(REMOTE_DIR, basename(remoteArg));",
    "  const src = existsSync(devSrc) ? devSrc : tmpSrc;",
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
    '  if (target.startsWith("/data/local/tmp/")) {',
    "    rmSync(join(REMOTE_DIR, basename(target)), { force: true });",
    "  } else {",
    "    rmSync(hostDevicePath(target), { recursive: true, force: true });",
    "  }",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "shell" && rest[1] === "cat" && rest[2] === "/proc/net/unix") {',
    '  const header = "Num       RefCount Protocol Flags    Type St Inode Path\\n";',
    "  const lines = Array.isArray(state.unixSockets) ? state.unixSockets : [];",
    '  process.stdout.write(header + (lines.length ? lines.join("\\n") + "\\n" : ""));',
    "  process.exit(0);",
    "}",
    'if (rest[0] === "forward" && rest[1] === "--remove" && rest[2]) {',
    "  const m = /^tcp:(\\d+)$/.exec(rest[2]);",
    "  if (m) {",
    "    const pidFile = join(FORWARDS_DIR, `tcp-${m[1]}.pid`);",
    "    const readyFile = join(FORWARDS_DIR, `tcp-${m[1]}.ready`);",
    "    if (existsSync(pidFile)) {",
    '      const pid = Number(readFileSync(pidFile, "utf8").trim());',
    "      if (Number.isInteger(pid) && pid > 0) {",
    '        try { process.kill(pid, "SIGTERM"); } catch {}',
    "      }",
    "    }",
    "    rmSync(pidFile, { force: true });",
    "    rmSync(readyFile, { force: true });",
    "  }",
    "  process.exit(0);",
    "}",
    'if (rest[0] === "forward" && rest[1] && rest[2]) {',
    "  const m = /^tcp:(\\d+)$/.exec(rest[1]);",
    "  if (!m) {",
    '    process.stderr.write("adb: error: invalid forward local spec\\n");',
    "    process.exit(1);",
    "  }",
    "  const localPort = Number(m[1]);",
    "  const remoteSocket = rest[2];",
    "  mkdirSync(FORWARDS_DIR, { recursive: true });",
    "  const pidFile = join(FORWARDS_DIR, `tcp-${localPort}.pid`);",
    "  const readyFile = join(FORWARDS_DIR, `tcp-${localPort}.ready`);",
    "  const targetPort = (state.forwardTargets ?? {})[remoteSocket];",
    '  if (typeof targetPort === "number" && targetPort > 0) {',
    "    rmSync(readyFile, { force: true });",
    "    const child = spawn(process.execPath, [PROXY_PATH, String(localPort), String(targetPort), readyFile], {",
    '      stdio: "ignore",',
    "      detached: true,",
    "    });",
    "    child.unref();",
    "    writeFileSync(pidFile, String(child.pid ?? 0));",
    "    const deadline = Date.now() + 3000;",
    "    while (Date.now() < deadline && !existsSync(readyFile)) {",
    "      sleepSync(10);",
    "    }",
    "    if (!existsSync(readyFile)) {",
    '      if (child.pid) { try { process.kill(child.pid, "SIGTERM"); } catch {} }',
    "      rmSync(pidFile, { force: true });",
    '      process.stderr.write("adb: error: failed to bind forward proxy\\n");',
    "      process.exit(1);",
    "    }",
    "  } else {",
    '    writeFileSync(pidFile, "0");',
    "  }",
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
  const deviceFsDir = join(root, "device-fs");
  const forwardsDir = join(root, "forwards");
  const statePath = join(root, "state.json");
  const logPath = join(root, "adb.jsonl");
  const textLogPath = join(root, "text-helper.jsonl");
  const envHitsPath = join(root, "env-hits.jsonl");
  const driverPath = join(root, "fake-adb-driver.mjs");
  const proxyPath = join(root, "forward-proxy.mjs");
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
    unixSockets: options.unixSockets ?? [],
    forwardTargets: options.forwardTargets ?? {},
    nonDebuggablePackages: options.nonDebuggablePackages ?? [],
    pinchMode: options.pinchMode ?? "ok",
    pinchFakePid: options.pinchFakePid ?? 9191,
    pinchDelayMs: options.pinchDelayMs ?? 0,
    pinchStartedSentinelPath: options.pinchStartedSentinelPath ?? null,
    textMode: options.textMode ?? "ok",
    textFocusLossAfter: options.textFocusLossAfter ?? null,
    hierarchyAfterText: options.hierarchyAfterText ?? null,
    showPassword: options.showPassword ?? "null",
    watchValues: options.watchValues ?? [],
  };

  mkdirSync(binDir, { recursive: true });
  mkdirSync(remoteDir, { recursive: true });
  mkdirSync(deviceFsDir, { recursive: true });
  mkdirSync(forwardsDir, { recursive: true });
  writeFileSync(statePath, JSON.stringify(state, null, 2));
  writeFileSync(logPath, "");
  writeFileSync(textLogPath, "");
  writeFileSync(envHitsPath, "");
  writeFileSync(proxyPath, buildForwardProxySource());
  writeFileSync(
    driverPath,
    buildDriverSource({
      statePath,
      logPath,
      remoteDir,
      deviceFsDir,
      forwardsDir,
      proxyPath,
      textLogPath,
      envHitsPath,
    }),
  );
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
    deviceFsDir,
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
        ...(patch.unixSockets !== undefined ? { unixSockets: patch.unixSockets } : {}),
        ...(patch.forwardTargets !== undefined ? { forwardTargets: patch.forwardTargets } : {}),
        ...(patch.nonDebuggablePackages !== undefined
          ? { nonDebuggablePackages: patch.nonDebuggablePackages }
          : {}),
        ...(patch.pinchMode !== undefined ? { pinchMode: patch.pinchMode } : {}),
        ...(patch.pinchFakePid !== undefined ? { pinchFakePid: patch.pinchFakePid } : {}),
        ...(patch.pinchDelayMs !== undefined ? { pinchDelayMs: patch.pinchDelayMs } : {}),
        ...(patch.pinchStartedSentinelPath !== undefined
          ? { pinchStartedSentinelPath: patch.pinchStartedSentinelPath }
          : {}),
        ...(patch.textMode !== undefined ? { textMode: patch.textMode } : {}),
        ...(patch.textFocusLossAfter !== undefined
          ? { textFocusLossAfter: patch.textFocusLossAfter }
          : {}),
        ...(patch.hierarchyAfterText !== undefined
          ? { hierarchyAfterText: patch.hierarchyAfterText }
          : {}),
        ...(patch.showPassword !== undefined ? { showPassword: patch.showPassword } : {}),
        ...(patch.watchValues !== undefined ? { watchValues: patch.watchValues } : {}),
      };
      // The text helper counts its runs in the state file; a patch restarts the count.
      writeFileSync(statePath, JSON.stringify(state, null, 2));
    },
    readTextRuns() {
      const raw = readFileSync(textLogPath, "utf8").trim();
      if (!raw) return [];
      return raw.split("\n").map((line) => {
        const run = JSON.parse(line) as { mode: string; b64: string };
        return { mode: run.mode, stdin: Buffer.from(run.b64, "base64").toString("utf8") };
      });
    },
    readEnvHits() {
      const raw = readFileSync(envHitsPath, "utf8").trim();
      return raw ? raw.split("\n") : [];
    },
    activeForwards() {
      if (!existsSync(forwardsDir)) return [];
      const ports: number[] = [];
      for (const name of readdirSync(forwardsDir)) {
        const m = /^tcp-(\d+)\.pid$/.exec(name);
        if (m?.[1]) ports.push(Number(m[1]));
      }
      return ports.sort((a, b) => a - b);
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
      if (existsSync(forwardsDir)) {
        for (const name of readdirSync(forwardsDir)) {
          if (!name.endsWith(".pid")) continue;
          const pid = Number(readFileSync(join(forwardsDir, name), "utf8").trim());
          if (Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(pid, "SIGTERM");
            } catch {
              /* already exited */
            }
          }
        }
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
}
