// `browxai doctor` macos-app row, second half: when browxai runs from the Browxai app,
// whether the app's daemon answers on its socket. An MCP client set up with
// `browxai bridge` reaches that daemon, so this is the first thing to look at when
// such a client reports no server. See docs/rfcs/0013-stdio-socket-bridge.md.
//
// The probe opens a connection and closes it. It sends nothing, does no MCP handshake
// and gives up after 2 seconds. Like the rest of the row it never fails doctor.

import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import { connectOwnSocket, SocketGuardError } from "../transport/socket-guard.js";
import type { Check } from "./doctor.js";
import { macosAppFacts, type LoginAgentState, type MacosAppOptions } from "./doctor-macos-app.js";
import { appLauncherOf, appSocketPath, runCommand } from "./macos-app.js";

/** How long the probe waits for the socket to accept a connection. */
export const DAEMON_PROBE_TIMEOUT_MS = 2_000;

/** What the probe found: a daemon, or none, with the reason when the socket was refused. */
export type DaemonProbe = { reachable: true } | { reachable: false; refused?: string };

/** Opens a checked connection to a daemon socket. A test passes its own. */
export type SocketOpener = (path: string) => Promise<{ destroy(): unknown }>;

/** Open a connection to the socket at `path` and close it. Never throws. */
export async function probeDaemon(
  path: string,
  open: SocketOpener = connectOwnSocket,
  timeoutMs: number = DAEMON_PROBE_TIMEOUT_MS,
): Promise<DaemonProbe> {
  const opening = open(path);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const first = await Promise.race([opening, timedOut]);
    if (first === "timeout") {
      // A connection that opens after the bound is closed and not counted.
      void opening.then(
        (socket) => void socket.destroy(),
        () => undefined,
      );
      return { reachable: false };
    }
    first.destroy();
    return { reachable: true };
  } catch (err) {
    return err instanceof SocketGuardError
      ? { reachable: false, refused: err.message }
      : { reachable: false };
  } finally {
    clearTimeout(timer);
  }
}

export interface MacosAppCheckOptions extends MacosAppOptions {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  probe?: (path: string) => Promise<DaemonProbe>;
  /** `doctor --verbose`: name the socket and the launcher in the next step. */
  verbose?: boolean;
  /** The language of the default next step. English when absent. */
  lang?: Lang;
}

export interface MacosAppCheckDetail {
  row: Check;
  app?: string;
  launcher?: string;
  signatureValid?: boolean;
  loginAgent?: LoginAgentState;
  daemonReachable?: boolean;
}

/**
 * The whole `macos-app` row plus the structured facts gathered while probing it,
 * so the doctor findings evaluator never re-runs `codesign` or the socket probe.
 */
export async function macosAppCheckDetailed(
  opts: MacosAppCheckOptions = {},
): Promise<MacosAppCheckDetail | undefined> {
  const facts = macosAppFacts(opts);
  if (!facts) return undefined;
  if (!facts.app) return { row: facts.row };
  const { row, app } = facts;
  const socket = appSocketPath(opts.env, opts.home);
  const found = await (opts.probe ?? probeDaemon)(socket);
  const launcher = facts.launcher ?? appLauncherOf(opts.run ?? runCommand, app);
  if (found.reachable) {
    return {
      app,
      launcher,
      signatureValid: facts.signatureValid,
      loginAgent: facts.loginAgent,
      daemonReachable: true,
      row: { ...row, detail: `${row.detail}, daemon reachable` },
    };
  }

  // The socket and the launcher are internal paths, so the default next step is
  // a plain sentence and `--verbose` names them.
  const next = opts.verbose
    ? verboseNext(socket, launcher, found.refused)
    : createTranslator(opts.lang ?? DEFAULT_LANG).t("doctor.macos-app.no-daemon");
  return {
    app,
    launcher,
    signatureValid: facts.signatureValid,
    loginAgent: facts.loginAgent,
    daemonReachable: false,
    row: {
      name: row.name,
      ok: true,
      warn: true,
      detail: `${row.detail}, no daemon on the socket`,
      fix: row.fix ? `${row.fix} ${next}` : next,
    },
  };
}

/**
 * The whole `macos-app` row. Outside the app it is the row of `macosAppRow` unchanged,
 * and nothing is probed. Inside the app the detail gains `daemon reachable` or
 * `no daemon on the socket`, and the second one carries a next step.
 */
export async function macosAppCheck(opts: MacosAppCheckOptions = {}): Promise<Check | undefined> {
  return (await macosAppCheckDetailed(opts))?.row;
}

/** The `--verbose` next step: the socket, the launcher command, and why the
 *  socket was refused when it was. */
function verboseNext(socket: string, launcher: string | undefined, refused?: string): string {
  const why = refused === undefined ? "" : ` The socket was not tried: ${refused}`;
  return (
    `no daemon answers on ${socket}, so an MCP client set up with \`browxai bridge\` has no server. ` +
    `Check the login agent with \`"${launcher ?? "the app's launcher"}" login-item status\`.${why}`
  );
}
