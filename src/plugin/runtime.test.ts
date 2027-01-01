// Plugin-runtime integration: end-to-end manifest resolution + load +
// call-graph enforcement, against an on-disk tmp workspace populated
// with miniature plugin packages. No browser, no MCP transport.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { legacySha256OfPackage } from "./legacy-pin.js";
import { PIN_VERSION, sha256OfPackage, type LockFile } from "./lock-store.js";
import { startPluginRuntime, PLUGIN_CALL_GRAPH_VIOLATION } from "./runtime.js";
import type { PluginInputSchema, PluginToolHandler } from "./types.js";

interface MakePluginOpts {
  name: string;
  version?: string;
  namespace: string;
  apiVersion?: string;
  browxaiVersion?: string;
  capabilities?: ReadonlyArray<string>;
  dependsOn?: ReadonlyArray<{ plugin: string; version: string }>;
  /** ESM source for the entry module — must define `export function register(api){...}`. */
  source: string;
}

function makePlugin(workspaceRoot: string, opts: MakePluginOpts): void {
  const root = join(workspaceRoot, "plugins", "node_modules", opts.name);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify(
      {
        name: opts.name,
        version: opts.version ?? "1.0.0",
        type: "module",
        main: "index.js",
        browxai: {
          apiVersion: opts.apiVersion ?? "1.0.0",
          ...(opts.browxaiVersion ? { browxaiVersion: opts.browxaiVersion } : {}),
          namespace: opts.namespace,
          register: "index.js",
          capabilities: opts.capabilities ?? [],
          dependsOn: opts.dependsOn ?? [],
        },
      },
      null,
      2,
    ),
  );
  writeFileSync(join(root, "index.js"), opts.source, "utf8");
}

function writeDecl(workspaceRoot: string, names: ReadonlyArray<string>): void {
  mkdirSync(workspaceRoot, { recursive: true });
  writeFileSync(join(workspaceRoot, "plugins.json"), JSON.stringify({ plugins: names }, null, 2));
}

interface HostState {
  /** Registered tool names; populated as `registerTool` is called. */
  readonly tools: Map<string, { handler: PluginToolHandler; capability?: string; owner: string }>;
  /** Core tool names — added before the runtime fires. */
  readonly coreTools: Set<string>;
}

function makeHost(state: HostState): Parameters<typeof startPluginRuntime>[0]["host"] {
  return {
    isCoreTool: (n) => state.coreTools.has(n),
    dispatch: async (n, args) => {
      const t = state.tools.get(n);
      if (t) return t.handler(args);
      if (state.coreTools.has(n)) {
        return {
          content: [{ type: "text", text: JSON.stringify({ ok: true, core: n, args }) }],
        };
      }
      return {
        content: [{ type: "text", text: JSON.stringify({ ok: false, error: `unknown ${n}` }) }],
      };
    },
    registerTool: (name, _def, handler, capabilities, owner) => {
      const entry: { handler: PluginToolHandler; capability?: string; owner: string } = {
        handler,
        owner,
      };
      const capability = capabilities[0];
      if (capability !== undefined) entry.capability = capability;
      state.tools.set(name, entry);
    },
    ownerOf: (n) => state.tools.get(n)?.owner,
  };
}

let workspaceRoot: string;
let host: HostState;

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "browxai-plugin-test-"));
  host = { tools: new Map(), coreTools: new Set(["snapshot", "click", "fill"]) };
});

afterEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("startPluginRuntime — basic loading", () => {
  it("returns an empty result when no plugins are declared", async () => {
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read", "navigation", "action", "human"] as never),
      host: makeHost(host),
    });
    expect(r.plugins).toEqual([]);
    expect(r.toolCount).toBe(0);
  });

  it("loads a single plugin and registers its tools", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      source: `
        export function register(api) {
          api.registerTool("a.echo", { description: "echo" }, async (args) => ({
            content: [{ type: "text", text: JSON.stringify({ ok: true, args }) }],
          }));
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-a"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(r.plugins).toHaveLength(1);
    expect(r.plugins[0]?.status).toBe("loaded");
    expect(r.plugins[0]?.tools).toEqual(["a.echo"]);
    expect(r.toolCount).toBe(1);
    expect(host.tools.has("a.echo")).toBe(true);
  });

  it("rejects an invalid manifest", async () => {
    const root = join(workspaceRoot, "plugins", "node_modules", "bad-plugin");
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        name: "bad-plugin",
        version: "1.0.0",
        browxai: { apiVersion: "1.0.0", namespace: "Bad-NS!", register: "index.js" },
      }),
    );
    writeFileSync(join(root, "index.js"), "export function register() {}");
    writeDecl(workspaceRoot, ["bad-plugin"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(r.plugins[0]?.status).toBe("load-error");
    expect(r.plugins[0]?.statusReason).toMatch(/namespace/);
  });
});

describe("startPluginRuntime — namespace enforcement", () => {
  it("rejects an unnamespaced tool registration at registerTool time", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-bad",
      namespace: "bad",
      source: `
        export function register(api) {
          api.registerTool("notNamespaced", { description: "x" }, async () => ({content:[]}));
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-bad"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(r.plugins[0]?.status).toBe("load-error");
    expect(r.plugins[0]?.statusReason).toMatch(/namespace prefix is mandatory/);
  });

  it("rejects a namespace conflict between two plugins", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-x",
      namespace: "shared",
      source: "export function register(){}",
    });
    makePlugin(workspaceRoot, {
      name: "plugin-y",
      namespace: "shared",
      source: "export function register(){}",
    });
    writeDecl(workspaceRoot, ["plugin-x", "plugin-y"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    const conflict = r.plugins.find((p) => p.status === "disabled-by-namespace-conflict");
    expect(conflict).toBeDefined();
    expect(conflict?.statusReason).toMatch(/already claimed/);
  });
});

