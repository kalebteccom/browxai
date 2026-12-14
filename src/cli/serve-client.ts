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
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
} from "@modelcontextprotocol/sdk/types.js";
import { NAME, VERSION, type createServer } from "../server.js";
import type { ToolListing } from "../util/tool-list.js";
import { isCompactProfile, type ToolProfile } from "../util/tool-profile.js";
import { listedTool } from "./serve-listing.js";

/** What a client connection needs from `createServer`'s result. */
export type ClientHandlers = Pick<
  Awaited<ReturnType<typeof createServer>>,
  "handlers" | "wireHandlers" | "isToolListed" | "registrations"
> & {
  readonly toolProfile?: ToolProfile;
  /** `tool_catalog` loads. A loaded tool is marked in its `_meta`, so a `browxai bridge`
   *  profile projection keeps it, and each load sends this client `tools/list_changed`. */
  readonly toolLoads?: Pick<ToolListing, "isLoaded" | "onChange">;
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
      .map((name) =>
        listedTool(name, browxai.registrations.get(name), {
          ...listOpts,
          loaded: browxai.toolLoads?.isLoaded(name) === true,
        }),
      ),
  }));
  mcp.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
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
    // The request's signal aborts on `notifications/cancelled` (a `browxai bridge`
    // passes the client's cancel on), so a pending `await_human` ends with it.
    return await handler(request.params.arguments ?? {}, { signal: extra.signal });
  });
  return mcp;
}

/** Connect `mcp` to `transport`, then subscribe it to `tool_catalog` loads so its
 *  client hears `tools/list_changed`. It subscribes only once the connection is up,
 *  and unsubscribes when the connection closes, so a socket that dies early leaves no
 *  listener behind. Returns the unsubscribe, for a caller that fails after this. */
export async function connectClientServer(
  mcp: McpServer,
  browxai: Pick<ClientHandlers, "toolLoads">,
  transport: Transport,
): Promise<() => void> {
  await mcp.connect(transport);
  let off: (() => void) | undefined;
  const unsubscribe = (): void => {
    off?.();
    off = undefined;
  };
  mcp.onclose = unsubscribe;
  off = browxai.toolLoads?.onChange(() => {
    void mcp.sendToolListChanged().catch(() => undefined);
  });
  // The transport may have closed between `connect` and here, and then `onclose` has
  // already run.
  if (mcp.transport === undefined) unsubscribe();
  return unsubscribe;
}
