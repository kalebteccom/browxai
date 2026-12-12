// The MCP server one attached socket client talks to. Each connection to
// `browxai serve --socket` gets its own, and all of them route to the shared handler
// maps of one `createServer` result, so session state stays in the session registry.
//
// We deliberately do NOT use the high-level `McpServer.registerTool` with per-tool
// schemas: that path validates and strips arguments against the declared schema, and an
// empty schema dropped every argument (the `navigate`-hangs-forever bug). The low-level
// CallTool handler forwards raw arguments, exactly like the in-process transport
// (`src/sdk/transport-in-process.ts`). The per-tool handler does its own validation.

import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { NAME, VERSION, type createServer } from "../server.js";
import { isCompactProfile, type ToolProfile } from "../util/tool-profile.js";
import { listedTool } from "./serve-listing.js";

/** What a client connection needs from `createServer`'s result. */
export type ClientHandlers = Pick<
  Awaited<ReturnType<typeof createServer>>,
  "handlers" | "wireHandlers" | "isToolListed" | "registrations"
> & {
  readonly toolProfile?: ToolProfile;
  /** Subscribe to `tool_catalog` loads, so this client hears `tools/list_changed`. */
  readonly onToolListChanged?: (listener: () => void) => () => void;
};

/** A new MCP server for one client connection, not yet connected to a transport. */
export function createClientServer(browxai: ClientHandlers): McpServer {
  // `listChanged`: a `tool_catalog` load under the `core` or `agy-compact` profile adds
  // tools to the listing, and this server then sends `notifications/tools/list_changed`
  // to its client. A client behind `browxai bridge` also outlives the daemon, and the
  // bridge sends the same notice when it reconnects to a restarted one. The stdio
  // server declares the same, through the SDK's `McpServer`.
  const mcp = new McpServer(
    { name: NAME, version: VERSION },
    { capabilities: { tools: { listChanged: true } } },
  );
  // The full description, the input schema and the capability of each tool (see
  // `listedTool`). The schema is for the client to read: the call handler below does
  // not apply it.
  const listOpts =
    browxai.toolProfile !== undefined && isCompactProfile(browxai.toolProfile)
      ? { compact: true }
      : undefined;
  mcp.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Object.keys(browxai.handlers)
      .filter((name) => browxai.isToolListed(name))
      .map((name) => listedTool(name, browxai.registrations.get(name), listOpts)),
  }));
  mcp.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    // The wire form masks a thrown error's message for registered secrets, as the stdio
    // server does. `handlers` throws, so an error message would skip the mask. A plugin
    // tool has no wire entry and catches its own errors.
    // Own properties only: the maps are plain objects, so a bare lookup of `constructor`
    // or `valueOf` would find a function on the prototype and run it as a tool.
    const name = request.params.name;
    const handler = Object.hasOwn(browxai.wireHandlers, name)
      ? browxai.wireHandlers[name]
      : Object.hasOwn(browxai.handlers, name)
        ? browxai.handlers[name]
        : undefined;
    if (!handler) {
      return {
        isError: true,
        content: [{ type: "text", text: `browxai: unknown tool "${name}"` }],
      };
    }
    return await handler(request.params.arguments ?? {});
  });
  const unsubscribe = browxai.onToolListChanged?.(() => {
    void mcp.sendToolListChanged().catch(() => undefined);
  });
  mcp.onclose = () => unsubscribe?.();
  return mcp;
}
