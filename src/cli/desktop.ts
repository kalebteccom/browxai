// `browxai desktop` CLI subcommand dispatcher (RFC 0016).

import { DESKTOP_HELPER_USAGE, runDesktopHelper } from "./desktop-helper.js";

export const DESKTOP_USAGE = `Desktop engine setup and helper management (RFC 0016).

Usage: browxai desktop <subcommand>

  helper install [--json]   install the pinned desktop helper for Linux/Windows
  helper status [--json]    show helper presence and SHA-256 verification state

Run \`browxai desktop helper --help\` for helper options.
`;

export async function runDesktop(args: readonly string[]): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === "helper") {
    if (rest.includes("--help") || rest.includes("-h")) {
      process.stdout.write(DESKTOP_HELPER_USAGE);
      return 0;
    }
    return runDesktopHelper(rest);
  }
  process.stderr.write(`${sub ? `unknown desktop subcommand "${sub}". ` : ""}${DESKTOP_USAGE}`);
  return 2;
}
