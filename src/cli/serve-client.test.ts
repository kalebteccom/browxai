// The daemon's per-connection MCP server, driven by a real MCP client over an in-memory
// pair. The listing carries each tool's full description and input schema, and that
// schema is for the client to read: an argument it does not name still reaches the handler.

import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ToolRegistration, ToolResponse } from "../tools/host.js";
import { trimToolListing } from "../transport/listing-trim.js";
import { isProfileToolEntry } from "../util/tool-compact.js";
import { connectClientServer, createClientServer, type ClientHandlers } from "./serve-client.js";
import { CAPABILITY_META_KEY, LOADED_META_KEY } from "./serve-listing.js";

/** The tool names in a `tools/list` result message. */
const toolsOf = (message: unknown): string[] =>
  ((message as { result: { tools: Array<{ name: string }> } }).result.tools ?? []).map(
    (t) => t.name,
  );

const DESCRIPTION = "Echo the arguments back. Used to see what reached the handler.";

async function connected(listed: (name: string) => boolean = () => true) {
  const seen: unknown[] = [];
  const echo = (args: unknown): Promise<ToolResponse> => {
    seen.push(args);
    return Promise.resolve({ content: [{ type: "text", text: JSON.stringify(args) }] });
  };
  const registrations = new Map<string, ToolRegistration>([
    [
      "probe_echo",
      {
        description: DESCRIPTION,
        capability: "read",
        inputSchema: { named: z.string().describe("The one argument the schema names.") },
      },
    ],
  ]);
  const handlers = {
    handlers: { probe_echo: echo, "example.echo": echo },
    wireHandlers: { probe_echo: echo },
    isToolListed: listed,
    registrations,
  } as unknown as ClientHandlers;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await createClientServer(handlers).connect(serverSide);
  const client = new Client({ name: "serve-client-test", version: "0.0.0" });
  await client.connect(clientSide);
  return { client, seen };
}

describe("the daemon's tools/list", () => {
  it("declares tools.listChanged, so a client behind the bridge accepts the bridge's notice", async () => {
    const { client } = await connected();
    expect(client.getServerCapabilities()).toEqual({ tools: { listChanged: true } });
    await client.close();
  });

  it("lists a tool with its full description, its input schema and its capability", async () => {
    const { client } = await connected();
    const { tools } = await client.listTools();
    const probe = tools.find((t) => t.name === "probe_echo");
    expect(probe?.description).toBe(DESCRIPTION);
    expect(probe?.inputSchema.type).toBe("object");
    expect(probe?.inputSchema.properties).toHaveProperty("named");
    expect(probe?.inputSchema.required).toEqual(["named"]);
    expect(probe?._meta?.[CAPABILITY_META_KEY]).toBe("read");
    await client.close();
  });

  it("lists a plugin tool with a fixed line and an open schema", async () => {
    const { client } = await connected();
    const { tools } = await client.listTools();
    const plugin = tools.find((t) => t.name === "example.echo");
    expect(plugin?.description).toBe("A plugin tool.");
    expect(plugin?.inputSchema).toEqual({ type: "object", additionalProperties: true });
    expect(plugin?._meta?.[CAPABILITY_META_KEY]).toBe("plugin");
    await client.close();
  });

  it("leaves out a tool the listing filter drops, and still runs it by name", async () => {
    const { client, seen } = await connected((name) => name !== "probe_echo");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["example.echo"]);
    await client.callTool({ name: "probe_echo", arguments: { named: "x" } });
    expect(seen).toEqual([{ named: "x" }]);
    await client.close();
  });
});

describe("the daemon's tools/call", () => {
  it("passes an argument the listed schema does not name through to the handler", async () => {
    const { client, seen } = await connected();
    await client.listTools();
    const args = { named: "x", extra: { nested: [1, 2] }, session: "s1" };
    const res = await client.callTool({ name: "probe_echo", arguments: args });
    expect(seen).toEqual([args]);
    expect(JSON.parse((res.content as Array<{ text: string }>)[0]!.text)).toEqual(args);
    await client.close();
  });

  it("passes arguments that do not satisfy the listed schema, for the handler to judge", async () => {
    const { client, seen } = await connected();
    await client.listTools();
    await client.callTool({ name: "probe_echo", arguments: { named: 42 } });
    expect(seen).toEqual([{ named: 42 }]);
    await client.close();
  });

  it("answers an unknown tool, and a name found only on the prototype, with an error result", async () => {
    const { client, seen } = await connected();
    for (const name of ["no_such_tool", "constructor"]) {
      const res = await client.callTool({ name, arguments: {} });
      expect(res.isError, name).toBe(true);
    }
    expect(seen).toEqual([]);
    await client.close();
  });
});