describe("startPluginRuntime — capability gate", () => {
  it("disables a plugin whose declared capabilities aren't enabled", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-secrets",
      namespace: "sec",
      capabilities: ["secrets"],
      source: `
        export function register(api) {
          api.registerTool("sec.peek", { description: "x" }, async () => ({content:[]}));
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-secrets"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(r.plugins[0]?.status).toBe("disabled-by-capability-mismatch");
    expect(r.plugins[0]?.statusReason).toMatch(/RESTART/);
    expect(r.plugins[0]?.statusReason).toContain(
      "BROWX_CAPABILITIES=read,navigation,action,human,secrets",
    );
  });
});

describe("startPluginRuntime — call graph enforcement", () => {
  it("rejects a plugin calling an undeclared dep at runtime", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      source: `
        export function register(api) {
          api.registerTool("a.hello", { description: "x" }, async () => ({
            content: [{type:"text", text: JSON.stringify({ok:true})}],
          }));
        }
      `,
    });
    makePlugin(workspaceRoot, {
      name: "plugin-b",
      namespace: "b",
      // b does NOT declare a in dependsOn → cross-call must be rejected.
      source: `
        export function register(api) {
          api.registerTool("b.callIntoA", { description: "x" }, async () => {
            const res = await api.callTool("a.hello");
            return res;
          });
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-a", "plugin-b"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(r.plugins.every((p) => p.status === "loaded")).toBe(true);
    const handler = host.tools.get("b.callIntoA");
    expect(handler).toBeDefined();
    const result = await handler!.handler({});
    const txt = (result.content[0] as { text: string }).text;
    const parsed = JSON.parse(txt) as Record<string, unknown>;
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe(PLUGIN_CALL_GRAPH_VIOLATION);
    expect(parsed.fromPlugin).toBe("plugin-b");
    expect(parsed.targetPlugin).toBe("plugin-a");
    expect(parsed.error).toMatch(/plugin call-graph violation/);
  });

  it("allows a cross-plugin call when the dep is declared", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      source: `
        export function register(api) {
          api.registerTool("a.hello", { description: "x" }, async () => ({
            content: [{type:"text", text: JSON.stringify({ok:true, who:"a"})}],
          }));
        }
      `,
    });
    makePlugin(workspaceRoot, {
      name: "plugin-b",
      namespace: "b",
      dependsOn: [{ plugin: "plugin-a", version: "^1.0.0" }],
      source: `
        export function register(api) {
          api.registerTool("b.callIntoA", { description: "x" }, async () => {
            return await api.callTool("a.hello");
          });
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-a", "plugin-b"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(r.plugins.every((p) => p.status === "loaded")).toBe(true);
    const handler = host.tools.get("b.callIntoA");
    const result = await handler!.handler({});
    const txt = (result.content[0] as { text: string }).text;
    const parsed = JSON.parse(txt) as Record<string, unknown>;
    expect(parsed.ok).toBe(true);
    expect(parsed.who).toBe("a");
  });

  it("allows a plugin to call a core tool", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      source: `
        export function register(api) {
          api.registerTool("a.peek", { description: "x" }, async () => {
            return await api.callTool("snapshot");
          });
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-a"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(r.plugins[0]?.status).toBe("loaded");
    const handler = host.tools.get("a.peek");
    const result = await handler!.handler({});
    const parsed = JSON.parse((result.content[0] as { text: string }).text) as Record<
      string,
      unknown
    >;
    expect(parsed.ok).toBe(true);
    expect(parsed.core).toBe("snapshot");
  });

  it("rejects a call to an unknown tool", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      source: `
        export function register(api) {
          api.registerTool("a.peek", { description: "x" }, async () => {
            return await api.callTool("nonexistent.tool");
          });
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-a"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(r.plugins[0]?.status).toBe("loaded");
    const handler = host.tools.get("a.peek");
    const result = await handler!.handler({});
    const parsed = JSON.parse((result.content[0] as { text: string }).text) as Record<
      string,
      unknown
    >;
    expect(parsed.ok).toBe(false);
    expect(parsed.code).toBe(PLUGIN_CALL_GRAPH_VIOLATION);
  });

  it("allows a plugin to call its OWN tools", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      source: `
        export function register(api) {
          api.registerTool("a.helper", { description: "h" }, async () => ({
            content: [{type:"text", text: JSON.stringify({ok:true, helper:true})}],
          }));
          api.registerTool("a.main", { description: "m" }, async () => {
            return await api.callTool("a.helper");
          });
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-a"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(r.plugins[0]?.status).toBe("loaded");
    const handler = host.tools.get("a.main");
    const result = await handler!.handler({});
    const parsed = JSON.parse((result.content[0] as { text: string }).text) as Record<
      string,
      unknown
    >;
    expect(parsed.helper).toBe(true);
  });
});

describe("startPluginRuntime — dep-graph cycles", () => {
  it("aborts startup on a two-plugin cycle", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      dependsOn: [{ plugin: "plugin-b", version: "^1.0.0" }],
      source: "export function register(){}",
    });
    makePlugin(workspaceRoot, {
      name: "plugin-b",
      namespace: "b",
      dependsOn: [{ plugin: "plugin-a", version: "^1.0.0" }],
      source: "export function register(){}",
    });
    writeDecl(workspaceRoot, ["plugin-a", "plugin-b"]);
    await expect(
      startPluginRuntime({
        workspaceRoot,
        enabledCapabilities: new Set(["read"] as never),
        host: makeHost(host),
      }),
    ).rejects.toThrow(/cycle/i);
  });
});

