// Terminal decisions for the CLI output layer: which renderer runs, whether it
// paints colour, whether it draws Unicode glyphs, and how wide it wraps. Every
// function here is pure over an injected environment and stream facts, so the
// rules are tested without a real terminal.

/** The renderer a process picks once. `tty` is the human terminal, `plain` is a
 *  pipe, a file or a dumb terminal, `json` is the `--json` switch. */
export type OutputMode = "tty" | "plain" | "json";

/** The environment the decisions read. Pass `process.env` or a test fixture. */
export type Env = Readonly<Record<string, string | undefined>>;

/** What the output layer knows about stdout and the environment. */
export interface TerminalFacts {
  readonly env: Env;
  /** `process.stdout.isTTY`, false when absent. */
  readonly stdoutIsTTY: boolean;
  /** `process.stdout.columns`, absent when stdout is not a terminal. */
  readonly columns?: number;
}

/** The widest line the tty renderer wraps to, whatever the terminal width. */
export const MAX_WIDTH = 80;

/** `FORCE_COLOR` follows the common convention: `0` and `false` turn colour off,
 *  any other value turns it on, unset leaves the decision to the terminal. */
function forceColor(env: Env): boolean | undefined {
  const value = env.FORCE_COLOR;
  if (value === undefined) return undefined;
  return !["0", "false"].includes(value.trim().toLowerCase());
}

/** A terminal that draws: stdout is a TTY and `TERM` is not `dumb`. */
function isLiveTerminal(facts: TerminalFacts): boolean {
  return facts.stdoutIsTTY && facts.env.TERM !== "dumb";
}

/** `NO_COLOR` set to any value, the empty string included, turns colour off. */
function noColor(env: Env): boolean {
  return env.NO_COLOR !== undefined;
}

/**
 * Pick the renderer. `--json` always wins. Otherwise a live terminal gets `tty`
 * and anything else gets `plain`. `FORCE_COLOR` selects `tty` on a pipe too, so a
 * person who asks for colour in a pager gets the terminal layout it belongs to,
 * unless `NO_COLOR` is also set.
 */
export function decideMode(json: boolean, facts: TerminalFacts): OutputMode {
  if (json) return "json";
  if (isLiveTerminal(facts)) return "tty";
  if (forceColor(facts.env) === true && !noColor(facts.env)) return "tty";
  return "plain";
}

/** Colour is painted by the tty renderer only, and never with `NO_COLOR` set or
 *  `FORCE_COLOR` set to `0` or `false`. */
export function decideColor(mode: OutputMode, env: Env): boolean {
  if (mode !== "tty") return false;
  if (noColor(env)) return false;
  return forceColor(env) !== false;
}

/** The charset comes from the first non-empty of `LC_ALL`, `LC_CTYPE`, `LANG`,
 *  the POSIX order. Glyphs need UTF-8; an unset locale is the C locale, which is
 *  ASCII, so it gets the words. */
export function decideGlyphs(mode: OutputMode, env: Env): boolean {
  if (mode !== "tty") return false;
  const locale = [env.LC_ALL, env.LC_CTYPE, env.LANG].find((v) => v !== undefined && v !== "");
  return locale !== undefined && /utf-?8/i.test(locale);
}

/** The wrap width: the terminal width up to 80, and 80 when the width is unknown. */
export function outputWidth(facts: TerminalFacts): number {
  const cols = facts.columns;
  if (cols === undefined || !Number.isFinite(cols) || cols <= 0) return MAX_WIDTH;
  return Math.min(Math.floor(cols), MAX_WIDTH);
}

/** The home directory to shorten to `~`: `HOME`, else `USERPROFILE` on Windows. */
export function homeFrom(env: Env): string | undefined {
  const home = env.HOME || env.USERPROFILE;
  return home && home.length > 1 ? home : undefined;
}