/** A stand-in for the listing's load side: names a load added, and its listeners. */
function fakeLoads(loadedNames: string[] = []) {
  const listeners = new Set<() => void>();
  return {
    listeners,
    toolLoads: {
      isLoaded: (name: string) => loadedNames.includes(name),
      onChange: (listener: () => void) => {
        listeners.add(listener);
        return () => void listeners.delete(listener);
      },
    },
  };
}

const emptyHandlers = (toolLoads: ReturnType<typeof fakeLoads>["toolLoads"]) =>
  ({
    handlers: {},
    wireHandlers: {},
    isToolListed: () => true,
    registrations: new Map(),
    toolLoads,
  }) as unknown as ClientHandlers;

describe("the daemon's list-changed notice", () => {
  it("sends tools/list_changed to each connected client on a load, and stops once it closes", async () => {
    const { listeners, toolLoads } = fakeLoads();
    const handlers = emptyHandlers(toolLoads);
    const clients = await Promise.all(
      [0, 1].map(async () => {
        const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
        await connectClientServer(createClientServer(handlers), handlers, serverSide);
        const client = new Client({ name: "serve-client-test", version: "0.0.0" });
        let heard = 0;
        client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
          heard += 1;
        });
        await client.connect(clientSide);
        return { client, heard: () => heard };
      }),
    );
    expect(listeners.size).toBe(2);
    for (const listener of [...listeners]) listener();
    await vi.waitFor(() => {
      for (const c of clients) expect(c.heard()).toBe(1);
    });
    await clients[0]?.client.close();
    await vi.waitFor(() => expect(listeners.size).toBe(1));
    await clients[1]?.client.close();
  });

  it("subscribes only once connected: a server that never connects leaves no listener", async () => {
    const { listeners, toolLoads } = fakeLoads();
    const handlers = emptyHandlers(toolLoads);
    createClientServer(handlers);
    expect(listeners.size).toBe(0);
    const [, serverSide] = InMemoryTransport.createLinkedPair();
    serverSide.start = () => Promise.reject(new Error("socket gone"));
    await expect(
      connectClientServer(createClientServer(handlers), handlers, serverSide),
    ).rejects.toThrow(/socket gone/);
    expect(listeners.size).toBe(0);
  });

  it("leaves no listener when the transport closed before the subscription", async () => {
    const { listeners, toolLoads } = fakeLoads();
    const handlers = emptyHandlers(toolLoads);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    // Close the pair as soon as the server side starts, before connect resolves.
    const start = serverSide.start.bind(serverSide);
    serverSide.start = async () => {
      await start();
      await clientSide.close();
    };
    await connectClientServer(createClientServer(handlers), handlers, serverSide);
    expect(listeners.size).toBe(0);
  });

  it("returns an unsubscribe the caller can run when it fails after connecting", async () => {
    const { listeners, toolLoads } = fakeLoads();
    const handlers = emptyHandlers(toolLoads);
    const [, serverSide] = InMemoryTransport.createLinkedPair();
    const unsubscribe = await connectClientServer(
      createClientServer(handlers),
      handlers,
      serverSide,
    );
    expect(listeners.size).toBe(1);
    unsubscribe();
    expect(listeners.size).toBe(0);
  });
});

describe("loaded tools in the daemon's listing", () => {
  it("marks a loaded tool in _meta, and a bridge core projection keeps it", async () => {
    const { toolLoads } = fakeLoads(["probe_echo"]);
    const registrations = new Map<string, ToolRegistration>([
      ["probe_echo", { description: DESCRIPTION, capability: "read" }],
      ["probe_other", { description: DESCRIPTION, capability: "read" }],
    ]);
    const handlers = {
      handlers: { probe_echo: () => undefined, probe_other: () => undefined },
      wireHandlers: {},
      isToolListed: () => true,
      registrations,
      toolLoads,
    } as unknown as ClientHandlers;
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await connectClientServer(createClientServer(handlers), handlers, serverSide);
    const client = new Client({ name: "serve-client-test", version: "0.0.0" });
    await client.connect(clientSide);
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(byName.get("probe_echo")?._meta?.[LOADED_META_KEY]).toBe(true);
    expect(byName.get("probe_other")?._meta).not.toHaveProperty(LOADED_META_KEY);
    // `browxai bridge --tool-profile core` filters the daemon's listing with this predicate.
    const projected = toolsOf(
      trimToolListing({ jsonrpc: "2.0" as const, id: 1, result: { tools } }, (_name, tool) =>
        isProfileToolEntry(tool, "core"),
      ),
    );
    expect(projected).toContain("probe_echo");
    expect(projected).not.toContain("probe_other");
    await client.close();
  });
});
