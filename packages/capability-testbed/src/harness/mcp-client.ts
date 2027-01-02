import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { BrowxaiResult, ListingClient } from "./types.js";

/** Walk up from this module to the workspace root, identified by the
 *  `pnpm-workspace.yaml` marker. Anchored on `import.meta.url` rather than
 *  `process.cwd()` so the harness resolves the same root no matter where it is
 *  invoked from. cap: 10 levels — the repo is nowhere near that deep. */
function findRepoRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let level = 0; level < 10; level += 1) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = resolve(dir, "..");
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error("could not locate the browxai workspace root (no pnpm-workspace.yaml found)");
}

const repoRoot = findRepoRoot();

interface CreateMcpClientOptions {
  readonly workspace: string;
  readonly capabilities: readonly string[];
  readonly headless: boolean;
  /** Server default engine, so the sessions an exercise opens itself use it too. */
  readonly engine: string;
}

/** BROWX_CHANNEL passes through: on a machine without Google Chrome a session
 *  with no channel is refused, and BROWX_CHANNEL=chromium is the opt-in. */
function isInheritedBrowxKey(key: string): boolean {
  return key.startsWith("BROWX_") && key !== "BROWX_CHANNEL";
}

/** Drop the operator's BROWX_* settings from `env`, all but the channel. */
export function stripBrowxEnv(env: NodeJS.ProcessEnv = process.env): void {
  for (const key of Object.keys(env)) {
    if (isInheritedBrowxKey(key)) delete env[key];
  }
}

export function cleanChildEnv(
  opts: CreateMcpClientOptions,
  parent: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(parent)) {
    if (isInheritedBrowxKey(key) || value === undefined) continue;
    env[key] = value;
  }
  env.BROWX_WORKSPACE = opts.workspace;
  env.BROWX_CAPABILITIES = opts.capabilities.join(",");
  env.BROWX_HEADLESS = opts.headless ? "1" : "0";
  env.BROWX_ENGINE = opts.engine;
  // The harness covers every tool, so it lists every tool too, whatever the default is.
  env.BROWX_TOOL_LIST = "all";
  return env;
}

function textData(content: unknown): unknown | undefined {
  if (!Array.isArray(content)) return undefined;
  const first = content[0];
  if (
    typeof first !== "object" ||
    first === null ||
    !("type" in first) ||
    first.type !== "text" ||
    !("text" in first) ||
    typeof first.text !== "string"
  ) {
    return undefined;
  }

  try {
    return JSON.parse(first.text) as unknown;
  } catch {
    return undefined;
  }
}

export async function createMcpClient(
  opts: CreateMcpClientOptions,
): Promise<ListingClient> {
  const cliPath = join(repoRoot, "dist", "cli.js");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath],
    env: cleanChildEnv(opts),
    stderr: "ignore",
  });
  const mcp = new McpClient({ name: "capability-testbed", version: "0.0.0" });
  await mcp.connect(transport);
  let closed = false;

  async function callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<BrowxaiResult> {
    if (closed) throw new Error(`capability-testbed MCP client is closed (tool=${name})`);
    const result = await mcp.callTool({ name, arguments: args });
    const content = result.content;
    const isError = typeof result.isError === "boolean" ? result.isError : undefined;
    return {
      content,
      data: textData(content),
      isError,
    };
  }

  async function listTools(): Promise<string[]> {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await mcp.listTools(cursor === undefined ? {} : { cursor });
      names.push(...page.tools.map((tool) => tool.name));
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return names;
  }

  return {
    callTool,
    listTools,
    open_session: (args) => callTool("open_session", args),
    close_session: (args) => callTool("close_session", args),
    close_sessions: (args) => callTool("close_sessions", args),
    list_sessions: (args) => callTool("list_sessions", args),
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      try {
        await mcp.close();
      } finally {
        await transport.close().catch(() => undefined);
      }
    },
  };
}
