// The CLI output layer's entry point. An interactive command reads its output
// flags, builds one `Output` over stdout and the environment, and emits events.
// Nothing here touches `process` itself: the stream and the environment are
// passed in, so a test drives every path with a string buffer and a fixture env.

import type { LogLevel } from "../../util/logging.js";
import { renderBanner } from "./banner.js";
import type { UiEvent } from "./events.js";
import { formatEvent, type Style } from "./format.js";
import { stdoutLockedForMcp } from "./stdio-guard.js";
import {
  decideColor,
  decideGlyphs,
  decideMode,
  homeFrom,
  outputWidth,
  type Env,
  type OutputMode,
} from "./terminal.js";

/** The part of a writable stream the layer uses. `process.stdout` fits. */
export interface OutputStream {
  write(chunk: string): unknown;
  readonly isTTY?: boolean;
  readonly columns?: number;
}

export interface OutputOptions {
  readonly stdout: OutputStream;
  readonly env: Env;
  readonly json?: boolean;
  readonly verbose?: boolean;
}

export interface Output {
  readonly mode: OutputMode;
  readonly colour: boolean;
  readonly verbose: boolean;
  /** Print one event in the process's renderer. */
  emit(event: UiEvent): void;
  /** Print the banner. Only the tty renderer prints anything. */
  banner(version: string): void;
}

/** The output flags every interactive command takes, and the arguments left. */
export interface OutputFlags {
  readonly json: boolean;
  readonly verbose: boolean;
  readonly rest: string[];
}

/** Take `--json` and `--verbose` out of `argv`. Anything after `--` is left as is. */
export function parseOutputFlags(argv: readonly string[]): OutputFlags {
  const rest: string[] = [];
  let json = false;
  let verbose = false;
  let passthrough = false;
  for (const arg of argv) {
    if (arg === "--") passthrough = true;
    if (passthrough) rest.push(arg);
    else if (arg === "--json") json = true;
    else if (arg === "--verbose") verbose = true;
    else rest.push(arg);
  }
  return { json, verbose, rest };
}

/**
 * The log threshold a process runs with. An interactive command whose logs would
 * land on a terminal keeps info lines off it unless `--verbose` is given. The
 * MCP server and every non-interactive command keep today's level, `info`.
 */
export function logThresholdFor(opts: {
  readonly interactive: boolean;
  readonly stderrIsTTY: boolean;
  readonly verbose: boolean;
}): LogLevel {
  return opts.interactive && opts.stderrIsTTY && !opts.verbose ? "warn" : "info";
}

/** Build the process's output over `stdout`. The renderer, colour and glyphs are
 *  decided here, once. */
export function createOutput(opts: OutputOptions): Output {
  const facts = {
    env: opts.env,
    stdoutIsTTY: opts.stdout.isTTY === true,
    columns: opts.stdout.columns,
  };
  const mode = decideMode(opts.json === true, facts);
  const style: Style = {
    mode,
    colour: decideColor(mode, opts.env),
    glyphs: decideGlyphs(mode, opts.env),
    width: outputWidth(facts),
    verbose: opts.verbose === true,
    home: homeFrom(opts.env),
  };
  const write = (lines: readonly string[]): void => {
    if (lines.length === 0 || stdoutLockedForMcp()) return;
    opts.stdout.write(lines.join("\n") + "\n");
  };
  return {
    mode,
    colour: style.colour,
    verbose: style.verbose,
    emit: (event) => write(formatEvent(event, style)),
    banner: (version) => {
      if (mode === "tty") write(renderBanner(version, style.width, style.colour));
    },
  };
}
