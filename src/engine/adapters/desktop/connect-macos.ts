// macOS desktop helper connector (RFC 0016 section 5).
//
// Connects to the Browxai Desktop Helper Unix domain socket under
// ~/Library/Application Support/Browxai/run/desktop-helper.sock (or the
// override in BROWX_DESKTOP_HELPER_SOCKET). Refuses cleanly with
// `macos-app-helper-missing` when no helper is listening at that path.

import { homedir } from "node:os";
import { join } from "node:path";
import type { DesktopDriver } from "../../desktop-types.js";
import { DesktopHelperClient, type DesktopClientOptions } from "./desktop-client.js";
import { DesktopError } from "./desktop-errors.js";
import { connectDesktopSocket, type ConnectSocketOptions } from "./desktop-socket-transport.js";

/** Env var that overrides the macOS helper socket path (tests and manual verification). */
export const MACOS_HELPER_SOCKET_ENV = "BROWX_DESKTOP_HELPER_SOCKET";

/** Default socket path for the signed Browxai Desktop Helper on macOS. */
export function defaultMacosHelperSocketPath(home: string = homedir()): string {
  return join(home, "Library", "Application Support", "Browxai", "run", "desktop-helper.sock");
}

/** Resolved macOS helper socket path: BROWX_DESKTOP_HELPER_SOCKET or the default. */
export function macosHelperSocketPath(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  const override = env[MACOS_HELPER_SOCKET_ENV]?.trim();
  return override || defaultMacosHelperSocketPath(home);
}

export interface ConnectMacosOptions extends ConnectSocketOptions {
  socketPath?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  client?: DesktopClientOptions;
}

const MISSING_HINT =
  "the macos-app engine reaches macOS through the Browxai Desktop Helper inside Browxai.app, " +
  "and nothing answered on its socket. Install and start Browxai.app (an npm install never " +
  "carries the helper), then run `browxai desktop permissions`.";

function isMissingSocketError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ECONNREFUSED" || code === "ENOTSOCK";
}

/** Connect to the macOS desktop helper socket and return a `DesktopDriver`. */
export async function connectMacosHelper(opts: ConnectMacosOptions = {}): Promise<DesktopDriver> {
  const socketPath = opts.socketPath ?? macosHelperSocketPath(opts.env, opts.home);
  try {
    const transport = await connectDesktopSocket(socketPath, opts);
    return new DesktopHelperClient(transport, opts.client);
  } catch (err) {
    if (err instanceof DesktopError) throw err;
    if (isMissingSocketError(err)) {
      throw new DesktopError("macos-app-helper-missing", `${MISSING_HINT} (${socketPath})`);
    }
    throw new DesktopError(
      "macos-app-helper-missing",
      `${MISSING_HINT} (${err instanceof Error ? err.message : String(err)})`,
    );
  }
}
