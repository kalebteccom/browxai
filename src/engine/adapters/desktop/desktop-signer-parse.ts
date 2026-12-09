// Pure parsing, requirement-building, UTF-8/UTF-16 Info.plist prefiltering,
// and deadline-budget helpers for macOS R4 code-signature verification
// (RFC 0025 Slice P7).

import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import {
  DESKTOP_SIGNER_APPLE,
  isValidDesktopSignerTeamId,
} from "../../../helper/operator-desktop-frames.js";
import type { DesktopSignerVerifyOperation } from "../../desktop-types.js";
import type { MacosCommandResult } from "./macos-helper-bundle.js";

export const PER_SPAWN_VERIFY_TIMEOUT_MS = 5_000;
/** Single-operation overall R4 verification budget: `min(20_000, max(8_000,
 *  3 * slowestMeasuredMs))` from macOS empirical timings (Xcode 18.6 s, VS Code
 *  0.58 s, Chrome 0.20 s, Safari 0.12 s, Notes 0.05 s). */
export const OVERALL_VERIFY_BUDGET_MS = 20_000;
export const MAX_INFO_PLIST_BYTES = 262_144;
export const MAX_CANDIDATE_BUNDLES = 16;
/** Cap on prefilter-surviving bundles that invoke `plutil` during standard
 *  application directory scanning (not raw `.app` count, since ordinary Macs
 *  have 180+ apps across `/Applications` and `/System/Applications`). */
export const MAX_FALLBACK_SCAN_BUNDLES = 128;
/** Safety upper bound on raw `.app` directory entries inspected across the 5
 *  standard roots so a pathological directory cannot stall verification. */
export const MAX_RAW_APP_ENTRIES_WALKED = 4_096;

const STRICT_BUNDLE_ID_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

export interface MacosSignerCommandOptions {
  timeoutMs?: number;
  cwd?: string;
}

export interface MacosSignerCommandResult extends MacosCommandResult {
  timedOut?: boolean;
}

export type MacosSignerCommandRunner = (
  file: string,
  args: readonly string[],
  opts?: MacosSignerCommandOptions,
) => Promise<MacosSignerCommandResult>;

export function createMacosSignerVerifyOperation(
  now: () => number = Date.now,
  budgetMs: number = OVERALL_VERIFY_BUDGET_MS,
): DesktopSignerVerifyOperation {
  return {
    deadlineMs: now() + budgetMs,
    bundleCache: new Map<string, { ok: true }>(),
  };
}

export function bundleVerifyCacheKey(
  realBundlePath: string,
  bundleMtimeMs: number,
  plistMtimeMs: number,
  expectedBundleIdLower: string,
  expectedTeamId: string,
  allowHighReach: boolean,
): string {
  return [
    realBundlePath,
    String(bundleMtimeMs),
    String(plistMtimeMs),
    expectedBundleIdLower,
    expectedTeamId,
    allowHighReach ? "1" : "0",
  ].join("\0");
}

export function isStrictMacosBundleId(raw: string): boolean {
  return raw.length > 0 && raw.length <= 1_024 && STRICT_BUNDLE_ID_RE.test(raw);
}

/** Read an `Info.plist` safely with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`,
 *  `fstat` verifying a regular file `<= 256 KiB`, and a bounded read loop so a
 *  planted FIFO or symlink to `/dev/zero` fails closed immediately. */
