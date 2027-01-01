// Credentials port contract — the shared leaf for the credentials capability.
//
// Why this is its own file: both the barrel (`credentials.ts`, which owns the
// SecretRegistry integration) and the provider adapters (`credentials-providers.ts`)
// need these primitives. Keeping them in a dependency-free leaf — importing only
// `node:child_process` — means neither side has to reach back through the barrel,
// so there is no import cycle.
//
// All shell invocations: fixed argv, no shell interpolation, account name
// is passed as a discrete argv element after a `--` end-of-options marker, and
// must match `ACCOUNT_RE` (so it cannot start with `-`). stdout is
// captured to a string, stderr is captured to a string for failure
// diagnostics, no exec-via-shell paths.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { redactKnownSecrets } from "./secret-patterns.js";
import { sanitizeUrlsInText } from "./url-sanitizer.js";
import {
  buildSafeCmdShimSpawn,
  findOnWin32Path,
  isWin32DriveAbsoluteDir,
  unwrapNpmCmdShim,
  type Win32SpawnSpec,
} from "./win32-fs.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type ProviderName = "oathtool" | "1password" | "bitwarden" | "lastpass" | "none";

export const ALL_PROVIDERS: readonly ProviderName[] = [
  "oathtool",
  "1password",
  "bitwarden",
  "lastpass",
  "none",
];

/**
 * Result of a TOTP lookup. `ok:false` carries a structured `error` + `hint`
 * (typically the install / signin instruction) the tool layer surfaces back
 * to the agent. The real code never appears in `error`.
 */
export interface TotpResult {
  ok: boolean;
  /** The 6 (or 8) digit one-time code, present iff `ok:true`. */
  code?: string;
  error?: string;
  hint?: string;
  /** Echo back the provider so the agent can confirm what backend answered. */
  provider: ProviderName;
}

/**
 * Result of a credential lookup. On success the `username` is plaintext —
 * usernames aren't secret. The `password` is NEVER returned in cleartext;
 * it's auto-registered into the per-session SecretRegistry under
 * `aliasName`, and the caller substitutes it via `fill({value:"<NAME>"})`.
 */
export interface CredentialResult {
  ok: boolean;
  username?: string;
  /** The SecretRegistry alias the password is registered under, e.g.
   *  `PASSWORD_ACME`. The agent passes `<aliasName>` to `fill`/`press`; the
   *  runtime materialises the real value at dispatch. NEVER the cleartext
   *  password. */
  aliasName?: string;
  /** The origins the registered password may be typed into, e.g.
   *  `["https://app.example.com"]`. Present on success. */
  origins?: string[];
  error?: string;
  hint?: string;
  provider: ProviderName;
}

/**
 * The pluggable provider contract. Implementations are stateless w.r.t.
 * browxai sessions — provider config lives in env / config file resolved
 * at server start. `account` is the agent-facing identifier (e.g. an
 * `op` item name, a Bitwarden item id, or an oathtool seed key); semantics
 * are provider-specific.
 */
export interface CredentialProvider {
  readonly name: ProviderName;
  getTotp(account: string): Promise<TotpResult>;
  getCredential(account: string): Promise<CredentialResult>;
}

/** Internal shape carrying the raw password out of a provider. The server
 *  layer reads `_password`, registers it into SecretRegistry, and returns
 *  the aliasName-bearing public shape. The `_password` field is stripped
 *  before any response is serialised. */
export type ProviderCredentialInternal = CredentialResult & { _password?: string };

// ---------------------------------------------------------------------------
// Shell helper — fixed argv, no shell interpolation
// ---------------------------------------------------------------------------

export interface RunResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
  /** Set when the binary itself couldn't be spawned (ENOENT etc). */
  spawnError?: string;
}

export interface RunArgvOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
  readonly stdin?: string;
  readonly platform?: NodeJS.Platform;
  readonly spawn?: typeof spawn;
  readonly exists?: (path: string) => boolean;
  readonly execPath?: string;
  readonly readFile?: (path: string) => string;
}

/** The error for a credential CLI that has no absolute path on Windows. It
 *  carries `ENOENT` so providers show their install hint, and names the
 *  configured command only, never an argument. */
function win32CommandNotFound(command: string): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(
    `spawn ${command} ENOENT: not found as an absolute path or on PATH`,
  );
  err.code = "ENOENT";
  return err;
}

/** Resolve a credential CLI argv for `platform`. On Windows the result always
 *  names an absolute executable: a bare name handed to spawn lets Windows
 *  search the current directory before `PATH`. A drive-absolute command is
 *  used as given. A bare name (with or without `.exe`, `.cmd` or `.bat`) is
 *  looked up on drive-absolute `PATH` entries only. Anything else, a relative
 *  path or a name with no match, throws an `ENOENT` error. Node 22+ refuses
 *  to spawn `.cmd`/`.bat` shims, so an npm shim (e.g. `bw.cmd`) is unwrapped
 *  to `node.exe <script.js>` with no `cmd.exe`, and any other shim runs
 *  through `%SystemRoot%\System32\cmd.exe /d /s /c` after its arguments are
 *  checked. */