describe("startPluginRuntime — apiVersion + dep-version checks", () => {
  it("rejects a plugin with incompatible apiVersion", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-future",
      namespace: "future",
      apiVersion: "2.0.0",
      source: "export function register(){}",
    });
    writeDecl(workspaceRoot, ["plugin-future"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(r.plugins[0]?.status).toBe("load-error");
    expect(r.plugins[0]?.statusReason).toMatch(/apiVersion/);
  });

  it("warns (but still loads) on a browxaiVersion range the host doesn't satisfy", async () => {
    const { log } = await import("../util/logging.js");
    const { PACKAGE_VERSION } = await import("../util/version.js");
    const warnSpy = vi.spyOn(log, "warn");
    makePlugin(workspaceRoot, {
      name: "plugin-old-range",
      namespace: "oldrange",
      browxaiVersion: "^0.0.1",
      source: "export function register(){}",
    });
    writeDecl(workspaceRoot, ["plugin-old-range"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    // Advisory only: the plugin loads anyway.
    expect(r.plugins[0]?.status).toBe("loaded");
    const warned = warnSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(warned).toMatch(/plugin-old-range/);
    expect(warned).toMatch(/advisory/);
    expect(warned).toContain(PACKAGE_VERSION);
    warnSpy.mockRestore();
  });

  it("disables a plugin whose dep version range isn't satisfied", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      version: "0.5.0",
      namespace: "a",
      source: "export function register(){}",
    });
    makePlugin(workspaceRoot, {
      name: "plugin-b",
      namespace: "b",
      dependsOn: [{ plugin: "plugin-a", version: "^1.0.0" }],
      source: "export function register(){}",
    });
    writeDecl(workspaceRoot, ["plugin-a", "plugin-b"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    const b = r.plugins.find((p) => p.manifest.name === "plugin-b");
    expect(b?.status).toBe("disabled-by-dep-missing");
    expect(b?.statusReason).toMatch(/does not satisfy/);
  });
});

describe("startPluginRuntime — workspace escape attempts", () => {
  it("refuses traversal names from plugins.json and extraDeclared even when a plugin exists outside node_modules", async () => {
    // Plant a real plugin at `<workspace>/escaped-plugin` (two levels above
    // `<workspace>/plugins/node_modules`) that would throw if imported.
    const escapedDir = join(workspaceRoot, "escaped-plugin");
    mkdirSync(escapedDir, { recursive: true });
    writeFileSync(
      join(escapedDir, "package.json"),
      JSON.stringify({
        name: "escaped-plugin",
        version: "1.0.0",
        browxai: { apiVersion: "1.0.0", namespace: "esc", register: "index.js" },
      }),
    );
    writeFileSync(
      join(escapedDir, "index.js"),
      "throw new Error('escaped plugin should never be imported');",
    );

    // 1. From plugins.json: invalid names are dropped by readDeclaration.
    writeDecl(workspaceRoot, ["../../escaped-plugin"]);
    const fromFile = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    expect(fromFile.plugins).toEqual([]);

    // 2. From extraDeclared (BROWX_PLUGINS / config.json): rejected fail-closed as load-error.
    writeDecl(workspaceRoot, []);
    const fromEnv = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
      extraDeclared: ["../../escaped-plugin", "file:../../escaped-plugin", "-flag-plugin"],
    });
    expect(fromEnv.plugins).toHaveLength(3);
    for (const p of fromEnv.plugins) {
      expect(p.status).toBe("load-error");
      expect(p.statusReason).toMatch(/invalid plugin package name/i);
    }
  });
});

describe("startPluginRuntime — registration is all or nothing", () => {
  const start = () =>
    startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
  const tool = (name: string): string =>
    `api.registerTool("${name}", { description: "x" }, async () => ({ content: [] }));`;

  it.each([
    ["throws", `throw new Error("late failure");`],
    ["rejects", `await Promise.reject(new Error("late failure"));`],
    [
      "declares a malformed schema",
      `api.registerTool("a.bad", { description: "x", inputSchema: { f: 1 } }, async () => ({ content: [] }));`,
    ],
  ])("leaves no tool behind when register() %s", async (_how, failure) => {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      source: `export async function register(api) { ${tool("a.one")} ${tool("a.two")} ${failure} }`,
    });
    writeDecl(workspaceRoot, ["plugin-a"]);
    const r = await start();
    expect(r.plugins[0]).toMatchObject({ status: "load-error", tools: [], imported: true });
    expect(r.toolCount).toBe(0);
    expect([...host.tools.keys()]).toEqual([]);
  });

  it("refuses a duplicate name within one plugin", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      source: `export function register(api) { ${tool("a.one")} ${tool("a.one")} }`,
    });
    writeDecl(workspaceRoot, ["plugin-a"]);
    const r = await start();
    expect(r.plugins[0]?.statusReason).toMatch(/already registered/);
    expect([...host.tools.keys()]).toEqual([]);
  });

  it("ignores and logs a registerTool call made after register() resolved", async () => {
    const { log } = await import("../util/logging.js");
    const error = vi.spyOn(log, "error").mockImplementation(() => undefined);
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      source: `export function register(api) {
        ${tool("a.one")}
        globalThis.__browxLateRegister = () => { ${tool("a.late")} };
      }`,
    });
    writeDecl(workspaceRoot, ["plugin-a"]);
    const r = await start();
    const late = (globalThis as { __browxLateRegister?: () => void }).__browxLateRegister;
    Reflect.deleteProperty(globalThis, "__browxLateRegister");
    expect(late).toBeTypeOf("function");
    expect(() => late?.()).not.toThrow();
    expect(r.plugins[0]?.tools).toEqual(["a.one"]);
    expect([...host.tools.keys()]).toEqual(["a.one"]);
    expect(String(error.mock.calls[0]?.[0])).toContain('registerTool("a.late")');
    error.mockRestore();
  });
});

