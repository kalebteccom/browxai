// `browxai doctor` macos-app row: where browxai runs from on a Mac, and when that is
// the signed Browxai app, what its signature says. See docs/rfcs/0012-signed-macos-app.md.
//
// The row exists on macOS only. It is informational: it never fails doctor. It is
// a warning (shown in the short summary) when the app's signature is missing, does
// not verify, has no team id or lacks the hardened runtime, and an informational
// line otherwise (shown only by `--verbose`).

import { parseSignature } from "../engine/index.js";
import type { Check } from "./doctor.js";
import {
  appLauncherOf,
  MACOS_APP_BUNDLE_ID,
  runCommand,
  runningAppBundle,
  type AppLocationOptions,
  type CommandRunner,
} from "./macos-app.js";

// The parser moved to the engine, which checks the helper's signature before a start.
export { parseSignature, type SignatureFacts } from "../engine/index.js";
export {
  appBundleOf,
  MACOS_APP_BUNDLE_ID,
  runCommand,
  type CommandResult,
  type CommandRunner,
} from "./macos-app.js";

const CODESIGN = "/usr/bin/codesign";

export type MacosAppOptions = AppLocationOptions;

const NOT_IN_APP =
  "not running from the signed Browxai app. Permission grants then attach to the launching terminal or MCP client.";

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l !== "") ?? ""
  );
}

/** What `codesign --verify --strict` said: ok, a reason it failed, or nothing because it did not run. */
type Verification = { state: "ok" } | { state: "failed"; reason: string } | { state: "not-run" };

function verify(run: CommandRunner, app: string): Verification {
  const r = run(CODESIGN, ["--verify", "--strict", app]);
  if (r.status === 0) return { state: "ok" };
  if (r.status === null) return { state: "not-run" };
  const line = firstLine(r.stderr).replaceAll(`${app}: `, "");
  return { state: "failed", reason: line ? line.slice(0, 120) : `codesign exited ${r.status}` };
}

/** Structured login-item registration state reported by the app's launcher. */
export type LoginAgentState =
  "registered" | "not-registered" | "needs-approval" | "not-found" | "unknown";

interface LoginAgentProbe {
  readonly state: LoginAgentState;
  readonly detail: string;
}

/** Whether the login agent is registered, asked of the launcher's `login-item status`.
 *  Undefined when the launcher does not answer, so an app without the command shows nothing. */
function loginAgent(
  run: CommandRunner,
  app: string,
): {
  launcher?: string;
  probe?: LoginAgentProbe;
} {
  const launcher = appLauncherOf(run, app);
  if (!launcher) return {};
  const r = run(launcher, ["login-item", "status"]);
  if (r.status !== 0 && r.stdout.trim() === "") return { launcher };
  // Note: the launcher exits 2 when status is not-registered / requires-approval / not-found
  // and prints the status line on stdout. Keep original behaviour when status !== 0 for
  // unrecognized output so older tests that return status 1 with empty stdout show nothing.
  const status = firstLine(r.stdout).toLowerCase();
  if (/\b(?:not|un|de)[\s_-]*registered\b/.test(status)) {
    return {
      launcher,
      probe: { state: "not-registered", detail: "login agent not registered" },
    };
  }
  if (/not\s*found/.test(status)) {
    return {
      launcher,
      probe: { state: "not-found", detail: "login agent not found in the app" },
    };
  }
  if (/requires?\s*approval/.test(status)) {
    return {
      launcher,
      probe: {
        state: "needs-approval",
        detail: "login agent waits for approval in System Settings, Login Items",
      },
    };
  }
  if (
    r.status === 0 &&
    !/\bnot[\s_-]*enabled\b/.test(status) &&
    !/\b(?:enabled|registered)\s*[:=]\s*(?:false|no|0)\b/.test(status) &&
    /\b(?:enabled|registered)\b/.test(status)
  ) {
    return {
      launcher,
      probe: { state: "registered", detail: "login agent registered" },
    };
  }
  if (r.status === 0) {
    return {
      launcher,
      probe: { state: "unknown", detail: "login agent status unknown" },
    };
  }
  return { launcher };
}