export function resolveWin32Argv(
  argv: readonly string[],
  opts: {
    platform?: NodeJS.Platform;
    env?: Readonly<Record<string, string | undefined>>;
    exists?: (path: string) => boolean;
    execPath?: string;
    readFile?: (path: string) => string;
  } = {},
): Win32SpawnSpec {
  const command = argv[0]!;
  const args = argv.slice(1);
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32") return { command, args };
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? existsSync;
  const execPath = opts.execPath ?? process.execPath;
  const resolveShim = (shimPath: string): Win32SpawnSpec =>
    unwrapNpmCmdShim(shimPath, args, {
      execPath,
      exists,
      ...(opts.readFile ? { readFile: opts.readFile } : {}),
    }) ?? buildSafeCmdShimSpawn(shimPath, args, env);
  const isShim = (p: string): boolean => /\.(cmd|bat)$/i.test(p);

  const normalized = command.replace(/\//g, "\\");
  if (isWin32DriveAbsoluteDir(normalized)) {
    return isShim(normalized) ? resolveShim(normalized) : { command: normalized, args };
  }
  if (normalized.includes("\\") || normalized.includes(":") || normalized.length === 0) {
    throw win32CommandNotFound(command);
  }
  const ext = /\.(exe|cmd|bat)$/i.exec(normalized)?.[0];
  const base = ext ? normalized.slice(0, -ext.length) : normalized;
  const exe =
    ext === undefined || ext.toLowerCase() === ".exe"
      ? findOnWin32Path(base, [".exe"], env, exists)
      : undefined;
  if (exe) return { command: exe, args };
  const shim =
    ext === undefined || ext.toLowerCase() !== ".exe"
      ? findOnWin32Path(base, ext ? [ext] : [".cmd", ".bat"], env, exists)
      : undefined;
  if (shim) return resolveShim(shim);
  throw win32CommandNotFound(command);
}

const MAX_CLI_OUTPUT_BYTES = 1024 * 1024;
const MAX_HINT_CHARS = 512;

/** Sanitize CLI stderr (or error text) before returning it in a tool hint:
 *  redact URL credentials/queries, redact known API-key patterns, and cap length. */
export function sanitizeCredentialHint(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const redacted = redactKnownSecrets(sanitizeUrlsInText(trimmed));
  return redacted.length > MAX_HINT_CHARS ? `${redacted.slice(0, MAX_HINT_CHARS)}…` : redacted;
}

/** Spawn a process with fixed argv (no shell). Returns combined result.
 *  Bounded by a 5s wall-clock and 1 MiB per output stream — a hung or noisy
 *  CLI shouldn't block tool dispatch or exhaust memory. */
export async function runArgv(
  argv: readonly string[],
  opts: RunArgvOptions = {},
): Promise<RunResult> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const platform = opts.platform ?? process.platform;
  const env = opts.env ?? process.env;
  const spawnFn = opts.spawn ?? spawn;
  return new Promise<RunResult>((resolve) => {
    let settled = false;
    const finish = (r: RunResult) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    try {
      const spec = resolveWin32Argv(argv, {
        platform,
        env,
        exists: opts.exists,
        execPath: opts.execPath,
        readFile: opts.readFile,
      });
      const cp = spawnFn(spec.command, [...spec.args], {
        env,
        stdio: ["pipe", "pipe", "pipe"],
        ...(platform === "win32" ? { windowsHide: true } : {}),
        ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let outputTruncated = false;
      const decode = (chunks: Buffer[]): string => Buffer.concat(chunks).toString("utf8");
      const killQuietly = (): void => {
        try {
          cp.kill("SIGKILL");
        } catch {
          /* best-effort */
        }
      };
      const pushChunk = (chunks: Buffer[], current: number, chunk: Buffer): number => {
        if (current >= MAX_CLI_OUTPUT_BYTES) {
          outputTruncated = true;
          return current;
        }
        const remaining = MAX_CLI_OUTPUT_BYTES - current;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          outputTruncated = true;
          return MAX_CLI_OUTPUT_BYTES;
        }
        chunks.push(chunk);
        return current + chunk.length;
      };
      const timer = setTimeout(() => {
        killQuietly();
        finish({
          ok: false,
          stdout: decode(stdoutChunks),
          stderr: decode(stderrChunks),
          code: null,
          spawnError: `timed out after ${timeoutMs}ms`,
        });
      }, timeoutMs);
      cp.stdout.on("data", (d: Buffer) => {
        stdoutBytes = pushChunk(stdoutChunks, stdoutBytes, d);
        if (outputTruncated) {
          clearTimeout(timer);
          killQuietly();
          finish({
            ok: false,
            stdout: decode(stdoutChunks),
            stderr: decode(stderrChunks),
            code: null,
            spawnError: `output exceeded ${MAX_CLI_OUTPUT_BYTES} bytes`,
          });
        }
      });
      cp.stderr.on("data", (d: Buffer) => {
        stderrBytes = pushChunk(stderrChunks, stderrBytes, d);
        if (outputTruncated) {
          clearTimeout(timer);
          killQuietly();
          finish({
            ok: false,
            stdout: decode(stdoutChunks),
            stderr: decode(stderrChunks),
            code: null,
            spawnError: `output exceeded ${MAX_CLI_OUTPUT_BYTES} bytes`,
          });
        }
      });
      cp.on("error", (e) => {
        clearTimeout(timer);
        finish({
          ok: false,
          stdout: decode(stdoutChunks),
          stderr: decode(stderrChunks),
          code: null,
          spawnError: e.message,
        });
      });
      cp.on("close", (code) => {
        clearTimeout(timer);
        if (outputTruncated) {
          finish({
            ok: false,
            stdout: decode(stdoutChunks),
            stderr: decode(stderrChunks),
            code,
            spawnError: `output exceeded ${MAX_CLI_OUTPUT_BYTES} bytes`,
          });
          return;
        }
        finish({
          ok: code === 0,
          stdout: decode(stdoutChunks),
          stderr: decode(stderrChunks),
          code,
        });
      });
      // A CLI that exits without reading its input makes the write fail with EPIPE. With no
      // listener that ends the daemon; `close` reports the exit code.
      cp.stdin.on("error", () => undefined);
      if (opts.stdin !== undefined) cp.stdin.end(opts.stdin);
      else cp.stdin.end();
    } catch (e) {
      finish({
        ok: false,
        stdout: "",
        stderr: "",
        code: null,
        spawnError: e instanceof Error ? e.message : String(e),
      });
    }
  });
}

// ---------------------------------------------------------------------------
// Alias derivation
// ---------------------------------------------------------------------------

/** Turn an agent-facing account name into a SecretRegistry alias identifier.
 *  Result always matches `/^[A-Z][A-Z0-9_]*$/`. */
export function aliasFromAccount(account: string, prefix = "PASSWORD"): string {
  const sanitised = account
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_+/g, "_");
  if (!sanitised) return prefix;
  // Guarantee leading letter (regex needs `[A-Z]` first).
  const head = /^[A-Z]/.test(sanitised) ? sanitised : `X_${sanitised}`;
  return `${prefix}_${head}`;
}

