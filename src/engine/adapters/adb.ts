// adb plumbing for the Android engine — discover the Chrome
// DevTools socket on a USB-connected device and forward it to a loopback port so
// `chromium.connectOverCDP` can attach to the user's REAL Chrome-on-Android.
//
// This module is split into PURE logic (command construction, `adb devices`
// parsing, the /json/version → webSocketDebuggerUrl extraction, free-port pick)
// and a thin IO seam (the `AdbRunner` that actually shells out to `adb`, the
// `Fetcher` that GETs the DevTools HTTP endpoint). The pure half is unit-tested
// WITHOUT a device; the IO half is exercised by the device-gated keystone.
//
// The Chrome-136 default-profile-attach block does NOT apply here. That block
// targets the DESKTOP `--remote-debugging-port` switch when combined with the
// default `--user-data-dir`. Android does not use that switch at all: the
// DevTools endpoint is exposed by the OS as an abstract-namespace unix socket
// (`localabstract:chrome_devtools_remote`), reachable only after the user
// enables USB debugging + on-device USB web-debugging. So the full-fidelity
// BYOB-to-the-real-profile win survives on Android — this is the one
// place real-profile attach still works post-Chrome-136. See
// developer.chrome.com/blog/remote-debugging-port (desktop-only) and
// developer.chrome.com/docs/devtools/remote-debugging (the Android adb path).

import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { readBoundedText } from "../../util/bounded-http.js";
import { hostToolCommand } from "../../util/host-tool.js";

/** The abstract-namespace socket Chrome-on-Android publishes its DevTools
 *  endpoint on. WebView publishes per-process `webview_devtools_remote_<pid>`
 *  sockets; this adapter targets the browser socket by default and discovers
 *  WebView sockets when BROWX_ANDROID_WEBVIEW_APP is set. */
export const CHROME_ANDROID_SOCKET = "localabstract:chrome_devtools_remote";

/** Prefix for Android WebView per-process abstract DevTools sockets. */
export const WEBVIEW_SOCKET_PREFIX = "localabstract:webview_devtools_remote_";

/** Build the adb forward remote socket name for an Android WebView process. */
export function webviewSocketForPid(pid: number): string {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`android-webview-invalid-pid: expected a positive integer PID, got ${pid}.`);
  }
  return `${WEBVIEW_SOCKET_PREFIX}${pid}`;
}

/** A connected adb device row. `state` is `device` for a ready, authorized
 *  device; `unauthorized` / `offline` are surfaced so the caller can tell the
 *  user to accept the on-device RSA prompt rather than fail opaquely. */
export interface AdbDevice {
  serial: string;
  state: string;
}

/** Runs an adb command and resolves its stdout. Injected so the pure command-
 *  construction + parsing logic is unit-testable without a device or a binary. */
export type AdbRunner = (args: readonly string[], signal?: AbortSignal) => Promise<string>;

/** GETs a URL and resolves the parsed JSON body. Injected for the same reason —
 *  the /json/version → wsUrl extraction is testable with a mock. */
export type Fetcher = (url: string) => Promise<unknown>;

/** adb is not installed / not on PATH. Structured (names the requirement), not a
 *  raw ENOENT crash. */
export class AdbNotInstalledError extends Error {
  constructor(detail?: string) {
    super(
      "adb-missing: the Android Debug Bridge (`adb`) was not found on PATH. The android " +
        "engine attaches to real Chrome-on-Android over adb + CDP. Install the " +
        "Android platform-tools (https://developer.android.com/tools/releases/platform-tools) " +
        "and ensure `adb` is on PATH" +
        (detail ? ` (${detail})` : "") +
        ".",
    );
    this.name = "AdbNotInstalledError";
  }
}

/** No usable Android device is connected (none listed, or all unauthorized /
 *  offline). Structured — names exactly what the user must do. */
export class NoAndroidDeviceError extends Error {
  readonly devices: readonly AdbDevice[];
  constructor(devices: readonly AdbDevice[]) {
    const seen = devices.length
      ? `adb sees ${devices.length} device entr${devices.length === 1 ? "y" : "ies"}: ` +
        devices.map((d) => `${d.serial} (${d.state})`).join(", ") +
        ". An `unauthorized` device needs you to accept the USB-debugging RSA prompt on the " +
        "phone; an `offline` device needs a re-plug."
      : "adb sees no connected devices.";
    super(
      "no-device: no ready Android device is connected. " +
        seen +
        " Connect a phone over USB, enable Developer Options → USB debugging, open Chrome, and " +
        "(for web debugging) enable Chrome → Settings → Developer tools / the on-device USB " +
        "web-debugging toggle.",
    );
    this.name = "NoAndroidDeviceError";
    this.devices = devices;
  }
}

/** The Chrome DevTools socket couldn't be reached on the forwarded port — Chrome
 *  isn't open on the device, or web-debugging isn't enabled. Structured. */
