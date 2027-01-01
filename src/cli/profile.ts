// `browxai profile login <name> [url]` — thin CLI entrypoint delegating to
// `runManualLogin` in `profile-login.ts`.

import { runManualLogin, type ManualLoginDeps } from "./profile-login.js";
import { safeText, safeUrlText } from "./profile-login-lock.js";

/** Printed to stdout for `--help` (exit 0, from `cli.ts`) and to stderr when
 *  arguments are invalid (exit 2). */
export const PROFILE_USAGE =
  "usage: browxai profile login <name> [url]\n" +
  "  Open a real installed browser (Chrome, Chromium, or Brave on macOS/Linux;\n" +
  "  Chrome, Microsoft Edge, or Brave on Windows) on profiles/<name> with no\n" +
  "  debug port or automation flags so you can sign in yourself.\n" +
  "  [url] must be http:// or https:// without embedded credentials.\n";

const PLAIN_KEY_RE = /^(?:--?|\/)?[A-Za-z0-9._-]+$/;
const HAS_SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/i;

function safeArgText(arg: string): string {
  const eq = arg.indexOf("=");
  if (eq === 0) return "=<redacted>";
  if (eq > 0) {
    const key = arg.slice(0, eq);
    return `${PLAIN_KEY_RE.test(key) ? safeText(key) : safeUrlText(key)}=<redacted>`;
  }
  if (arg.includes("://") || arg.includes("@") || HAS_SCHEME_PREFIX_RE.test(arg)) {
    return safeUrlText(arg);
  }
  return safeText(arg);
}

function writeUsageError(message: string, deps?: ManualLoginDeps): Promise<number> {
  const writeErr = deps?.stderr ?? ((text: string) => void process.stderr.write(text));
  writeErr(`${message}\n${PROFILE_USAGE}`);
  return Promise.resolve(2);
}

export function runProfile(args: string[], deps?: ManualLoginDeps): Promise<number> {
  const sub = args[0];
  if (sub === undefined) {
    return writeUsageError('browxai profile: missing subcommand (expected "login").', deps);
  }
  if (sub.startsWith("-")) {
    return writeUsageError(`browxai profile: unknown flag ${safeArgText(sub)}.`, deps);
  }
  if (sub !== "login") {
    return writeUsageError(`browxai profile: unknown subcommand ${safeArgText(sub)}.`, deps);
  }
  const rest = args.slice(1);
  for (const arg of rest) {
    if (arg.startsWith("-")) {
      return writeUsageError(`browxai profile login: unknown flag ${safeArgText(arg)}.`, deps);
    }
  }
  const name = rest[0];
  if (!name) {
    return writeUsageError("browxai profile login: missing profile <name>.", deps);
  }
  if (rest.length > 2) {
    return writeUsageError(
      `browxai profile login: unexpected extra argument ${safeArgText(rest[2] ?? "")}.`,
      deps,
    );
  }
  return runManualLogin({ name, url: rest[1] }, deps);
}