// ---------------------------------------------------------------------------
// oathtool seed config + env parsing
// ---------------------------------------------------------------------------

/**
 * Seeds for the oathtool backend. The operator supplies seeds via env:
 *   BROWX_OATHTOOL_SEEDS=acct1=BASE32SECRET,acct2=BASE32SECRET
 * or via JSON file:
 *   BROWX_OATHTOOL_SEEDS_FILE=/path/to/seeds.json   # {"acct1":"BASE32SECRET",…}
 *
 * Seeds are loaded ONCE at server start and held in memory. The seeds map
 * is NOT exposed via any tool — the agent only ever knows the account
 * name, never the seed. `get_credential` is not supported by this provider
 * (oathtool is TOTP-only; pair with another vault for username/password).
 */
export interface OathtoolConfig {
  binary?: string;
  seeds: Readonly<Record<string, string>>;
}

/** Parse `acct1=SEED1,acct2=SEED2` into a record. Tolerates whitespace,
 *  rejects malformed entries silently (returns what parses). Internal — the
 *  full resolution flow surfaces a clean warning when nothing parses. */
export function parseSeedsEnv(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const out: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim();
    if (k && v && k !== "__proto__" && k !== "constructor" && k !== "prototype") {
      Object.defineProperty(out, k, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

export function parseFieldsJson(raw: string): { username?: string; password?: string } {
  try {
    const parsed = JSON.parse(raw) as unknown;
    // `op item get --fields label=username,label=password --format json` emits
    // an array of `{label, value, …}` entries.
    if (Array.isArray(parsed)) {
      const out: { username?: string; password?: string } = {};
      for (const entry of parsed) {
        const e = entry as { label?: string; value?: string };
        if (e.label === "username" && typeof e.value === "string") out.username = e.value;
        if (e.label === "password" && typeof e.value === "string") out.password = e.value;
      }
      return out;
    }
    return {};
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------------------
// Account names
// ---------------------------------------------------------------------------

/** What an `account` may look like: an item name or id the vault CLIs accept.
 *  It starts with a letter or digit (so it can never read as a CLI flag), then
 *  letters, digits, space and `. _ @ + : / -`, up to 128 characters. Space and
 *  `/` cover 1Password and LastPass item names (`Acme Corp`, `Shared/Acme`);
 *  Bitwarden ids and 1Password ids fit the rest. A name with any other
 *  character is addressed by its item id instead. */
export const ACCOUNT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._@+:/-]{0,127}$/;

/** Null when `account` is acceptable, else the error to return. */
export function accountError(account: string): string | null {
  if (ACCOUNT_RE.test(account)) return null;
  return (
    `account "${account.slice(0, 64)}" is not a valid account name: it must start with a ` +
    `letter or digit and use only letters, digits, space and . _ @ + : / - (at most 128 ` +
    `characters). Use the vault item's id for a name with other characters.`
  );
}
