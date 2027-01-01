// Stdio-child transport: spawn the `browxai` CLI as a subprocess and speak
// MCP-over-stdio to it via the MCP SDK's `StdioClientTransport`. Owns the
// child lifecycle — `close()` ends the subprocess.
//
// This is the right transport when the caller wants OS-level process
// isolation (e.g. crash containment, capability isolation via per-child
// env). Egress hygiene + capability gates still hold: the child runs the
// SAME server code path; the wire just carries the post-sanitisation
// content array.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { TOOL_OWNS_DEADLINE, unwrapResult, type SdkTransport } from "./transport.js";
import { registerTransport } from "./transport-registry.js";
import type { BrowxaiContentItem } from "./types.js";
import { NAME, VERSION } from "../server.js";

export interface StdioChildOptions {
  /** Defaults to "browxai" — the bin entrypoint. Override for local dev. */
  readonly command?: string;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Record<string, string>;
  /** Optional cwd for the spawned child. */
  readonly cwd?: string;
}

/** The parent's `BROWX_*` variables, then `env`. On its own the MCP transport
 *  passes a child only a few system variables. */
function childEnv(env: Record<string, string> | undefined): Record<string, string> {
  const own: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (key.startsWith("BROWX_") && value !== undefined) own[key] = value;
  return { ...own, ...env };
}

export async function openStdioChildTransport(opts: StdioChildOptions = {}): Promise<SdkTransport> {
  const transport = new StdioClientTransport({
    command: opts.command ?? "browxai",
    args: opts.args ? [...opts.args] : [],
    env: childEnv(opts.env),
    cwd: opts.cwd,
    // Surface child stderr to the parent so a misconfiguration is visible.
    stderr: "inherit",
  });
  const client = new Client({ name: `${NAME}-sdk`, version: VERSION }, { capabilities: {} });
  // StdioClientTransport.close() clears its internal process reference
  // synchronously before awaiting exit/SIGTERM/SIGKILL, so a second concurrent
  // close() (e.g. Client.connect's unawaited close on init failure followed by
  // our catch cleanup, or two callers calling close() together) would return
  // early while the child is still running. Deduplicate onto one promise.
  const origClose =
    typeof transport.close === "function" ? transport.close.bind(transport) : undefined;
  let transportClosePromise: Promise<void> | undefined;
  const closeTransport = (): Promise<void> => {
    transportClosePromise ??= (async () => {
      await origClose?.();
    })().catch(() => undefined);
    return transportClosePromise;
  };
  if (origClose) {
    transport.close = closeTransport;
  }
  try {
    await client.connect(transport);
  } catch (err) {
    await closeTransport();
    throw err;
  }
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const dispatch = async (toolName: string, args: Record<string, unknown>): Promise<unknown> => {
    if (closed)
      throw new Error(
        `browxai-sdk: cannot call ${toolName}, the transport is closed. Create a new client.`,
      );
    const res = await client.callTool(
      { name: toolName, arguments: args },
      undefined,
      TOOL_OWNS_DEADLINE,
    );
    const content = Array.isArray(res?.content) ? (res.content as BrowxaiContentItem[]) : [];
    return unwrapResult(content);
  };

  const close = (): Promise<void> => {
    closed = true;
    closePromise ??= (async () => {
      await client.close().catch(() => undefined);
      await closeTransport();
    })();
    return closePromise;
  };

  return { dispatch, close };
}

// RFC 0004 P4 / D6 — self-register under the "stdio-child" mode. The factory maps
// the SDK options to this opener's argument shape EXACTLY as the old
// `case "stdio-child"` arm did (`{ command, args, env }`).
registerTransport("stdio-child", {
  open: (opts) =>
    openStdioChildTransport({ command: opts.command, args: opts.args, env: opts.env }),
});
