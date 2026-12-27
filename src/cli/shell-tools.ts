// `browxai tools [NAME]`: say which tools there are, so an agent with a shell can pick
// one before it runs `browxai call`.
//
// With no name it prints one line per tool: the name, the capability it needs and a
// one-line description. Against a daemon (`--socket`, or BROWX_SOCKET) the list is what
// the daemon's `tools/list` reports, so `toolList`, `toolProfile` and plugin tools are
// respected. With no socket it lists every tool this install registers, and says so on
// standard error. With a name it prints that tool's full description and input schema
// from this install's own registration table, with no daemon needed.

import { DEFAULT_LANG } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import { collectToolMetadata } from "../tools/tool-metadata.js";
import type { ToolRegistration } from "../tools/host.js";
import { parseToolsArgs } from "./shell-args.js";
import {
  connectDaemon,
  DaemonUnreachableError,
  type ConnectErrorOptions,
} from "./shell-connect.js";
import { processIo, settle, type ShellIo } from "./shell-io.js";
import { CAPABILITY_META_KEY, inputSchemaOf, toolRow, type ToolRow } from "./serve-listing.js";
import { summaryOf } from "../tools/tool-catalog-tools.js";
import { EXIT, type ExitCode } from "./shell-result.js";

/** Printed for `browxai tools --help` (exit 0, from `cli.ts`) and to standard error
 *  when the arguments are wrong (exit 2). */
export const TOOLS_USAGE =
  "usage: browxai tools [NAME] [--socket PATH] [--json] [--verbose]\n" +
  "  With no NAME, print one line per tool: its name, the capability it needs\n" +
  "  and a one-line description. With a daemon (--socket PATH, BROWX_SOCKET,\n" +
  "  or the running Browxai app service) the list is what that daemon reports,\n" +
  "  so its tool list setting, its tool profile and its plugin tools apply.\n" +
  "  With no server it lists every tool this install registers and says so on\n" +
  "  standard error. With a NAME, print that tool's full description and input\n" +
  "  schema. That needs no daemon.\n" +
  "\n" +
  "  --socket PATH  the daemon's socket (defaults to the Browxai app service\n" +
  "                 when it is running)\n" +
  "  --json         print the answer as one JSON document\n" +
  "  --verbose      show socket paths and raw errors on connection failures\n" +
  "\n" +
  "  Exit codes: 0 ok, 2 usage, 3 daemon unreachable.\n" +
  "\n" +
  "  Examples:\n" +
  "    browxai tools --socket /tmp/b.sock              # macOS, Linux\n" +
  "    browxai tools click\n" +
  "    Windows: not available yet. serve is refused there until a signed\n" +
  "    helper release is pinned.\n";

/** The rows for every tool this install registers, by name. */
function localRows(): ToolRow[] {
  return [...collectToolMetadata()]
    .map(([name, reg]) => toolRow(name, reg))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** The rows a daemon's `tools/list` reports, by name. The daemon lists each tool's full
 *  description, and a row shows its first sentence. */
async function daemonRows(
  socket: string | undefined,
  opts: ConnectErrorOptions,
): Promise<ToolRow[]> {
  const client = await connectDaemon(socket, opts);
  try {
    const listed = await client.listTools();
    return listed.tools
      .map((tool) => {
        const capability = tool._meta?.[CAPABILITY_META_KEY];
        return {
          name: tool.name,
          capability: typeof capability === "string" ? capability : "unknown",
          description: summaryOf(tool.description ?? ""),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  } finally {
    await client.close().catch(() => undefined);
  }
}

/** One line per row, the name and capability columns padded to align. */
export function formatRows(rows: readonly ToolRow[]): string {
  if (rows.length === 0) return "no tools listed\n";
  const nameWidth = Math.max(...rows.map((r) => r.name.length));
  const capWidth = Math.max(...rows.map((r) => r.capability.length));
  const lines = rows.map(
    (r) => `${r.name.padEnd(nameWidth)}  ${r.capability.padEnd(capWidth)}  ${r.description}`,
  );
  return `${lines.join("\n")}\n`;
}

/** The text `browxai tools NAME` prints. */
export function formatTool(name: string, reg: ToolRegistration): string {
  const row = toolRow(name, reg);
  const schema = inputSchemaOf(reg);
  const shown =
    schema === undefined
      ? "(the input schema could not be converted: see docs/tool-reference.md)"
      : JSON.stringify(schema, null, 2);
  return `${name} (capability: ${row.capability})\n\n${reg.description}\n\ninput schema:\n${shown}\n`;
}

async function describeTool(name: string, json: boolean, io: ShellIo): Promise<ExitCode> {
  const reg = collectToolMetadata().get(name);
  if (reg === undefined) {
    await io.stderr(
      `browxai tools: no tool named ${name} in this install. A plugin tool is listed by ` +
        "`browxai tools --socket PATH`, and its description comes from its plugin.\n",
    );
    return EXIT.usage;
  }
  if (json) {
    const row = toolRow(name, reg);
    const doc = {
      name,
      capability: row.capability,
      description: reg.description,
      inputSchema: inputSchemaOf(reg) ?? null,
    };
    await io.stdout(`${JSON.stringify(doc)}\n`);
  } else {
    await io.stdout(formatTool(name, reg));
  }
  return EXIT.ok;
}

/** The handler for `browxai tools`. Returns the exit code. */
export async function runTools(rest: string[], io: ShellIo = processIo()): Promise<number> {
  return settle(io, await runToolsCommand(rest, io));
}

async function runToolsCommand(rest: string[], io: ShellIo): Promise<number> {
  const parsed = parseToolsArgs(rest, io.env);
  if (!parsed.ok) {
    await io.stderr(`browxai tools: ${parsed.message}\n${TOOLS_USAGE}`);
    return EXIT.usage;
  }
  const { name, socket, json, verbose } = parsed.value;
  if (name !== undefined) return describeTool(name, json, io);
  const lang = io.lang ?? DEFAULT_LANG;
  const { t } = createTranslator(lang);
  let rows: ToolRow[];
  let source: "daemon" | "local";
  const resolvedSocket = socket ?? io.appSocket?.();
  const isAppSocket = socket === undefined && resolvedSocket !== undefined;
  if (resolvedSocket === undefined) {
    const note =
      io.appInstalled?.() && !io.setupCompleted?.()
        ? `${t("errors.not-running")} ${t("errors.tools.local-fallback")}`
        : `${t("errors.tools.no-socket")}${verbose ? " (or set BROWX_SOCKET)" : ""}`;
    await io.stderr(`browxai tools: ${note}\n`);
    rows = localRows();
    source = "local";
  } else {
    if (isAppSocket) {
      await io.stderr(
        `browxai tools: ${t("errors.shell.using-app-socket")}${verbose ? ` (${resolvedSocket})` : ""}\n`,
      );
    }
    try {
      rows = await daemonRows(resolvedSocket, {
        lang,
        verbose,
        isAppSocket,
        appInstalled: isAppSocket || io.appInstalled?.(),
        setupCompleted: io.setupCompleted?.(),
      });
      source = "daemon";
    } catch (err) {
      const message = err instanceof DaemonUnreachableError ? err.message : String(err);
      await io.stderr(`browxai tools: ${message}\n`);
      return EXIT.unreachable;
    }
  }
  await io.stdout(json ? `${JSON.stringify({ source, tools: rows })}\n` : formatRows(rows));
  return EXIT.ok;
}
