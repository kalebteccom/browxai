// The plugin tool wrapper: the capability gate checks every capability the
// plugin declared, and arguments are parsed with the declared schema on every
// caller, the direct ones (`batch`, `api.callTool`, the SDK) included.
//
// The plugin runtime itself skips a plugin whose declared capabilities are not
// all on, so the second-capability refusal is reached here by calling the host's
// `registerTool` hook directly from a stubbed runtime.

import { describe, expect, it, vi, afterEach } from "vitest";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ToolHost, ToolResponse } from "./host.js";
import type { RuntimeStartOptions } from "../plugin/host-hooks.js";
import type { PluginRecord } from "../plugin/types.js";
import { log } from "../util/logging.js";
import { SecretRegistry } from "../util/secrets.js";
import { resolveCapabilities, type Capability } from "../util/capabilities.js";
import { createToolListing, type ToolListing } from "../util/tool-list.js";
import "./tool-metadata.js";

type Handler = (args: unknown) => Promise<ToolResponse>;

const seen: unknown[] = [];
let customStart:
  | ((opts: RuntimeStartOptions) => Promise<{ plugins: PluginRecord[]; toolCount: number }>)
  | undefined;

afterEach(() => {
  customStart = undefined;
  vi.restoreAllMocks();
});

vi.mock("../plugin/runtime.js", () => ({
  startPluginRuntime: async (opts: RuntimeStartOptions) => {
    if (customStart) return customStart(opts);
    const echo = async (args: unknown) => {
      seen.push(args);
      return { content: [{ type: "text" as const, text: JSON.stringify(args ?? null) }] };
    };
    opts.host.registerTool(
      "two.echo",
      { description: "e", inputSchema: {} },
      echo,
      ["read", "eval"],
      "two",
    );
    opts.host.registerTool(
      "one.echo",
      {
        description: "e",
        inputSchema: {
          type: "object",
          properties: { n: { type: "integer", minimum: 1 } },
          required: ["n"],
        },
      },
      echo,
      ["read"],
      "one",
    );
    opts.host.registerTool(
      "one.loose",
      { description: "e", inputSchema: { type: "object", additionalProperties: true } },
      echo,
      ["read"],
      "one",
    );
    return { plugins: [], toolCount: 3 };
  },
}));

const { wirePluginRuntime } = await import("./plugin-runtime.js");

async function wire(listing?: ToolListing): Promise<Record<string, Handler>> {
  vi.spyOn(log, "info").mockImplementation(() => undefined);
  vi.spyOn(log, "warn").mockImplementation(() => undefined);
  const toolHandlers: Record<string, Handler> = {};
  const host = {
    register: vi.fn(),
    gateCheck: () => null,
    caps: { enabled: new Set(["read", "navigation", "action", "human"]) },
    workspace: { root: "/nonexistent" },
    resolvedConfig: { plugins: [] },
    registry: { list: () => [] },
    toolHandlers,
    z,
  } as unknown as ToolHost;
  await wirePluginRuntime(host, {
    server: new McpServer({ name: "gate-test", version: "0.0.0" }),
    noteMetrics: () => undefined,
    noteDiagnostics: () => undefined,
    ...(listing ? { listing } : {}),
  });
  return toolHandlers;
}

const bodyOf = (r: ToolResponse) =>
  JSON.parse((r.content[0] as { text: string }).text) as Record<string, unknown>;

describe("plugin tool wrapper", () => {
  it("refuses when the second declared capability is off", async () => {
    seen.length = 0;
    const h = await wire();
    const body = bodyOf(await h["two.echo"]!({}));
    expect(body.ok).toBe(false);
    expect(body.requiredCapability).toBe("eval");
    expect(seen).toEqual([]);
  });

  it("refuses arguments that do not match the declared schema, before the handler", async () => {
    seen.length = 0;
    const h = await wire();
    for (const args of [{}, { n: "1" }, { n: 0 }, { n: 1.5 }]) {
      const body = bodyOf(await h["one.echo"]!(args));
      expect(body.ok, JSON.stringify(args)).toBe(false);
      expect(String(body.error)).toMatch(/^one\.echo: the arguments do not match/);
    }
    expect(seen).toEqual([]);
  });

  it("drops undeclared keys, as the MCP wire does", async () => {
    seen.length = 0;
    const h = await wire();
    expect(bodyOf(await h["one.echo"]!({ n: 2, extra: "x" }))).toEqual({ n: 2 });
  });

  it("keeps undeclared keys when the declaration sets additionalProperties", async () => {
    const h = await wire();
    expect(bodyOf(await h["one.loose"]!({ kind: "box", w: 3 }))).toEqual({ kind: "box", w: 3 });
  });
});