export class ChromeSocketUnreachableError extends Error {
  constructor(detail: string) {
    super(
      "chrome-socket-unreachable: forwarded the adb socket but the Chrome DevTools endpoint did " +
        `not answer (${detail}). Open Chrome on the device and enable USB web-debugging ` +
        "(chrome://inspect from the desktop should list the device's tabs).",
    );
    this.name = "ChromeSocketUnreachableError";
  }
}

// ─── PURE: adb argv construction ──────────────────────────────────────────────
// `adb -s <serial>` scopes a command to one device; omitted when no serial (adb
// targets the single connected device, or errors if ambiguous — which we pre-empt
// by always resolving a serial first). These build argv arrays for `execFile`
// (no shell, no injection surface) — they are the unit-tested core.

/** `adb [-s serial] devices` argv. */
export function devicesArgs(): readonly string[] {
  return ["devices"];
}

/** `adb [-s serial] forward tcp:<localPort> localabstract:chrome_devtools_remote` argv. */
export function forwardArgs(
  localPort: number,
  serial?: string,
  socket: string = CHROME_ANDROID_SOCKET,
): readonly string[] {
  return [...serialFlag(serial), "forward", `tcp:${localPort}`, socket];
}

/** `adb [-s serial] forward --remove tcp:<localPort>` argv — the cleanup. */
export function forwardRemoveArgs(localPort: number, serial?: string): readonly string[] {
  return [...serialFlag(serial), "forward", "--remove", `tcp:${localPort}`];
}

/** `adb [-s serial] shell cat /proc/net/unix` argv for WebView abstract-socket
 *  discovery (`@webview_devtools_remote_<pid>`). */
export function unixSocketsArgs(serial?: string): readonly string[] {
  return [...serialFlag(serial), "shell", "cat", "/proc/net/unix"];
}

function serialFlag(serial?: string): readonly string[] {
  return serial ? ["-s", serial] : [];
}

// ─── PURE: parsers + extractors ───────────────────────────────────────────────

/** Parse the multi-line `adb devices` output into rows. The first line is the
 *  "List of devices attached" header; each subsequent non-empty line is
 *  `<serial>\t<state>`. Blank lines + the header are skipped. */
export function parseDevices(stdout: string): AdbDevice[] {
  const rows: AdbDevice[] = [];
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("*")) continue;
    if (trimmed.toLowerCase().startsWith("list of devices")) continue;
    // serial and state are whitespace/tab separated; serial has no spaces.
    const parts = trimmed.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || !state) continue;
    rows.push({ serial, state });
  }
  return rows;
}

/** Choose the device to attach to. Prefers the requested `serial` if given and
 *  ready; else the single ready (`state === "device"`) device. Throws
 *  `NoAndroidDeviceError` (naming the unauthorized/offline rows) when no ready
 *  device exists, or a structured ambiguity error when several are ready and no
 *  serial was specified. */
export function selectDevice(devices: readonly AdbDevice[], serial?: string): AdbDevice {
  const ready = devices.filter((d) => d.state === "device");
  if (serial) {
    const match = ready.find((d) => d.serial === serial);
    if (match) return match;
    throw new NoAndroidDeviceError(devices);
  }
  if (ready.length === 1) return ready[0]!;
  if (ready.length === 0) throw new NoAndroidDeviceError(devices);
  throw new Error(
    `ambiguous-device: ${ready.length} ready Android devices are connected ` +
      `(${ready.map((d) => d.serial).join(", ")}). Pass a serial via BROWX_ANDROID_SERIAL ` +
      "to pick one.",
  );
}

/** Parse all positive integer PIDs from `pidof <package>` output in order. */
export function parseAllPids(stdout: string): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const token of stdout.trim().split(/\s+/)) {
    if (!/^[1-9]\d*$/.test(token)) continue;
    const pid = Number(token);
    if (!seen.has(pid)) {
      seen.add(pid);
      out.push(pid);
    }
  }
  return out;
}

/** Parse unique positive integer PIDs exposing `@webview_devtools_remote_<pid>`
 *  in `/proc/net/unix`. */
export function parseWebViewSocketPids(procNetUnix: string): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const line of procNetUnix.split(/\r?\n/)) {
    const m = /(?:^|\s)@webview_devtools_remote_([1-9]\d*)\s*$/.exec(line);
    if (!m?.[1]) continue;
    const pid = Number(m[1]);
    if (!seen.has(pid)) {
      seen.add(pid);
      out.push(pid);
    }
  }
  return out;
}

/** Pick the first PID belonging to the target app that currently exposes a
 *  `@webview_devtools_remote_<pid>` socket in `/proc/net/unix`. Never matches
 *  another app's WebView PID. */
export function pickWebViewSocket(appPids: readonly number[], procNetUnix: string): string | null {
  if (appPids.length === 0) return null;
  const openSockets = new Set(parseWebViewSocketPids(procNetUnix));
  for (const pid of appPids) {
    if (openSockets.has(pid)) return webviewSocketForPid(pid);
  }
  return null;
}

/** The DevTools HTTP base URL for a forwarded local port (loopback by
 *  construction — adb forwards to 127.0.0.1, reusing byob.ts's loopback policy). */
