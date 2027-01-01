// Blind secret typing over the stdin-fed text helper (RFC 0019 D5, D6, D7).
//
// The helper is the `TextMain` entry point of the same pinned DEX the pinch
// helper ships in, staged once per session under the confined
// `/data/local/tmp/browx-pinch-<16hex>/pinch.dex` and verified by SHA-256 on
// the device before every launch. Each chunk of at most 16 characters is one
// `adb shell sh -c '<verify> ... exec app_process ... TextMain <mode>'` child
// whose argv carries only fixed words, paths and the digest. The chunk itself
// is written to the child's stdin, then stdin closes. Nothing here logs,
// returns, or puts into an error the value, its length, or the chunk count.

import type { NativeSecretTypeReport, NativeSecretTypeRequest } from "../../native-types.js";
import { firstAdbErrorLine } from "./adb-commands.js";
import {
  parsePinchOutput,
  verifyAndExecTextArgs,
  type TextHelperMode,
} from "./adb-pinch-commands.js";
import type { AndroidDeviceIO } from "./device.js";
import { NativeDeviceError } from "./device-error.js";
import { resolvePinchHelper, type VerifiedPinchDex } from "./pinch-helper-pins.js";
import { spawnAndroidPinchProcess } from "./pinch-process.js";
import { defaultSleep, leaseStagedHelper, type StagedHelperLease } from "./helper-session.js";

/** Characters per helper launch (RFC 0019 D7). */
export const SECRET_CHUNK_CHARS = 16;
/** Hard cap on one blind secret, in UTF-8 bytes (RFC 0019 D7). */
export const SECRET_MAX_BYTES = 256;
/** Wait after the last chunk so the password field's last-character echo has
 *  masked itself before any screenshot or keyframe (RFC 0019 D6). */
export const SECRET_SETTLE_MS = 2_000;
/** Env-only switch: refuse on a phone whose password echo is not off. */
export const REQUIRE_MASKED_INPUT_ENV = "BROWX_NATIVE_SECRET_REQUIRE_MASKED_INPUT";

/** Host deadline per chunk; the helper's own deadline is 5 s. */
const CHUNK_TIMEOUT_MS = 8_000;
const PRINTABLE_ASCII_RE = /^[\x20-\x7e]+$/;

export interface SecretTypeHooks {
  /** Physical-device rail run before every chunk, after the caller's own
   *  focus check: the G5 foreground fence and the input rate limit. */
  beforeChunk?(): Promise<void>;
  readonly sleep?: (ms: number) => Promise<void>;
  /** A transport drop mid-chunk reports `android-device-input-unconfirmed`. */
  readonly unconfirmedOnTransportFailure?: boolean;
}

/** `adb [-s serial] shell settings get system show_password`. */
export function showPasswordArgs(serial: string): readonly string[] {
  return ["-s", serial, "shell", "settings", "get", "system", "show_password"];
}

/** Resolve the helper DEX from the env override, or refuse. A release pin is
 *  not downloaded yet, so a pin without an override refuses too. */
export function resolveSecretHelper(
  env: Readonly<Record<string, string | undefined>> = process.env,
): VerifiedPinchDex {
  let why = "no helper DEX is configured";
  try {
    const resolved = resolvePinchHelper(env);
    if (resolved.kind === "override") return resolved.dex;
    why = "the pinned release DEX is not downloaded automatically yet";
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.startsWith("native-pinch-needs-multitouch-driver")) why = msg;
  }
  throw new NativeDeviceError(
    "native-secret-helper-unavailable",
    `${why}. Typing a secret on android-app needs the verified helper DEX: set ` +
      "BROWX_ANDROID_PINCH_DEX_PATH to a locally built, read-only DEX.",
  );
}

/** Refuse a value the helper cannot type, before any adb call. The messages
 *  name the rule and never the value or its length. */
export function assertTypeableSecret(value: string): void {
  if (Buffer.byteLength(value, "utf8") > SECRET_MAX_BYTES) {
    throw new NativeDeviceError(
      "native-secret-too-long",
      `the secret is longer than ${SECRET_MAX_BYTES} UTF-8 bytes, the cap for one blind fill.`,
    );
  }
  if (!PRINTABLE_ASCII_RE.test(value)) {
    throw new NativeDeviceError(
      "native-secret-unsupported-chars",
      "the secret holds a character outside printable ASCII, which the virtual keyboard map " +
        "cannot type safely. Nothing was typed.",
    );
  }
}

/** Split into chunks of at most `SECRET_CHUNK_CHARS` characters. */
export function splitSecret(value: string): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < value.length; i += SECRET_CHUNK_CHARS) {
    chunks.push(value.slice(i, i + SECRET_CHUNK_CHARS));
  }
  return chunks;
}

/** Decide the phone's password echo (RFC 0019 D6). Only `"0"` is masked;
 *  `"1"`, `"null"`, empty and unreadable all count as echo on. Returns the
 *  warnings, or throws when the env switch requires masked input. */
export function showPasswordVerdict(
  raw: string | null,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  if (raw?.trim() === "0") return [];
  if (env[REQUIRE_MASKED_INPUT_ENV]?.trim() === "1") {
    throw new NativeDeviceError(
      "native-secret-show-password-enabled",
      `the phone shows each typed password character briefly (\`show_password\` is not 0), and ` +
        `${REQUIRE_MASKED_INPUT_ENV}=1 requires masked input. Turn off "Show passwords" in the ` +
        "phone's privacy settings.",
    );
  }
  return [
    "the phone shows each typed password character briefly (`show_password` is not 0); browxai " +
      `waited ${SECRET_SETTLE_MS} ms after typing before returning.`,
  ];
}

