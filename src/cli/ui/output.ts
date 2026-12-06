// The CLI output layer's entry point. An interactive command reads its output
// flags, builds one `Output` over stdout and the environment, and emits events.
// Nothing here touches `process` itself: the stream and the environment are
// passed in, so a test drives every path with a string buffer and a fixture env.

import { DEFAULT_LANG, type Lang } from "../../i18n/locale.js";
import { createTranslator } from "../../i18n/translate.js";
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
import { uiWords } from "./words.js";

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
  /** The language of the layer's own words and the banner tagline. English when
   *  absent. `resolveCliLang` picks it. */
  readonly lang?: Lang;
}

export interface Output {
  readonly mode: OutputMode;
  readonly lang: Lang;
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
  /** The `--lang` value as given, undefined when the flag is absent or has no
   *  value. Any value is accepted here; `resolveLang` maps it. */
  readonly lang?: string;
  readonly rest: string[];
}

/**
 * Take `--json`, `--verbose` and `--lang <code>` (or `--lang=<code>`) out of
 * `argv`. A `--lang` with no value, or followed by another flag, sets nothing.
 * Anything after `--` is left as is.
 */
export function parseOutputFlags(argv: readonly string[]): OutputFlags {
  const rest: string[] = [];
  let json = false;
  let verbose = false;
  let lang: string | undefined;
  let passthrough = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") passthrough = true;
    if (passthrough) rest.push(arg);
    else if (arg === "--json") json = true;
    else if (arg === "--verbose") verbose = true;
    else if (arg.startsWith("--lang=")) lang = arg.slice("--lang=".length);
    else if (arg === "--lang") {
      const value = argv[i + 1];
      if (value !== undefined && !value.startsWith("-")) {
        lang = value;
        i++;
      }
    } else rest.push(arg);
  }
  return { json, verbose, lang, rest };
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
  const lang = opts.lang ?? DEFAULT_LANG;
  const style: Style = {
    mode,
    colour: decideColor(mode, opts.env),
    glyphs: decideGlyphs(mode, opts.env),
    width: outputWidth(facts),
    verbose: opts.verbose === true,
    home: homeFrom(opts.env),
    words: uiWords(lang),
  };
  const write = (lines: readonly string[]): void => {
    if (lines.length === 0 || stdoutLockedForMcp()) return;
    opts.stdout.write(lines.join("\n") + "\n");
  };
  return {
    mode,
    lang,
    colour: style.colour,
    verbose: style.verbose,
    emit: (event) => write(formatEvent(event, style)),
    banner: (version) => {
      if (mode !== "tty") return;
      const tagline = createTranslator(lang).t("ui.banner.tagline");
      write(renderBanner(version, style.width, style.colour, tagline));
    },
  };
}