export function devToolsBaseUrl(localPort: number): string {
  return `http://127.0.0.1:${localPort}`;
}

/** The /json/version probe URL for a forwarded local port. */
export function versionUrl(localPort: number): string {
  return `${devToolsBaseUrl(localPort)}/json/version`;
}

const WS_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** Extract and validate `webSocketDebuggerUrl` from a parsed `/json/version` body.
 *
 *  Enforces `ws:` scheme, no userinfo, and a loopback host (`127.0.0.1`,
 *  `localhost`, `[::1]`) so a hostile WebView or proxy cannot redirect CDP to
 *  a remote host or another local port. When `localPort` is provided, requires
 *  either an empty port (common for Android WebViews returning
 *  `ws://localhost/devtools/browser/...`) or `localPort`, and normalizes to
 *  `ws://127.0.0.1:<localPort><pathname><search>`. */
export function extractWsUrl(versionBody: unknown, localPort?: number): string {
  const ws = (versionBody as { webSocketDebuggerUrl?: unknown } | null)?.webSocketDebuggerUrl;
  if (typeof ws !== "string" || !ws.trim()) {
    throw new ChromeSocketUnreachableError(
      "/json/version returned no webSocketDebuggerUrl (Chrome may be closed or web-debugging off)",
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(ws.trim());
  } catch {
    throw new ChromeSocketUnreachableError(
      "/json/version returned an invalid webSocketDebuggerUrl",
    );
  }
  if (parsed.protocol !== "ws:") {
    throw new ChromeSocketUnreachableError(
      `refusing non-ws webSocketDebuggerUrl scheme "${parsed.protocol}" (expected "ws:")`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ChromeSocketUnreachableError(
      "refusing webSocketDebuggerUrl containing userinfo credentials",
    );
  }
  if (!WS_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new ChromeSocketUnreachableError(
      "refusing non-loopback webSocketDebuggerUrl host (only 127.0.0.1, localhost, and [::1] are allowed)",
    );
  }
  if (localPort !== undefined) {
    if (parsed.port !== "" && Number(parsed.port) !== localPort) {
      throw new ChromeSocketUnreachableError(
        `refusing webSocketDebuggerUrl pointing at port ${parsed.port} (expected forwarded port ${localPort})`,
      );
    }
    return `ws://127.0.0.1:${localPort}${parsed.pathname}${parsed.search}`;
  }
  return parsed.href;
}

// ─── IO seam: the default runners ─────────────────────────────────────────────

/** The default adb runner — `execFile("adb", args)`. Maps ENOENT to the
 *  structured `AdbNotInstalledError`, and a non-zero exit (with adb present) to a
 *  message carrying adb's own stderr. No shell → no injection. */
export const defaultAdbRunner: AdbRunner = (args, signal) =>
  new Promise<string>((resolve, reject) => {
    execFile(
      hostToolCommand("adb"),
      [...args],
      { timeout: 10_000, ...(signal ? { signal } : {}) },
      (err, stdout, stderr) => {
        if (err) {
          const code = err.code;
          if (code === "ENOENT") {
            reject(new AdbNotInstalledError());
            return;
          }
          if (
            !signal?.aborted &&
            code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
            (err.killed || code === "ETIMEDOUT")
          ) {
            reject(new Error(`adb ${args.join(" ")} timed out after 10000ms`));
            return;
          }
          const detail = stderr.trim() || err.message;
          reject(new Error(`adb ${args.join(" ")} failed: ${detail}`));
          return;
        }
        resolve(stdout);
      },
    );
  });

/** Maximum response size accepted from a forwarded Android DevTools HTTP JSON endpoint. */
export const ADB_DEVTOOLS_MAX_BYTES = 1024 * 1024;

/** The default fetcher — a JSON GET with a short timeout, no redirects, and a
 *  bounded streaming byte cap. A non-OK status, network error, timeout, or
 *  non-JSON body surfaces as `ChromeSocketUnreachableError`. */
export const defaultFetcher: Fetcher = async (url) => {
  try {
    const res = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new ChromeSocketUnreachableError(`HTTP ${res.status} from ${url}`);
    }
    return JSON.parse(await readBoundedText(res, ADB_DEVTOOLS_MAX_BYTES)) as unknown;
  } catch (err) {
    if (err instanceof ChromeSocketUnreachableError) throw err;
    const base = err instanceof Error ? err.message : String(err);
    const cause = err instanceof Error ? err.cause : undefined;
    const causeText =
      cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
    const detail = causeText && !base.includes(causeText) ? `${base} (${causeText})` : base;
    throw new ChromeSocketUnreachableError(detail);
  }
};

/** Pick a free local TCP port (loopback) for the adb forward. Lets the OS choose
 *  by binding to port 0, then releases it — there's an inherent TOCTOU window,
 *  but adb's `forward tcp:<port>` re-binds immediately after, and a clash surfaces
 *  as a loud adb error rather than a silent wrong-port attach. */
export function pickFreePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("could not determine a free local port for adb forward")));
      }
    });
  });
}
