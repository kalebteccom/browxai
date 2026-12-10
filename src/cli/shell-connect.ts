// Opens the connection `browxai call` and `browxai tools` make to a running
// `browxai serve --socket` daemon. The connection and the MCP handshake are the SDK's
// own (`connectSocketClient`), so the route has no client of its own. A failure is
// turned into one plain sentence that says what to do, with raw socket paths and
// errnos kept behind `--verbose` (RFC 0024 S15, rules E4, E6, E7).

import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import { connectSocketClient, resolveEndpointPath } from "../sdk/transport-socket.js";
import { readSetupRecord, setupRecordPath } from "../setup/setup-record-file.js";
import { SocketGuardError } from "../transport/socket-guard.js";
import { isPipePath, redactedWindowsPipeLabel } from "../util/windows-pipe.js";
import { readVerifiedWindowsPipeEndpointSync } from "../util/windows-pipe-client.js";
import type { PipeEndpointRecord } from "../util/windows-pipe-endpoint.js";
import { appSocketPath } from "./macos-app.js";

/** The daemon could not be reached. The message is meant to be printed as is. */
export class DaemonUnreachableError extends Error {}

/** How long the handshake may take before the daemon counts as unreachable. */
const HANDSHAKE_TIMEOUT_MS = 30_000;

/** A socket path as given: a plain path or pipe name, or the SDK's `unix://` and
 *  `pipe://` endpoint form. */
export function socketPathOf(value: string): string {
  return /^(unix|pipe):\/\//.test(value) ? resolveEndpointPath(value) : value;
}

/** Read the verified Windows daemon endpoint record (`pipe-endpoint.json`) on `win32`. */
export function detectWindowsAppEndpoint(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): PipeEndpointRecord | undefined {
  if (platform !== "win32") return undefined;
  return readVerifiedWindowsPipeEndpointSync({ env });
}

/** True when the Browxai app daemon socket or Windows verified endpoint exists.
 *  On macOS, checks with `lstatSync` (never follows symlinks). On Windows,
 *  validates `%LOCALAPPDATA%\Browxai\run\pipe-endpoint.json` via the native
 *  `pipe-read-endpoint` verifier (full directory ACL chain + live listener PID). */
export function detectAppSocket(
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string | undefined {
  if (platform === "win32") {
    return detectWindowsAppEndpoint(platform)?.pipe;
  }
  if (platform !== "darwin") return undefined;
  const candidate = appSocketPath({}, home);
  try {
    return lstatSync(candidate).isSocket() ? candidate : undefined;
  } catch {
    return undefined;
  }
}

/** True when this user's setup record carries `completedOnce`. Never throws. */
export function isSetupCompleted(): boolean {
  try {
    const res = readSetupRecord(setupRecordPath());
    return res.state === "ok" && res.record.completedOnce !== undefined;
  } catch {
    return false;
  }
}

export interface ConnectErrorOptions {
  readonly lang?: Lang;
  readonly verbose?: boolean;
  readonly appInstalled?: boolean;
  readonly setupCompleted?: boolean;
  readonly isAppSocket?: boolean;
}

/** Plain-language message when Browxai.app is installed and its service does not answer. */
export function appNotRunningMessage(opts: {
  readonly lang?: Lang;
  readonly setupCompleted?: boolean;
  readonly findingCode?: "service.not-running" | "service.not-answering";
  readonly verbose?: boolean;
  readonly detail?: string;
}): string {
  const { t } = createTranslator(opts.lang ?? DEFAULT_LANG);
  const code = opts.findingCode ?? "service.not-running";
  const base = opts.setupCompleted
    ? t("errors.app-not-running", { code })
    : t("errors.not-running");
  return opts.verbose && opts.detail ? `${base}\n  details: ${opts.detail}` : base;
}

/** Plain-language message when a socket fails the owner/mode/symlink safety check.
 *  Keeps the raw socket path and uid behind `--verbose`. */
export function unsafeSocketMessage(
  err: SocketGuardError,
  opts: { readonly lang?: Lang; readonly verbose?: boolean } = {},
): string {
  const { t } = createTranslator(opts.lang ?? DEFAULT_LANG);
  const base = t("errors.socket.unsafe", { code: "service.not-answering" });
  return opts.verbose ? `${base}\n  details: ${err.message}` : base;
}

/** What a command prints when no socket path was given and no app socket exists. */
export function noSocketMessage(opts: ConnectErrorOptions = {}): string {
  if (opts.appInstalled) {
    return appNotRunningMessage({
      lang: opts.lang,
      setupCompleted: opts.setupCompleted,
      findingCode: "service.not-running",
      verbose: opts.verbose,
      detail: "no --socket flag, BROWX_SOCKET unset, and the app socket is absent",
    });
  }
  const { t } = createTranslator(opts.lang ?? DEFAULT_LANG);
  const base = t("errors.shell.no-socket", { code: "service.not-running" });
  return opts.verbose ? `${base}\n  details: pass --socket PATH or set BROWX_SOCKET` : base;
}

/** Connect to the daemon at `socket`, or throw {@link DaemonUnreachableError}. */
export async function connectDaemon(
  socket: string | undefined,
  opts: ConnectErrorOptions = {},
): Promise<Client> {
  if (socket === undefined) throw new DaemonUnreachableError(noSocketMessage(opts));
  let path: string;
  try {
    path = socketPathOf(socket);
  } catch (err) {
    throw new DaemonUnreachableError(err instanceof Error ? err.message : String(err));
  }
  const windowsEndpoint = isPipePath(path) ? detectWindowsAppEndpoint() : undefined;
  const windowsPipe =
    windowsEndpoint && windowsEndpoint.pipe === path
      ? {
          expectedServerPid: windowsEndpoint.pid,
          expectedServerStartTime: windowsEndpoint.processStartTime,
        }
      : undefined;
  const safePathLabel = isPipePath(path) ? redactedWindowsPipeLabel(path) : path;
  try {
    return await connectSocketClient(path, {
      clientName: "browxai-cli",
      handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
      windowsPipe,
    });
  } catch (err) {
    if (err instanceof SocketGuardError) {
      throw new DaemonUnreachableError(
        unsafeSocketMessage(err, { lang: opts.lang, verbose: opts.verbose }),
      );
    }
    const errno = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    const why = err instanceof Error ? err.message : String(err);
    const findingCode: "service.not-running" | "service.not-answering" =
      errno === "ENOENT" || errno === "ECONNREFUSED"
        ? "service.not-running"
        : "service.not-answering";

    if (opts.isAppSocket || opts.appInstalled) {
      throw new DaemonUnreachableError(
        appNotRunningMessage({
          lang: opts.lang,
          setupCompleted: opts.setupCompleted,
          findingCode,
          verbose: opts.verbose,
          detail: `socket ${safePathLabel} (${errno ?? why})`,
        }),
      );
    }

    const { t } = createTranslator(opts.lang ?? DEFAULT_LANG);
    const command = `browxai serve --socket ${safePathLabel}`;
    let base: string;
    if (errno === "ENOENT") {
      base = t("errors.shell.socket-missing", { command, code: "service.not-running" });
    } else if (errno === "ECONNREFUSED") {
      base = t("errors.shell.socket-refused", { command, code: "service.not-running" });
    } else {
      base = t("errors.shell.connect-failed", { code: "service.not-answering" });
    }
    const detail = opts.verbose ? `\n  details: socket ${safePathLabel} (${errno ?? why})` : "";
    throw new DaemonUnreachableError(`${base}${detail}`);
  }
}
