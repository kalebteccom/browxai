// Whether `browxai` with no arguments shows the menu or starts the MCP server
// (RFC 0024 section 4.1). MCP clients spawn `browxai` with piped stdio, and stdout
// is their wire, so a banner there would corrupt the session. The menu shows
// only when every one of these holds:
//
//   - stdin and stdout are both TTYs;
//   - there are no arguments at all (`--stdio`, `--engine x` and any other
//     argument mean server);
//   - `CI` is unset.
//
// Pure and silent: the facts come in, a mode goes out, nothing is written.

export type NoArgMode = "menu" | "server";

export interface NoArgFacts {
  /** The arguments after the program name, `process.argv.slice(2)`. */
  readonly argv: readonly string[];
  /** `process.stdin.isTTY`, false when absent. */
  readonly stdinIsTTY: boolean;
  /** `process.stdout.isTTY`, false when absent. */
  readonly stdoutIsTTY: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** The argument that forces server mode, for a client that spawns `browxai`
 *  through a pseudo-terminal. */
export const STDIO_FLAG = "--stdio";

/** The mode for these facts. Anything short of all three conditions is the
 *  server, exactly as before the menu existed. */
export function decideNoArgMode(facts: NoArgFacts): NoArgMode {
  if (facts.argv.length > 0) return "server";
  if (!facts.stdinIsTTY || !facts.stdoutIsTTY) return "server";
  if (facts.env.CI !== undefined) return "server";
  return "menu";
}