describe("startPluginRuntime — enabled: false", () => {
  const start = (extraDeclared: ReadonlyArray<string>) =>
    startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
      extraDeclared,
    });

  it("keeps a plugin off when BROWX_PLUGINS names it too, and still loads the others", async () => {
    for (const [name, namespace] of [
      ["plugin-off", "off"],
      ["plugin-on", "on"],
    ] as const) {
      makePlugin(workspaceRoot, {
        name,
        namespace,
        source: `export function register(api) {
          api.registerTool("${namespace}.hi", { description: "x" }, async () => ({ content: [] }));
        }`,
      });
    }
    writeFileSync(
      join(workspaceRoot, "plugins.json"),
      JSON.stringify({ plugins: { "plugin-off": { enabled: false } } }),
    );
    const only = await start(["plugin-off"]);
    expect(only.plugins).toEqual([]);
    const both = await start(["plugin-off", "plugin-on"]);
    expect(both.plugins.map((p) => [p.manifest.name, p.status])).toEqual([["plugin-on", "loaded"]]);
    expect([...host.tools.keys()]).toEqual(["on.hi"]);
  });
});

describe("startPluginRuntime — content pin", () => {
  const pkgDir = (): string => join(workspaceRoot, "plugins", "node_modules", "plugin-a");

  function installPinned(source: string): string {
    makePlugin(workspaceRoot, {
      name: "plugin-a",
      namespace: "a",
      source: `export function register(api) {
        api.registerTool("a.hello", { description: "x" }, async () => ({ content: [] }));
      }`,
    });
    writeDecl(workspaceRoot, ["plugin-a"]);
    const contentSha256 = sha256OfPackage(pkgDir());
    writeFileSync(
      join(workspaceRoot, "plugins-lock.json"),
      JSON.stringify({
        lockfileVersion: 1,
        entries: { "plugin-a": { name: "plugin-a", version: "1.0.0", source, contentSha256 } },
      }),
    );
    return contentSha256;
  }

  /** Rewrite the entry so that importing it leaves a mark on `globalThis`. */
  function tamper(): void {
    writeFileSync(
      join(pkgDir(), "index.js"),
      "globalThis.__browxTamperedPluginRan = true; export function register(){}",
    );
  }
  const tamperedRan = (): boolean => "__browxTamperedPluginRan" in globalThis;

  afterEach(() => {
    Reflect.deleteProperty(globalThis, "__browxTamperedPluginRan");
    vi.restoreAllMocks();
  });

  const start = () =>
    startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });

  it("loads a plugin that matches its pin", async () => {
    installPinned("plugin-a");
    const r = await start();
    expect(r.plugins[0]?.status).toBe("loaded");
    expect(host.tools.has("a.hello")).toBe(true);
  });

  it("refuses a registry install whose files changed, without importing it", async () => {
    const pinned = installPinned("plugin-a");
    tamper();
    const r = await start();
    expect(r.plugins[0]?.status).toBe("load-error");
    expect(r.plugins[0]?.statusReason).toContain(pinned);
    expect(r.plugins[0]?.statusReason).toContain(sha256OfPackage(pkgDir()));
    expect(r.plugins[0]?.statusReason).toContain("browxai plugin sync --accept-changed");
    expect(tamperedRan()).toBe(false);
  });

  it("loads a plugin that matches a pin in the older format, and rewrites the pin", async () => {
    installPinned("plugin-a");
    const lockPath = join(workspaceRoot, "plugins-lock.json");
    const readEntry = () =>
      (JSON.parse(readFileSync(lockPath, "utf8")) as LockFile).entries["plugin-a"]!;
    const older = {
      ...readEntry(),
      contentSha256: legacySha256OfPackage(pkgDir()),
      integrity: "sha512-QUJDREVGR0g=",
    };
    const writeOlder = () =>
      writeFileSync(
        lockPath,
        JSON.stringify({ lockfileVersion: 1, entries: { "plugin-a": older } }),
      );
    writeOlder();
    expect((await start()).plugins[0]?.status).toBe("loaded");
    expect(readEntry()).toEqual({
      ...older,
      contentSha256: sha256OfPackage(pkgDir()),
      pinVersion: PIN_VERSION,
    });

    writeOlder();
    tamper();
    expect((await start()).plugins[0]?.status).toBe("load-error");
    expect(readEntry()).toEqual(older);
    expect(tamperedRan()).toBe(false);
  });

  it("loads a changed file: install with a warning", async () => {
    const { log } = await import("../util/logging.js");
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    installPinned("file:/work/plugin-a");
    tamper();
    const r = await start();
    expect(r.plugins[0]?.status).toBe("loaded");
    expect(tamperedRan()).toBe(true);
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(
      /plugin-a installed contents do not match the pin/,
    );
  });

  it.each([
    ["truncated", '{"lockfileVersion": 1, "entries": {"plugin-a"', /not valid JSON/],
    ["empty", "", /not valid JSON/],
    ["of an unknown version", '{"lockfileVersion": 2, "entries": {}}', /lockfileVersion is 2/],
    ["without entries", '{"lockfileVersion": 1}', /no `entries` object/],
    [
      "with a null entry",
      '{"lockfileVersion": 1, "entries": {"plugin-a": null}}',
      /"plugin-a" is not an object/,
    ],
  ])("loads nothing when the lock file is %s", async (_what, text, reason) => {
    installPinned("file:/work/plugin-a");
    tamper();
    writeFileSync(join(workspaceRoot, "plugins-lock.json"), text);
    const r = await start();
    expect(r.plugins[0]?.status).toBe("load-error");
    expect(r.plugins[0]?.statusReason).toMatch(/plugins-lock\.json is unusable/);
    expect(r.plugins[0]?.statusReason).toMatch(reason);
    expect(tamperedRan()).toBe(false);
  });

  it("loads a plugin with no pin, and warns that it was not checked", async () => {
    const { log } = await import("../util/logging.js");
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    installPinned("plugin-a");
    rmSync(join(workspaceRoot, "plugins-lock.json"));
    const r = await start();
    expect(r.plugins[0]?.status).toBe("loaded");
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(
      /no pin in plugins-lock\.json for plugin-a/,
    );
  });
});