describe("plugin tool listing", () => {
  it("tells the listing every declared capability, so a tool with its second one off is not runnable", async () => {
    const listing = createToolListing(
      "enabled",
      resolveCapabilities({ BROWX_CAPABILITIES: "read,navigation,action,human" }),
      "core",
    );
    await wire(listing);
    expect(listing.isRunnable("one.echo")).toBe(true);
    expect(listing.isRunnable("two.echo")).toBe(false);
    expect(listing.isListed("two.echo")).toBe(false);
    expect(() => listing.load(["two.echo"])).toThrow(/two\.echo/);
  });
});

describe("plugin runtime hardening", () => {
  it("catches and masks non-ZodError and null-prototype throws from custom .refine()", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "s3cr3t-tok" });
    customStart = async (opts) => {
      opts.host.registerTool(
        "ref.secret",
        {
          description: "refine throws secret",
          inputSchema: {
            v: z.string().refine(() => {
              throw new Error("bad s3cr3t-tok");
            }),
          },
        },
        async () => ({ content: [{ type: "text", text: "ok" }] }),
        ["read"],
        "ref",
      );
      opts.host.registerTool(
        "ref.null",
        {
          description: "refine throws null proto",
          inputSchema: {
            v: z.string().refine(() => {
              throw Object.create(null);
            }),
          },
        },
        async () => ({ content: [{ type: "text", text: "ok" }] }),
        ["read"],
        "ref",
      );
      opts.host.registerTool(
        "ref.zoderr",
        {
          description: "refine fails with secret message",
          inputSchema: {
            v: z.string().refine(() => false, { message: "rejected s3cr3t-tok" }),
          },
        },
        async () => ({ content: [{ type: "text", text: "ok" }] }),
        ["read"],
        "ref",
      );
      return { plugins: [], toolCount: 3 };
    };
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const toolHandlers: Record<string, Handler> = {};
    const host = {
      register: vi.fn(),
      gateCheck: () => null,
      caps: { enabled: new Set(["read", "secrets"]) },
      workspace: { root: "/nonexistent" },
      resolvedConfig: { plugins: [] },
      registry: { peek: () => undefined, list: () => [{ secrets }] },
      toolHandlers,
      z,
    } as unknown as ToolHost;
    await wirePluginRuntime(host, {
      server: new McpServer({ name: "refine-test", version: "0.0.0" }),
      noteMetrics: () => undefined,
      noteDiagnostics: () => undefined,
    });

    const r1 = bodyOf(await toolHandlers["ref.secret"]!({ v: "x" }));
    expect(r1.ok).toBe(false);
    expect(String(r1.error)).toContain("<TOKEN>");
    expect(String(r1.error)).not.toContain("s3cr3t-tok");

    const r2 = bodyOf(await toolHandlers["ref.null"]!({ v: "x" }));
    expect(r2.ok).toBe(false);
    expect(String(r2.error)).toContain("[unstringifiable error]");

    const r3 = bodyOf(await toolHandlers["ref.zoderr"]!({ v: "x" }));
    expect(r3.ok).toBe(false);
    expect(String(r3.error)).toContain("<TOKEN>");
    expect(String(r3.error)).not.toContain("s3cr3t-tok");
  });

  it("passes inputSchema: {} to McpServer.registerTool when inputSchema is omitted", async () => {
    const server = new McpServer({ name: "noschema-test", version: "0.0.0" });
    const spy = vi.spyOn(server, "registerTool");
    customStart = async (opts) => {
      opts.host.registerTool(
        "ns.bare",
        { description: "omits schema" },
        async (args) => ({ content: [{ type: "text", text: JSON.stringify(args) }] }),
        ["read"],
        "ns",
      );
      return { plugins: [], toolCount: 1 };
    };
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const toolHandlers: Record<string, Handler> = {};
    const host = {
      register: vi.fn(),
      gateCheck: () => null,
      caps: { enabled: new Set(["read"]) },
      workspace: { root: "/nonexistent" },
      resolvedConfig: { plugins: [] },
      registry: { peek: () => undefined, list: () => [] },
      toolHandlers,
      z,
    } as unknown as ToolHost;
    await wirePluginRuntime(host, {
      server,
      noteMetrics: () => undefined,
      noteDiagnostics: () => undefined,
    });
    expect(spy).toHaveBeenCalledTimes(1);
    const config = spy.mock.calls[0]![1] as { inputSchema?: unknown };
    expect(config.inputSchema).toEqual({});
    expect(bodyOf(await toolHandlers["ns.bare"]!({ extra: 1 }))).toEqual({});
  });

  it("enforces await_human hold using parsed args and reports metrics/diagnostics on refusals", async () => {
    const handler = vi.fn(async () => ({ content: [{ type: "text" as const, text: "{}" }] }));
    customStart = async (opts) => {
      opts.host.registerTool(
        "act.ping",
        { description: "no session field", inputSchema: {} },
        handler,
        ["action"],
        "act",
      );
      opts.host.registerTool(
        "eval.blocked",
        { description: "blocked by cap", inputSchema: {} },
        handler,
        ["eval"],
        "ev",
      );
      return { plugins: [], toolCount: 2 };
    };
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    const metrics: Array<{ name: string; args: unknown }> = [];
    const diags: Array<{ name: string; args: unknown }> = [];
    const toolHandlers: Record<string, Handler> = {};
    const host = {
      register: vi.fn(),
      gateCheck: () => null,
      caps: { enabled: new Set(["read", "action"]) },
      workspace: { root: "/nonexistent" },
      resolvedConfig: { plugins: [] },
      registry: {
        peek: (id: string) =>
          id === "default" ? { id: "default", humanPending: [{ kind: "login" }] } : undefined,
        list: () => [],
      },
      toolHandlers,
      z,
    } as unknown as ToolHost;
    await wirePluginRuntime(host, {
      server: new McpServer({ name: "hold-test", version: "0.0.0" }),
      noteMetrics: (name, args) => {
        metrics.push({ name, args });
      },
      noteDiagnostics: (name, args) => {
        diags.push({ name, args });
      },
    });

    const refused = bodyOf(await toolHandlers["act.ping"]!({ session: "other" }));
    expect(refused.ok).toBe(false);
    expect(String(refused.error)).toContain("human-prompt-pending");
    expect(handler).not.toHaveBeenCalled();
    expect(metrics[0]).toEqual({ name: "act.ping", args: {} });
    expect(diags[0]).toEqual({ name: "act.ping", args: {} });

    const denied = bodyOf(await toolHandlers["eval.blocked"]!({ a: 1 }));
    expect(denied.ok).toBe(false);
    expect(denied.requiredCapability).toBe("eval");
    expect(metrics[1]).toEqual({ name: "eval.blocked", args: { a: 1 } });
    expect(diags[1]).toEqual({ name: "eval.blocked", args: { a: 1 } });

    // Throwing noteMetrics / noteDiagnostics must not reject completed/refused calls.
    const toolHandlers2: Record<string, Handler> = {};
    customStart = async (opts) => {
      opts.host.registerTool(
        "act.ok",
        { description: "ok", inputSchema: {} },
        async () => ({ content: [{ type: "text", text: '{"ok":true}' }] }),
        ["read"],
        "act",
      );
      return { plugins: [], toolCount: 1 };
    };
    await wirePluginRuntime(
      { ...host, toolHandlers: toolHandlers2 },
      {
        server: new McpServer({ name: "throw-hooks", version: "0.0.0" }),
        noteMetrics: () => {
          throw new Error("metrics boom");
        },
        noteDiagnostics: () => {
          throw Object.create(null);
        },
      },
    );
    expect(bodyOf(await toolHandlers2["act.ok"]!({}))).toEqual({ ok: true });
    const warned = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(warned).toContain("noteMetrics failed for act.ok: metrics boom");
    expect(warned).toContain("noteDiagnostics failed for act.ok: [unstringifiable error]");
  });

  it("unregisters a plugin tool from the server and the host, and no other tool", async () => {
    const server = new McpServer({ name: "unregister-test", version: "0.0.0" });
    const echo = async () => ({ content: [{ type: "text" as const, text: "{}" }] });
    let ownerAfter: string | undefined = "unset";
    customStart = async (opts) => {
      const { host: h } = opts;
      h.registerTool("rb.one", { description: "1" }, echo, ["read"], "rb");
      h.registerTool("rb.two", { description: "2" }, echo, ["read"], "rb");
      h.unregisterTool!("rb.one");
      h.unregisterTool!("core_tool");
      h.unregisterTool!("rb.unknown");
      ownerAfter = h.ownerOf("rb.one");
      // The name is free again, on the MCP server too.
      h.registerTool("rb.one", { description: "again" }, echo, ["read"], "rb");
      h.unregisterTool!("rb.one");
      return { plugins: [], toolCount: 1 };
    };
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const listing = createToolListing(
      "enabled",
      resolveCapabilities({ BROWX_CAPABILITIES: "read" }),
      "core",
    );
    const core = async () => ({ content: [] });
    const toolHandlers: Record<string, Handler> = { core_tool: core };
    const host = {
      register: vi.fn(),
      gateCheck: () => null,
      caps: { enabled: new Set(["read"]) },
      workspace: { root: "/nonexistent" },
      resolvedConfig: { plugins: [] },
      registry: { peek: () => undefined, list: () => [] },
      toolHandlers,
      z,
    } as unknown as ToolHost;
    await wirePluginRuntime(host, {
      server,
      noteMetrics: () => undefined,
      noteDiagnostics: () => undefined,
      listing,
    });
    expect(ownerAfter).toBeUndefined();
    expect(listing.isListed("rb.one")).toBe(false);
    expect(listing.isListed("rb.two")).toBe(true);
    expect(Object.keys(toolHandlers).sort()).toEqual(["core_tool", "rb.two"]);
    expect(toolHandlers.core_tool).toBe(core);
    const onServer = (server as unknown as { _registeredTools: Record<string, unknown> })
      ._registeredTools;
    expect(Object.keys(onServer)).toEqual(["rb.two"]);
  });

  it("leaves zero dirty state when server.registerTool throws", async () => {
    const server = new McpServer({ name: "atomic-test", version: "0.0.0" });
    vi.spyOn(server, "registerTool").mockImplementationOnce(() => {
      throw new Error("sdk boom");
    });
    const notePluginTool = vi.fn();
    let ownerAfter: string | undefined = "sentinel";
    let caught: unknown;
    customStart = async (opts) => {
      try {
        opts.host.registerTool(
          "fail.tool",
          { description: "will fail", inputSchema: {} },
          async () => ({ content: [] }),
          ["read"],
          "fail-plugin",
        );
      } catch (e) {
        caught = e;
      }
      ownerAfter = opts.host.ownerOf("fail.tool");
      return { plugins: [], toolCount: 0 };
    };
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const toolHandlers: Record<string, Handler> = {};
    const host = {
      register: vi.fn(),
      gateCheck: () => null,
      caps: { enabled: new Set(["read"]) },
      workspace: { root: "/nonexistent" },
      resolvedConfig: { plugins: [] },
      registry: { peek: () => undefined, list: () => [] },
      toolHandlers,
      z,
    } as unknown as ToolHost;
    await wirePluginRuntime(host, {
      server,
      noteMetrics: () => undefined,
      noteDiagnostics: () => undefined,
      listing: { notePluginTool, forgetPluginTool: vi.fn() },
    });
    expect(caught).toBeInstanceOf(Error);
    expect(Object.hasOwn(toolHandlers, "fail.tool")).toBe(false);
    expect(ownerAfter).toBeUndefined();
    expect(notePluginTool).not.toHaveBeenCalled();
  });

  it("rejects invalid/colliding/reserved registerTool calls and incompatible zod fields", async () => {
    const errors: Array<[string, string]> = [];
    customStart = async (opts) => {
      const ok = async () => ({ content: [{ type: "text" as const, text: "{}" }] });
      const check = (label: string, fn: () => void) => {
        try {
          fn();
        } catch (e) {
          errors.push([label, e instanceof Error ? e.message : String(e)]);
        }
      };
      opts.host.registerTool("dup.tool", { description: "first" }, ok, ["read"], "p");
      check("core", () =>
        opts.host.registerTool("core_tool", { description: "x" }, ok, ["read"], "p"),
      );
      check("plugins_list", () =>
        opts.host.registerTool("plugins_list", { description: "x" }, ok, ["read"], "p"),
      );
      check("plugins_info", () =>
        opts.host.registerTool("plugins_info", { description: "x" }, ok, ["read"], "p"),
      );
      check("duplicate", () =>
        opts.host.registerTool("dup.tool", { description: "x" }, ok, ["read"], "p"),
      );
      check("__proto__", () =>
        opts.host.registerTool("__proto__", { description: "x" }, ok, ["read"], "p"),
      );
      check("constructor", () =>
        opts.host.registerTool("constructor", { description: "x" }, ok, ["read"], "p"),
      );
      check("prototype", () =>
        opts.host.registerTool("prototype", { description: "x" }, ok, ["read"], "p"),
      );
      check("empty-name", () =>
        opts.host.registerTool("", { description: "x" }, ok, ["read"], "p"),
      );
      check("bad-desc", () =>
        opts.host.registerTool(
          "bad.desc",
          { description: 123 as unknown as string },
          ok,
          ["read"],
          "p",
        ),
      );
      check("bad-handler", () =>
        opts.host.registerTool("bad.fn", { description: "x" }, "nope" as never, ["read"], "p"),
      );
      check("bad-caps", () =>
        opts.host.registerTool(
          "bad.caps",
          { description: "x" },
          ok,
          ["read", 42 as unknown as string],
          "p",
        ),
      );
      check("sparse-caps", () =>
        // eslint-disable-next-line no-sparse-arrays
        opts.host.registerTool("bad.sparse", { description: "x" }, ok, [, "eval"] as string[], "p"),
      );
      check("empty-cap", () =>
        opts.host.registerTool("bad.emptycap", { description: "x" }, ok, [""], "p"),
      );
      check("empty-owner", () =>
        opts.host.registerTool("bad.owner", { description: "x" }, ok, ["read"], ""),
      );
      check("nonstring-owner", () =>
        opts.host.registerTool(
          "bad.owner2",
          { description: "x" },
          ok,
          ["read"],
          123 as unknown as string,
        ),
      );
      check("incompatible-zod", () =>
        opts.host.registerTool(
          "bad.zod",
          {
            description: "x",
            inputSchema: { a: { _def: { typeName: "ZodString" } } as unknown as z.ZodTypeAny },
          },
          ok,
          ["read"],
          "p",
        ),
      );
      return { plugins: [], toolCount: 1 };
    };
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const toolHandlers: Record<string, Handler> = {
      core_tool: async () => ({ content: [{ type: "text", text: "{}" }] }),
    };
    const host = {
      register: vi.fn(),
      gateCheck: () => null,
      caps: { enabled: new Set(["read"]) },
      workspace: { root: "/nonexistent" },
      resolvedConfig: { plugins: [] },
      registry: { peek: () => undefined, list: () => [] },
      toolHandlers,
      z,
    } as unknown as ToolHost;
    await wirePluginRuntime(host, {
      server: new McpServer({ name: "validate-test", version: "0.0.0" }),
      noteMetrics: () => undefined,
      noteDiagnostics: () => undefined,
    });
    const labels = errors.map(([l]) => l);
    expect(labels).toEqual([
      "core",
      "plugins_list",
      "plugins_info",
      "duplicate",
      "__proto__",
      "constructor",
      "prototype",
      "empty-name",
      "bad-desc",
      "bad-handler",
      "bad-caps",
      "sparse-caps",
      "empty-cap",
      "empty-owner",
      "nonstring-owner",
      "incompatible-zod",
    ]);
    expect(errors.find(([l]) => l === "incompatible-zod")![1]).toMatch(
      /not compatible with host zod/,
    );
  });

  it("keeps host.dispatch prototype-safe and validates res.content is an array", async () => {
    const results: Record<string, unknown> = {};
    customStart = async (opts) => {
      for (const name of ["constructor", "toString", "__proto__", "broken_core"]) {
        results[name] = await opts.host.dispatch(name, {});
      }
      return { plugins: [], toolCount: 0 };
    };
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const toolHandlers: Record<string, Handler> = {
      broken_core: async () => ({ content: "not-an-array" }) as unknown as ToolResponse,
    };
    const host = {
      register: vi.fn(),
      gateCheck: () => null,
      caps: { enabled: new Set(["read"]) },
      workspace: { root: "/nonexistent" },
      resolvedConfig: { plugins: [] },
      registry: { peek: () => undefined, list: () => [] },
      toolHandlers,
      z,
    } as unknown as ToolHost;
    await wirePluginRuntime(host, {
      server: new McpServer({ name: "dispatch-test", version: "0.0.0" }),
      noteMetrics: () => undefined,
      noteDiagnostics: () => undefined,
    });
    for (const name of ["constructor", "toString", "__proto__"]) {
      const body = bodyOf(results[name] as ToolResponse);
      expect(body.ok, name).toBe(false);
      expect(String(body.error), name).toContain(`unknown tool "${name}"`);
    }
    const broken = bodyOf(results.broken_core as ToolResponse);
    expect(broken.ok).toBe(false);
    expect(String(broken.error)).toContain("invalid response");
  });

  it("defensively copies and freezes capabilities so caller mutation cannot weaken the gate", async () => {
    const capsArray = ["read", "eval"];
    const noted: Array<readonly Capability[]> = [];
    customStart = async (opts) => {
      opts.host.registerTool(
        "mut.tool",
        { description: "mutated caps", inputSchema: {} },
        async () => ({ content: [{ type: "text", text: '{"ok":true}' }] }),
        capsArray,
        "mut",
      );
      capsArray.length = 0;
      return { plugins: [], toolCount: 1 };
    };
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const toolHandlers: Record<string, Handler> = {};
    const host = {
      register: vi.fn(),
      gateCheck: () => null,
      caps: { enabled: new Set(["read"]) },
      workspace: { root: "/nonexistent" },
      resolvedConfig: { plugins: [] },
      registry: { peek: () => undefined, list: () => [] },
      toolHandlers,
      z,
    } as unknown as ToolHost;
    await wirePluginRuntime(host, {
      server: new McpServer({ name: "caps-copy-test", version: "0.0.0" }),
      noteMetrics: () => undefined,
      noteDiagnostics: () => undefined,
      listing: {
        notePluginTool: (_name, caps) => {
          noted.push(caps);
        },
        forgetPluginTool: () => undefined,
      },
    });
    const body = bodyOf(await toolHandlers["mut.tool"]!({}));
    expect(body.ok).toBe(false);
    expect(body.requiredCapability).toBe("eval");
    expect(Object.isFrozen(noted[0])).toBe(true);
    expect(noted[0]).toEqual(["read", "eval"]);
  });

  it("sanitizes control chars in non-loaded plugin status warnings", async () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    customStart = async () => ({
      plugins: [
        {
          manifest: {
            name: "bad\r\nplugin",
            version: "1.0.0",
            path: "/tmp/p",
            entryPath: "/tmp/p/index.js",
            trust: "community",
            browxai: {
              apiVersion: "1.0.0",
              namespace: "bad",
              register: "index.js",
              capabilities: [],
              dependsOn: [],
            },
          },
          status: "load-error",
          statusReason: "boom\r\nFAKE\x1b[31m",
          tools: [],
          transitiveDeps: [],
          declaredCapabilities: [],
          declaredAt: "plugins.json",
        } as unknown as PluginRecord,
      ],
      toolCount: 0,
    });
    const host = {
      register: vi.fn(),
      gateCheck: () => null,
      caps: { enabled: new Set(["read"]) },
      workspace: { root: "/nonexistent" },
      resolvedConfig: { plugins: [] },
      registry: { peek: () => undefined, list: () => [] },
      toolHandlers: {},
      z,
    } as unknown as ToolHost;
    await wirePluginRuntime(host, {
      server: new McpServer({ name: "warn-test", version: "0.0.0" }),
      noteMetrics: () => undefined,
      noteDiagnostics: () => undefined,
    });
    const msg = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(msg).toContain("bad plugin status=load-error: boom FAKE [31m");
    expect(msg).not.toContain("\x1b");
    expect(msg).not.toContain("bad\r\n");
  });

  it("rejects null args, truncates oversized parse errors, and reads response getters once", async () => {
    let contentReads = 0;
    let textReads = 0;
    let dataReads = 0;
    let mimeReads = 0;
    customStart = async (opts) => {
      opts.host.registerTool(
        "arg.null",
        { description: "null test", inputSchema: {} },
        async () => ({ content: [{ type: "text", text: '{"ok":true}' }] }),
        ["read"],
        "arg",
      );
      opts.host.registerTool(
        "arg.huge",
        {
          description: "huge error test",
          inputSchema: {
            v: z.string().refine(() => false, { message: "x".repeat(9_000) }),
          },
        },
        async () => ({ content: [{ type: "text", text: "{}" }] }),
        ["read"],
        "arg",
      );
      opts.host.registerTool(
        "get.text",
        { description: "single read text", inputSchema: {} },
        async () => {
          const item = {};
          Object.defineProperty(item, "type", { value: "text" });
          Object.defineProperty(item, "text", {
            get() {
              textReads++;
              return textReads === 1 ? "first" : "mutated";
            },
          });
          const res = {};
          Object.defineProperty(res, "content", {
            get() {
              contentReads++;
              return [item];
            },
          });
          return res as unknown as ToolResponse;
        },
        ["read"],
        "get",
      );
      opts.host.registerTool(
        "get.image",
        { description: "single read image", inputSchema: {} },
        async () => {
          const item = {};
          Object.defineProperty(item, "type", { value: "image" });
          Object.defineProperty(item, "data", {
            get() {
              dataReads++;
              return dataReads === 1 ? "abc" : "changed";
            },
          });
          Object.defineProperty(item, "mimeType", {
            get() {
              mimeReads++;
              return mimeReads === 1 ? "image/png" : "image/jpeg";
            },
          });
          return { content: [item] } as unknown as ToolResponse;
        },
        ["read"],
        "get",
      );
      return { plugins: [], toolCount: 4 };
    };
    vi.spyOn(log, "info").mockImplementation(() => undefined);
    vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const toolHandlers: Record<string, Handler> = {};
    const host = {
      register: vi.fn(),
      gateCheck: () => null,
      caps: { enabled: new Set(["read"]) },
      workspace: { root: "/nonexistent" },
      resolvedConfig: { plugins: [] },
      registry: { peek: () => undefined, list: () => [] },
      toolHandlers,
      z,
    } as unknown as ToolHost;
    await wirePluginRuntime(host, {
      server: new McpServer({ name: "polish-test", version: "0.0.0" }),
      noteMetrics: () => undefined,
      noteDiagnostics: () => undefined,
    });

    const nullRes = bodyOf(await toolHandlers["arg.null"]!(null));
    expect(nullRes.ok).toBe(false);
    expect(String(nullRes.error)).toContain("arg.null: the arguments do not match");

    const hugeRes = bodyOf(await toolHandlers["arg.huge"]!({ v: "a" }));
    expect(hugeRes.ok).toBe(false);
    expect(String(hugeRes.error)).toContain("\n… [truncated]");
    expect(String(hugeRes.error).length).toBeLessThan(8_400);

    const textRes = await toolHandlers["get.text"]!({});
    expect(textRes.content).toEqual([{ type: "text", text: "first" }]);
    expect(contentReads).toBe(1);
    expect(textReads).toBe(1);

    const imageRes = await toolHandlers["get.image"]!({});
    expect(imageRes.content).toEqual([{ type: "image", data: "abc", mimeType: "image/png" }]);
    expect(dataReads).toBe(1);
    expect(mimeReads).toBe(1);
  });
});
