// `browxai plugin` subcommand registry (RFC 0004 P4 / D6) — the add-only
// `Map<string, PluginCommandHandler>` that replaces the extensibility arms of
// the `switch (sub)` in `runPlugin` (`plugin/cli.ts`).
//
// Scope: the EXTENSIBILITY verbs (`install` / `remove` / `list` / `info` /
// `upgrade` / `sync`) — the ones a future verb is added alongside. The
// `undefined` / `help` / `--help` / `-h` help branch and the unknown-verb
// diagnostic stay inline in `runPlugin`: they are the subcommand's fixed CLI
// contract, not extension points. Each handler receives the argv after the verb
// token (`rest`) and returns the exit code, owning its OWN argument validation
// (the `install`/`remove`/`info` missing-arg checks moved into their handlers),
// so the dispatch resolves the SAME handler the old `case` did.

/** A plugin subcommand handler: receives the argv after the verb token and the
 *  caller's working directory, returns the process exit code. */
export type PluginCommandHandler = (rest: string[], cwd?: string) => Promise<number> | number;

const PLUGIN_COMMANDS = new Map<string, PluginCommandHandler>();

const RESERVED_PLUGIN_COMMANDS: ReadonlySet<string> = new Set(["", "help", "--help", "-h"]);

/** Register a plugin subcommand handler. Add-only: a new verb is one
 *  `registerPluginCommand(...)` call, never a new `case` in `runPlugin`.
 *  Rejects empty, untrimmed, reserved, and duplicate command names. */
export function registerPluginCommand(name: string, handler: PluginCommandHandler): void {
  if (typeof name !== "string" || name.length === 0 || name.trim() !== name) {
    throw new Error(
      `registerPluginCommand: command name must be a non-empty, trimmed string (got ${JSON.stringify(name)}).`,
    );
  }
  if (RESERVED_PLUGIN_COMMANDS.has(name)) {
    throw new Error(`registerPluginCommand: command name "${name}" is reserved.`);
  }
  if (PLUGIN_COMMANDS.has(name)) {
    throw new Error(
      `registerPluginCommand: command "${name}" is already registered (add-only registry).`,
    );
  }
  PLUGIN_COMMANDS.set(name, handler);
}

/** Resolve a plugin subcommand handler, or `undefined` when the token is not a
 *  registered verb (the caller then runs the help / unknown-verb path). */
export function pluginCommandFor(name: string): PluginCommandHandler | undefined {
  return PLUGIN_COMMANDS.get(name);
}