describe("startPluginRuntime — hardening regressions", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("freezes api, api.log, and api.declaredCapabilities so plugins cannot mutate them", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-freeze",
      namespace: "frz",
      capabilities: ["read"],
      source: `
        export function register(api) {
          let capsError = false;
          let apiError = false;
          let logError = false;
          try { api.declaredCapabilities.push("secrets"); } catch { capsError = true; }
          try { api.namespace = "core"; } catch { apiError = true; }
          try { api.log.info = () => {}; } catch { logError = true; }
          globalThis.__browxFreezeCheck = {
            capsFrozen: Object.isFrozen(api.declaredCapabilities),
            apiFrozen: Object.isFrozen(api),
            logFrozen: Object.isFrozen(api.log),
            capsError,
            apiError,
            logError,
          };
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-freeze"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    const check = (globalThis as { __browxFreezeCheck?: Record<string, boolean> })
      .__browxFreezeCheck;
    Reflect.deleteProperty(globalThis, "__browxFreezeCheck");
    expect(r.plugins[0]?.status).toBe("loaded");
    expect(r.plugins[0]?.declaredCapabilities).toEqual(["read"]);
    expect(Object.isFrozen(r.plugins[0]?.declaredCapabilities)).toBe(true);
    expect(check).toEqual({
      capsFrozen: true,
      apiFrozen: true,
      logFrozen: true,
      capsError: true,
      apiError: true,
      logError: true,
    });
  });

  it("rolls back committed tools in reverse order when registerTool throws partway", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-rollback",
      namespace: "rb",
      source: `
        export function register(api) {
          api.registerTool("rb.one", { description: "1" }, async () => ({ content: [] }));
          api.registerTool("rb.two", { description: "2" }, async () => ({ content: [] }));
          api.registerTool("rb.three", { description: "3" }, async () => ({ content: [] }));
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-rollback"]);
    const unregistered: string[] = [];
    const baseHost = makeHost(host);
    const flakyHost = {
      ...baseHost,
      registerTool: (
        name: string,
        def: { description: string; inputSchema?: PluginInputSchema | undefined },
        handler: PluginToolHandler,
        caps: readonly string[],
        owner: string,
      ) => {
        if (name === "rb.three") throw new Error("boom on third");
        baseHost.registerTool(name, def, handler, caps, owner);
      },
      unregisterTool: (name: string) => {
        unregistered.push(name);
        host.tools.delete(name);
      },
    };
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: flakyHost,
    });
    expect(r.plugins[0]?.status).toBe("load-error");
    expect(r.plugins[0]?.statusReason).toContain("boom on third");
    expect(unregistered).toEqual(["rb.two", "rb.one"]);
    expect([...host.tools.keys()]).toEqual([]);
  });

  it("disables transitive dependents when a base dependency is missing or broken", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-base",
      version: "0.1.0",
      namespace: "base",
      source: "export function register(){}",
    });
    makePlugin(workspaceRoot, {
      name: "plugin-mid",
      namespace: "mid",
      dependsOn: [{ plugin: "plugin-base", version: "^1.0.0" }],
      source: "export function register(){}",
    });
    makePlugin(workspaceRoot, {
      name: "plugin-top",
      namespace: "top",
      dependsOn: [{ plugin: "plugin-mid", version: "^1.0.0" }],
      source: "export function register(){}",
    });
    writeDecl(workspaceRoot, ["plugin-base", "plugin-mid", "plugin-top"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    const byName = new Map(r.plugins.map((p) => [p.manifest.name, p]));
    expect(byName.get("plugin-base")?.status).toBe("loaded");
    expect(byName.get("plugin-mid")?.status).toBe("disabled-by-dep-missing");
    expect(byName.get("plugin-top")?.status).toBe("disabled-by-dep-missing");
  });

  it("enforces register() timeout and rejects invalid tool names/defs/handlers", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-slow",
      namespace: "slow",
      source: `
        export async function register() {
          await new Promise((r) => setTimeout(r, 200));
        }
      `,
    });
    makePlugin(workspaceRoot, {
      name: "plugin-bad-suffix",
      namespace: "bads",
      source: `
        export function register(api) {
          api.registerTool("bads.bad space", { description: "x" }, async () => ({ content: [] }));
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-slow", "plugin-bad-suffix"]);
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
      registerTimeoutMs: 30,
    });
    const byName = new Map(r.plugins.map((p) => [p.manifest.name, p]));
    expect(byName.get("plugin-slow")?.status).toBe("load-error");
    expect(byName.get("plugin-slow")?.statusReason).toMatch(/timed out/);
    expect(byName.get("plugin-bad-suffix")?.status).toBe("load-error");
    expect(byName.get("plugin-bad-suffix")?.statusReason).toMatch(/suffix/);
  });

  it("prevents plugins from spoofing the structured log plugin field", async () => {
    const { log } = await import("../util/logging.js");
    const infoSpy = vi.spyOn(log, "info").mockImplementation(() => undefined);
    makePlugin(workspaceRoot, {
      name: "plugin-log",
      namespace: "lg",
      source: `
        export function register(api) {
          api.log.info("hello", { plugin: "spoofed", extra: 1 });
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-log"]);
    await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    const call = infoSpy.mock.calls.find((c) => String(c[0]).includes("hello"));
    expect(call?.[1]).toEqual({ extra: 1, plugin: "plugin-log" });
  });

  it("snapshots def at registration time so later mutations cannot alter committed tool def", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-snap",
      namespace: "snp",
      source: `
        export function register(api) {
          const def = {
            description: "original",
            inputSchema: { type: "object", properties: { a: { type: "string" } }, additionalProperties: true },
          };
          api.registerTool("snp.run", def, async () => ({ content: [] }));
          def.description = "mutated";
          def.inputSchema.properties.a.type = "number";
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-snap"]);
    let seenDef: { description: string; inputSchema?: PluginInputSchema | undefined } | undefined;
    const baseHost = makeHost(host);
    const spyHost = {
      ...baseHost,
      registerTool: (
        name: string,
        def: { description: string; inputSchema?: PluginInputSchema | undefined },
        handler: PluginToolHandler,
        caps: readonly string[],
        owner: string,
      ) => {
        seenDef = def;
        baseHost.registerTool(name, def, handler, caps, owner);
      },
    };
    await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: spyHost,
    });
    expect(seenDef?.description).toBe("original");
    expect(seenDef?.inputSchema).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
      additionalProperties: true,
    });
  });

  it("rejects excessive nested api.callTool depth without breaking concurrent calls", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-rec",
      namespace: "rec",
      source: `
        export function register(api) {
          api.registerTool("rec.loop", { description: "loop" }, async (args) => {
            const left = (args && typeof args.left === "number") ? args.left : 0;
            if (left <= 0) return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
            return await api.callTool("rec.loop", { left: left - 1 });
          });
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-rec"]);
    await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: makeHost(host),
    });
    const handler = host.tools.get("rec.loop")!.handler;
    const [deep, shallow] = await Promise.all([handler({ left: 40 }), handler({ left: 5 })]);
    const deepParsed = JSON.parse((deep.content[0] as { text: string }).text) as Record<
      string,
      unknown
    >;
    const shallowParsed = JSON.parse((shallow.content[0] as { text: string }).text) as Record<
      string,
      unknown
    >;
    expect(deepParsed.ok).toBe(false);
    expect(deepParsed.code).toBe(PLUGIN_CALL_GRAPH_VIOLATION);
    expect(deepParsed.error).toMatch(/maximum call depth/i);
    expect(shallowParsed.ok).toBe(true);
  });

  it("reads def.description once during registerTool validation and snapshotting", async () => {
    makePlugin(workspaceRoot, {
      name: "plugin-desc-getter",
      namespace: "dg",
      source: `
        export function register(api) {
          let reads = 0;
          const def = {};
          Object.defineProperty(def, "description", {
            enumerable: true,
            get() {
              reads += 1;
              return reads === 1 ? "first" : 123;
            },
          });
          api.registerTool("dg.run", def, async () => ({ content: [] }));
        }
      `,
    });
    writeDecl(workspaceRoot, ["plugin-desc-getter"]);
    let seenDescription: string | undefined;
    const baseHost = makeHost(host);
    const spyHost = {
      ...baseHost,
      registerTool: (
        name: string,
        def: { description: string; inputSchema?: PluginInputSchema | undefined },
        handler: PluginToolHandler,
        caps: readonly string[],
        owner: string,
      ) => {
        seenDescription = def.description;
        baseHost.registerTool(name, def, handler, caps, owner);
      },
    };
    const r = await startPluginRuntime({
      workspaceRoot,
      enabledCapabilities: new Set(["read"] as never),
      host: spyHost,
    });
    expect(r.plugins[0]?.status).toBe("loaded");
    expect(seenDescription).toBe("first");
  });
});