function row(detail: string, fix?: string): Check {
  return fix
    ? { name: "macos-app", ok: true, warn: true, detail, fix }
    : { name: "macos-app", ok: true, info: true, detail };
}

/** The row, and the app browxai runs from when it runs from one. */
export interface MacosAppFacts {
  row: Check;
  app?: string;
  launcher?: string;
  signatureValid?: boolean;
  identifier?: string;
  team?: string;
  adhoc?: boolean;
  loginAgent?: LoginAgentState;
}

/**
 * The `macos-app` row, or undefined when the host is not macOS (no row, so Linux and
 * Windows output does not change). Never throws and never fails doctor.
 */
export function macosAppRow(opts: MacosAppOptions = {}): Check | undefined {
  return macosAppFacts(opts)?.row;
}

/** {@link macosAppRow} with the app's path, for the caller that adds to the row. */
export function macosAppFacts(opts: MacosAppOptions = {}): MacosAppFacts | undefined {
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") return undefined;
  const run = opts.run ?? runCommand;

  const app = runningAppBundle({ ...opts, platform, run });
  if (!app) return { row: row(NOT_IN_APP) };
  const where = `inside the app at ${app}`;

  const dv = run(CODESIGN, ["-dv", "--verbose=4", app]);
  // codesign writes what it found to standard error.
  const text = `${dv.stderr}\n${dv.stdout}`;
  if (dv.status !== 0) {
    if (/not signed at all/i.test(text)) {
      return {
        app,
        signatureValid: false,
        row: row(
          `${where}: not signed`,
          "install the release build of the app. An unsigned app has no stable identity, so macOS asks for permissions again after an update.",
        ),
      };
    }
    return {
      app,
      row: row(`${where}: could not read the signature (codesign is missing or failed)`),
    };
  }

  const sig = parseSignature(text);
  const verified = verify(run, app);
  const signatureValid =
    verified.state === "ok" &&
    !sig.adhoc &&
    sig.identifier === MACOS_APP_BUNDLE_ID &&
    Boolean(sig.team) &&
    sig.runtime
      ? true
      : verified.state === "failed" ||
          sig.adhoc ||
          sig.identifier !== MACOS_APP_BUNDLE_ID ||
          !sig.team ||
          !sig.runtime
        ? false
        : undefined;
  // Never execute the launcher of an unsigned, ad-hoc, unverified, or
  // wrong-identifier bundle.
  const login = signatureValid === true ? loginAgent(run, app) : {};

  const parts = [
    sig.adhoc ? "signed ad hoc" : "signed",
    sig.identifier ? `identifier ${sig.identifier}` : "no identifier",
    sig.team ? `team ${sig.team}` : "no team id",
    sig.runtime ? "hardened runtime on" : "hardened runtime off",
    verified.state === "ok"
      ? "signature verifies"
      : verified.state === "failed"
        ? `signature does not verify (${verified.reason})`
        : "signature check did not run",
  ];
  if (login.probe) parts.push(login.probe.detail);
  const detail = `${where}: ${parts.join(", ")}`;

  const fixes: string[] = [];
  if (verified.state === "failed") {
    fixes.push("the app changed after it was signed. Reinstall it from the release build.");
  }
  if (sig.identifier !== MACOS_APP_BUNDLE_ID) {
    fixes.push(
      sig.identifier
        ? `expected identifier ${MACOS_APP_BUNDLE_ID}, got ${sig.identifier}. Reinstall the app from the release build.`
        : `the signature has no identifier (expected ${MACOS_APP_BUNDLE_ID}). Reinstall the app from the release build.`,
    );
  }
  if (!sig.team) {
    fixes.push(
      "a signature with no team changes with every build, so macOS asks for permissions again after an update. Install the release build.",
    );
  }
  if (!sig.runtime) {
    fixes.push(
      "the release build has the hardened runtime on, and Apple's notarization requires it. Install the release build.",
    );
  }
  return {
    app,
    launcher: login.launcher,
    signatureValid,
    identifier: sig.identifier,
    team: sig.team,
    adhoc: sig.adhoc,
    loginAgent: login.probe?.state,
    row: row(detail, fixes.length > 0 ? fixes.join(" ") : undefined),
  };
}