export async function readBoundedInfoPlist(path: string): Promise<Buffer> {
  const flags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0);
  const fh = await open(path, flags);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_INFO_PLIST_BYTES) {
      throw new Error("plist-not-bounded-regular-file");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(Math.min(16_384, MAX_INFO_PLIST_BYTES + 1));
    while (total <= MAX_INFO_PLIST_BYTES) {
      const want = Math.min(chunk.length, MAX_INFO_PLIST_BYTES + 1 - total);
      const { bytesRead } = await fh.read(chunk, 0, want, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_INFO_PLIST_BYTES) throw new Error("plist-exceeds-size-limit");
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export interface BundleFsDeps {
  readFileBytes: (path: string) => Promise<Buffer>;
  resolveRealPath: (path: string) => Promise<string>;
  statMtimeMs: (path: string) => Promise<number>;
}

export function defaultRunCommand(
  file: string,
  args: readonly string[],
  opts?: MacosSignerCommandOptions,
): Promise<MacosSignerCommandResult> {
  const timeout = Math.max(
    1,
    Math.min(OVERALL_VERIFY_BUDGET_MS, opts?.timeoutMs ?? PER_SPAWN_VERIFY_TIMEOUT_MS),
  );
  return new Promise((resolve) => {
    execFile(
      file,
      [...args],
      {
        encoding: "utf8",
        timeout,
        killSignal: "SIGKILL",
        maxBuffer: 1 << 20,
        cwd: opts?.cwd,
        env: { PATH: "/usr/bin:/bin" },
      },
      (err, stdout, stderr) => {
        const execErr = err as { code?: unknown; killed?: boolean; signal?: string } | null;
        const timedOut = Boolean(execErr?.killed || execErr?.signal === "SIGKILL");
        const status = err ? (typeof execErr?.code === "number" ? execErr.code : null) : 0;
        resolve({ status, stdout: stdout ?? "", stderr: stderr ?? "", timedOut });
      },
    );
  });
}

export async function resolveBundleCacheKey(
  bundle: string,
  expectedBundleId: string,
  expectedTeamId: string,
  allowHighReach: boolean,
  runner: BudgetedRunner,
  fsDeps: BundleFsDeps,
): Promise<{ timedOut: true } | { timedOut: false; key: string | null }> {
  const realRes = await runner.runFs(() => fsDeps.resolveRealPath(bundle));
  if (realRes.timedOut) return { timedOut: true };
  if (!realRes.ok) return { timedOut: false, key: null };
  const bundleMtime = await runner.runFs(() => fsDeps.statMtimeMs(realRes.value));
  if (bundleMtime.timedOut) return { timedOut: true };
  if (!bundleMtime.ok) return { timedOut: false, key: null };
  const plistMtime = await runner.runFs(() =>
    fsDeps.statMtimeMs(`${realRes.value}/Contents/Info.plist`),
  );
  if (plistMtime.timedOut) return { timedOut: true };
  if (!plistMtime.ok) return { timedOut: false, key: null };
  return {
    timedOut: false,
    key: bundleVerifyCacheKey(
      realRes.value,
      bundleMtime.value,
      plistMtime.value,
      expectedBundleId.toLowerCase(),
      expectedTeamId,
      allowHighReach,
    ),
  };
}

export async function defaultStatMtimeMs(path: string): Promise<number> {
  const st = await lstat(path);
  if (path.endsWith("/Contents/Info.plist") && !st.isFile()) {
    throw new Error("plist-not-regular-file");
  }
  return st.mtimeMs;
}

/** True when `value` contains any ASCII control character (< 0x20 or 0x7f),
 *  including `\n`, `\r`, `\0`, or tabs. */
export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Build the strict `codesign -R=` requirement string for `exactBundleId` and
 *  `expectedTeamId`. Mac App Store signatures are additionally pinned to
 *  `TeamIdentifier=<expectedTeamId>` via `codesign -d -v`. */
export function buildMacosSignerRequirement(
  exactBundleId: string,
  expectedTeamId: string,
): string | null {
  if (!isStrictMacosBundleId(exactBundleId) || !isValidDesktopSignerTeamId(expectedTeamId)) {
    return null;
  }
  if (expectedTeamId === DESKTOP_SIGNER_APPLE) {
    return `anchor apple and identifier "${exactBundleId}"`;
  }
  return (
    `anchor apple generic and identifier "${exactBundleId}" ` +
    `and (certificate leaf[field.1.2.840.113635.100.6.1.9] or ` +
    `(certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13] ` +
    `and certificate leaf[subject.OU] = "${expectedTeamId}"))`
  );
}

/** Extract the enclosing `.app` bundle path from an executable or bundle path.
 *  Rejects any path containing ASCII control characters (including `\n`/`\r`). */
export function enclosingAppBundlePath(path: string): string | null {
  if (hasControlChars(path)) return null;
  const trimmed = path.trim();
  if (!trimmed.startsWith("/")) return null;
  if (trimmed.endsWith(".app")) return trimmed;
  return /^(.*?\.app)\/Contents\//.exec(trimmed)?.[1] ?? null;
}

function lowerAsciiByte(b: number): number {
  return b >= 0x41 && b <= 0x5a ? b + 0x20 : b;
}

function containsUtf16AsciiInsensitive(
  buf: Buffer,
  targetLower: string,
  bigEndian: boolean,
): boolean {
  const n = targetLower.length;
  const need = n * 2;
  if (n === 0 || buf.length < need) return false;
  const targetCodes = new Uint8Array(n);
  for (let i = 0; i < n; i += 1) targetCodes[i] = targetLower.charCodeAt(i);
  const lastStart = buf.length - need;
  for (let offset = 0; offset <= lastStart; offset += 1) {
    let matched = true;
    for (let i = 0; i < n; i += 1) {
      const zeroByte = buf[offset + i * 2 + (bigEndian ? 0 : 1)]!;
      const charByte = buf[offset + i * 2 + (bigEndian ? 1 : 0)]!;
      if (zeroByte !== 0 || lowerAsciiByte(charByte) !== targetCodes[i]) {
        matched = false;
        break;
      }
    }
    if (matched) return true;
  }
  return false;
}

/** Fast case-insensitive Info.plist byte prefilter that matches ASCII/UTF-8,
 *  UTF-16BE (Apple binary plist `bplist00` 0x6N strings), and UTF-16LE so no
 *  valid `CFBundleIdentifier` encoding is ever missed before invoking `plutil`. */
export function bufferContainsBundleId(buf: Buffer, targetLower: string): boolean {
  if (buf.toString("latin1").toLowerCase().includes(targetLower)) return true;
  if (containsUtf16AsciiInsensitive(buf, targetLower, true)) return true;
  return containsUtf16AsciiInsensitive(buf, targetLower, false);
}

export interface ParsedCodesignDisplay {
  valid: boolean;
  executable: string | null;
  identifier: string | null;
  teamIdentifier: string | null;
  isAdHoc: boolean;
}

const INVALID_DISPLAY: ParsedCodesignDisplay = {
  valid: false,
  executable: null,
  identifier: null,
  teamIdentifier: null,
  isAdHoc: false,
};

/** Single-valued keys in `codesign -d -v` output that MUST NOT repeat. Any
 *  duplicate (e.g. injected via a newline-bearing executable path) or control
 *  character in any parsed value causes fail-closed `{ valid: false }`. */
const SINGLE_VALUED_EQUALS_KEYS = new Set([
  "Executable",
  "Identifier",
  "Format",
  "Platform identifier",
  "Signature size",
  "Signed Time",
  "Timestamp",
  "Info.plist entries",
  "TeamIdentifier",
  "Runtime Version",
]);

/** Strictly parse `codesign -d -v` stderr. Rejects repeated single-valued keys
 *  (including a spoofed `TeamIdentifier=` before `TeamIdentifier=not set` or
 *  repeated `Executable=`) and rejects any ASCII control character (`\r`, `\0`,
 *  tabs, etc.) in any key or value. */
export function parseCodesignDisplay(stderr: string): ParsedCodesignDisplay {
  let executable: string | null = null;
  let identifier: string | null = null;
  let teamIdentifier: string | null = null;
  let isAdHoc = false;
  const seenKeys = new Set<string>();
  let seenCodeDirectory = false;

  // Split strictly on LF so CR (`\r`) inside a line is caught by hasControlChars.
  for (const rawLine of stderr.split("\n")) {
    if (rawLine === "") continue;
    if (hasControlChars(rawLine)) return INVALID_DISPLAY;
    if (rawLine.startsWith("CodeDirectory ")) {
      if (seenCodeDirectory) return INVALID_DISPLAY;
      seenCodeDirectory = true;
      if (/\badhoc\b/i.test(rawLine)) isAdHoc = true;
      continue;
    }
    const eqIdx = rawLine.indexOf("=");
    // Every legitimate `codesign -d -v` line (verified across 149 signed macOS
    // apps + live PIDs) contains `=`. Reject any non-empty line lacking `=` so
    // an embedded newline in a path (e.g. `Executable=/Applications/Legit.app\n/Contents/MacOS/evil`)
    // always fails closed.
    if (eqIdx <= 0) return INVALID_DISPLAY;
    const key = rawLine.slice(0, eqIdx);
    const value = rawLine.slice(eqIdx + 1);
    if (SINGLE_VALUED_EQUALS_KEYS.has(key)) {
      if (seenKeys.has(key)) return INVALID_DISPLAY;
      seenKeys.add(key);
    }
    if (key === "Executable") {
      if (!value) return INVALID_DISPLAY;
      executable = value;
    } else if (key === "Identifier") {
      if (!value) return INVALID_DISPLAY;
      identifier = value;
    } else if (key === "TeamIdentifier") {
      if (!value) return INVALID_DISPLAY;
      if (value !== "not set") teamIdentifier = value;
    }
  }
  return { valid: true, executable, identifier, teamIdentifier, isAdHoc };
}

/** Shared deadline tracker across all spawns AND async filesystem calls in one
 *  open/launch R4 verification operation (single 20,000 ms overall budget). */
export class BudgetedRunner {
  readonly deadline: number;
  private timedOutFlag = false;

  constructor(
    private readonly run: MacosSignerCommandRunner,
    private readonly now: () => number,
    deadlineMs: number,
  ) {
    this.deadline = deadlineMs;
  }

  get expired(): boolean {
    return this.timedOutFlag || this.now() >= this.deadline;
  }

  async exec(
    file: string,
    args: readonly string[],
    opts: { cwd?: string; maxTimeoutMs?: number } = {},
  ): Promise<MacosSignerCommandResult | null> {
    const remaining = this.deadline - this.now();
    if (remaining <= 0) {
      this.timedOutFlag = true;
      return null;
    }
    const perCallCap = opts.maxTimeoutMs ?? PER_SPAWN_VERIFY_TIMEOUT_MS;
    const timeoutMs = Math.min(perCallCap, remaining);
    const res = await this.run(file, args, {
      timeoutMs,
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
    });
    if (res.timedOut || this.now() >= this.deadline) {
      this.timedOutFlag = true;
      return null;
    }
    return res;
  }

  /** Race an async filesystem operation against the shared remaining deadline,
   *  always clearing its timer on settle so no handles ever leak. */
  async runFs<T>(
    op: () => Promise<T>,
  ): Promise<
    { timedOut: true } | { timedOut: false; ok: true; value: T } | { timedOut: false; ok: false }
  > {
    const remaining = this.deadline - this.now();
    if (remaining <= 0) {
      this.timedOutFlag = true;
      return { timedOut: true };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        op().then(
          (value) => ({ timedOut: false as const, ok: true as const, value }),
          () => ({ timedOut: false as const, ok: false as const }),
        ),
        new Promise<{ timedOut: true }>((resolve) => {
          timer = setTimeout(() => resolve({ timedOut: true }), remaining);
          timer.unref?.();
        }),
      ]);
      if (outcome.timedOut || this.now() >= this.deadline) {
        this.timedOutFlag = true;
        return { timedOut: true };
      }
      return outcome;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}