/** Read `show_password`, or null when the read fails. */
export async function readShowPassword(
  io: AndroidDeviceIO,
  serial: string,
): Promise<string | null> {
  try {
    return (await io.text(showPasswordArgs(serial))).trim();
  } catch {
    return null;
  }
}

/** Map a helper `ERR:<token>` to a named refusal. The helper's own detail is a
 *  fixed string per token and never holds typed text. */
function helperError(token: string, detail: string): NativeDeviceError {
  if (token === "unsupported-chars") {
    return new NativeDeviceError(
      "native-secret-unsupported-chars",
      "the virtual keyboard map has no key for a character in the secret. Nothing more was typed.",
    );
  }
  if (token === "digest-mismatch" || token === "digest-unverifiable") {
    return new NativeDeviceError(
      "native-secret-helper-unavailable",
      `the staged helper DEX could not be verified on the device (${token}), so it did not run.`,
    );
  }
  return new NativeDeviceError(
    "native-secret-helper-failed",
    `the text helper stopped with ${token}${detail ? ` (${detail})` : ""}. browxai does not retry.`,
  );
}

interface ChunkCtx {
  readonly serial: string;
  readonly io: AndroidDeviceIO;
  readonly lease: StagedHelperLease;
  readonly dex: VerifiedPinchDex;
  readonly hooks: SecretTypeHooks;
}

async function runChunk(ctx: ChunkCtx, chunk: string, mode: TextHelperMode): Promise<void> {
  const { serial, io, lease, dex, hooks } = ctx;
  const argv = verifyAndExecTextArgs({
    remoteDir: lease.remoteDir,
    remoteDex: lease.remoteDex,
    expectedSha256: dex.sha256,
    expectedBytes: dex.bytes,
    mode,
    serial,
  });
  const stdin = Buffer.from(chunk, "utf8");
  const proc = io.spawnPinch
    ? io.spawnPinch(argv, { stdin })
    : spawnAndroidPinchProcess("adb", argv, { stdin });
  lease.track(proc);
  const timeout: { abort?: Promise<void> } = {};
  const timer = setTimeout(() => {
    timeout.abort = lease.abort("native-secret-helper-failed", "timeout");
  }, CHUNK_TIMEOUT_MS);
  timer.unref();
  let exit;
  try {
    exit = await proc.exited;
  } finally {
    clearTimeout(timer);
    stdin.fill(0);
    await timeout.abort?.catch(() => undefined);
    lease.untrack();
  }
  if (lease.isClosed()) {
    throw new NativeDeviceError("android-pinch-session-closed", "session closed while typing.");
  }
  if (timeout.abort) {
    throw new NativeDeviceError(
      "native-secret-helper-failed",
      `the text helper exceeded ${CHUNK_TIMEOUT_MS} ms and was stopped. browxai does not retry.`,
    );
  }
  const parsed = parsePinchOutput(exit.stdout, exit.stderr);
  if (parsed.ok) return;
  if (parsed.token === "digest-mismatch") await lease.discard();
  const dropped = exit.code !== 0 && !exit.stdout.includes("ERR:");
  if (hooks.unconfirmedOnTransportFailure && dropped) {
    throw new NativeDeviceError(
      "android-device-input-unconfirmed",
      "the adb transport failed while typing a secret on the physical device; part of it may " +
        "have landed. browxai does not retry input. Read the screen before acting again. " +
        firstAdbErrorLine(new Error(exit.stderr || parsed.detail), serial),
    );
  }
  throw helperError(parsed.token, parsed.detail);
}

/**
 * Type one blind secret into the focused password field (RFC 0019 D5 to D7).
 * Validates the value, takes the session's helper lock, stages the DEX, and
 * runs one helper child per chunk with `req.beforeChunk` and `hooks.beforeChunk`
 * before each, and `req.beforeChunk` once after the last. A failed or aborted
 * chunk is never retried. After any chunk was
 * sent, waits `SECRET_SETTLE_MS` before returning or throwing.
 */
export async function runSecretTyping(
  device: { readonly serial: string },
  io: AndroidDeviceIO,
  req: NativeSecretTypeRequest,
  hooks: SecretTypeHooks = {},
): Promise<NativeSecretTypeReport> {
  const dex = resolveSecretHelper(req.env ?? process.env);
  assertTypeableSecret(req.value);
  const sleep = hooks.sleep ?? defaultSleep;
  const lease = await leaseStagedHelper(device, io, dex, "native-secret-helper-busy");
  const ctx: ChunkCtx = { serial: device.serial, io, lease, dex, hooks };
  let sent = false;
  try {
    for (const [i, chunk] of splitSecret(req.value).entries()) {
      if (lease.isClosed()) {
        throw new NativeDeviceError("android-pinch-session-closed", "session closed while typing.");
      }
      await req.beforeChunk();
      if (hooks.beforeChunk) await hooks.beforeChunk();
      if (lease.isClosed()) {
        throw new NativeDeviceError("android-pinch-session-closed", "session closed while typing.");
      }
      sent = true;
      await runChunk(ctx, chunk, i === 0 && req.clear ? "clear-type" : "type");
    }
    // Once more after the last chunk, so focus lost while it ran is reported.
    if (sent) await req.beforeChunk();
  } finally {
    lease.release();
    if (sent) await sleep(SECRET_SETTLE_MS);
  }
  return { warnings: [] };
}
