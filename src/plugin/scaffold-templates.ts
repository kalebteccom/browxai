// File contents for `browxai plugin init`. Pure string builders: nothing here
// touches the filesystem, the network or a package manager. Every value that
// reaches a template (package name, namespace) has already passed
// `planScaffold`'s validation, and each one lands in a JSON or a string literal
// through `JSON.stringify`, so a template never splices raw input into code.
//
// The generated TypeScript is written to be prettier-clean at the repo's print
// width, so a plugin author who runs a formatter sees no churn.

/** Lowest host version the generated plugin declares as tested against. */
export const SCAFFOLD_BROWXAI_RANGE = ">=0.14.0";
/** The plugin-runtime contract version the generated manifest codes against. */
export const SCAFFOLD_API_VERSION = "1.0.0";
/** The tool every scaffolded plugin registers, under its namespace. */
export const SCAFFOLD_TOOL = "greet";

export interface ScaffoldValues {
  /** Validated npm package name, scope included. */
  readonly name: string;
  /** Validated manifest namespace. */
  readonly namespace: string;
}

const lines = (...rows: string[]): string => rows.join("\n") + "\n";

/** `my_plugin` becomes `MyPlugin`: the stem of the SDK schema interface name. */
export function pascalCase(namespace: string): string {
  return namespace
    .split("_")
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
}

export function packageJson(v: ScaffoldValues): string {
  const pkg = {
    name: v.name,
    version: "0.1.0",
    description: `A browxai plugin that adds the ${v.namespace}.${SCAFFOLD_TOOL} tool.`,
    type: "module",
    keywords: ["browxai", "browxai-plugin", "mcp"],
    main: "dist/index.js",
    types: "dist/index.d.ts",
    exports: {
      ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
      "./schema": { types: "./schema.d.ts" },
      "./package.json": "./package.json",
    },
    files: ["dist", "schema.d.ts", "README.md", "CHANGELOG.md"],
    scripts: {
      build: "tsc -p tsconfig.json",
      typecheck: "tsc -p tsconfig.json --noEmit",
      test: "vitest run",
      prepublishOnly: "tsc -p tsconfig.json",
    },
    browxai: {
      apiVersion: SCAFFOLD_API_VERSION,
      browxaiVersion: SCAFFOLD_BROWXAI_RANGE,
      namespace: v.namespace,
      register: "dist/index.js",
      capabilities: [],
      dependsOn: [],
    },
    engines: { node: ">=22" },
    peerDependencies: { browxai: SCAFFOLD_BROWXAI_RANGE },
    peerDependenciesMeta: { browxai: { optional: true } },
    devDependencies: { typescript: "^5.5.0", vitest: "^4.1.12" },
  };
  return JSON.stringify(pkg, null, 2) + "\n";
}

export function tsconfigJson(): string {
  return lines(
    "{",
    '  "compilerOptions": {',
    '    "target": "ES2022",',
    '    "lib": ["ES2022"],',
    '    "module": "NodeNext",',
    '    "moduleResolution": "NodeNext",',
    '    "strict": true,',
    '    "declaration": true,',
    '    "declarationMap": false,',
    '    "sourceMap": false,',
    '    "esModuleInterop": true,',
    '    "skipLibCheck": true,',
    '    "forceConsistentCasingInFileNames": true,',
    '    "noUncheckedIndexedAccess": true,',
    '    "outDir": "dist",',
    '    "rootDir": "src"',
    "  },",
    '  "include": ["src"],',
    '  "exclude": ["src/**/*.test.ts", "src/**/*.spec.ts"]',
    "}",
  );
}

export function indexTs(v: ScaffoldValues): string {
  return lines(
    `// ${v.name}: a browxai plugin.`,
    "//",
    "// The runtime imports this module once, when the server starts, and calls",
    "// `register(api)`. Every tool name must start with the manifest namespace",
    `// (${JSON.stringify(v.namespace)} in package.json), or \`registerTool\` throws.`,
    "//",
    "// `PluginApi` is declared here so the plugin imports nothing from the host.",
    "",
    "/* eslint-disable @typescript-eslint/no-explicit-any */",
    "",
    "interface ToolResponse {",
    "  readonly content: ReadonlyArray<",
    '    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }',
    "  >;",
    "}",
    "",
    "interface PluginApi {",
    "  readonly namespace: string;",
    "  readonly declaredCapabilities: ReadonlyArray<string>;",
    "  registerTool(",
    "    name: string,",
    "    def: { description: string; inputSchema?: Record<string, any> | undefined },",
    "    handler: (args: unknown) => Promise<ToolResponse>,",
    "  ): void;",
    "  callTool(name: string, args?: Record<string, unknown>): Promise<ToolResponse>;",
    "  log: {",
    "    info(msg: string, meta?: Record<string, unknown>): void;",
    "    warn(msg: string, meta?: Record<string, unknown>): void;",
    "    error(msg: string, meta?: Record<string, unknown>): void;",
    "  };",
    "}",
    "",
    "const json = (obj: unknown): ToolResponse => ({",
    '  content: [{ type: "text", text: JSON.stringify(obj, null, 2) }],',
    "});",
    "",
    "// Handlers are plain functions so tests can call them without a server.",
    "export const handlers = {",
    "  greet: (args: unknown): Promise<ToolResponse> => {",
    "    const a = (args ?? {}) as { name?: unknown };",
    '    const who = typeof a.name === "string" && a.name.length > 0 ? a.name : "world";',
    "    return Promise.resolve(json({ ok: true, greeting: `Hello, ${who}` }));",
    "  },",
    "};",
    "",
    "export function register(api: PluginApi): void {",
    '  api.log.info("registering tools", { namespace: api.namespace });',
    "",
    "  // Declare every argument the handler reads. The host drops the rest.",
    "  api.registerTool(",
    `    \`\${api.namespace}.${SCAFFOLD_TOOL}\`,`,
    "    {",
    '      description: "Greets someone by name. Touches no page and needs no capability.",',
    "      inputSchema: {",
    '        type: "object",',
    '        properties: { name: { type: "string", description: "Who to greet." } },',
    "      },",
    "    },",
    `    handlers.${SCAFFOLD_TOOL},`,
    "  );",
    "}",
    "",
    "export default register;",
  );
}

export function indexTestTs(v: ScaffoldValues): string {
  return lines(
    `// Unit tests for ${v.name}. They call the handlers directly: no server, no MCP transport.`,
    "",
    'import { describe, expect, it } from "vitest";',
    'import { handlers, register } from "./index.js";',
    "",
    "function parseFirst(res: {",
    "  content: ReadonlyArray<{ type: string; text?: string }>;",
    "}): Record<string, unknown> {",
    "  const first = res.content[0];",
    '  if (!first || first.type !== "text") throw new Error("expected text content");',
    '  return JSON.parse(first.text ?? "{}") as Record<string, unknown>;',
    "}",
    "",
    `describe(${JSON.stringify(v.name + " handlers")}, () => {`,
    '  it("greets the given name", async () => {',
    '    expect(parseFirst(await handlers.greet({ name: "Ada" }))).toEqual({',
    "      ok: true,",
    '      greeting: "Hello, Ada",',
    "    });",
    "  });",
    "",
    '  it("falls back to world when no name is given", async () => {',
    "    expect(parseFirst(await handlers.greet({}))).toEqual({",
    "      ok: true,",
    '      greeting: "Hello, world",',
    "    });",
    "  });",
    "});",
    "",
    `describe(${JSON.stringify(v.name + " register")}, () => {`,
    '  it("registers every tool under the plugin\'s namespace", () => {',
    "    const names: string[] = [];",
    "    register({",
    `      namespace: ${JSON.stringify(v.namespace)},`,
    "      declaredCapabilities: [],",
    "      registerTool: (name) => {",
    "        names.push(name);",
    "      },",
    '      callTool: () => Promise.reject(new Error("not used")),',
    "      log: { info: () => {}, warn: () => {}, error: () => {} },",
    "    });",
    `    expect(names).toEqual([${JSON.stringify(v.namespace + "." + SCAFFOLD_TOOL)}]);`,
    "  });",
    "});",
  );
}

export function schemaDts(v: ScaffoldValues): string {
  const iface = `${pascalCase(v.namespace)}PluginSchema`;
  return lines(
    `// Typed SDK overlay for ${v.name}.`,
    "//",
    "// Consumers compose it with the host client type to get typed calls:",
    "//",
    `//   import type { ${iface} } from ${JSON.stringify(v.name + "/schema")};`,
    `//   await client.plugins.${v.namespace}.${SCAFFOLD_TOOL}({ name: "Ada" });`,
    "",
    "/** What a tool resolves to: the tool's own result, a parsed JSON object. */",
    "type ToolResult = Record<string, unknown>;",
    "",
    `export interface ${iface} {`,
    `  readonly ${v.namespace}: {`,
    "    /** Greets someone by name. Returns `{ ok: true, greeting }`. */",
    `    ${SCAFFOLD_TOOL}(args?: { name?: string }): Promise<ToolResult>;`,
    "  };",
    "}",
  );
}

export function readmeMd(v: ScaffoldValues): string {
  const tool = `${v.namespace}.${SCAFFOLD_TOOL}`;
  return lines(
    `# ${v.name}`,
    "",
    `A browxai plugin. It adds one tool, \`${tool}({ name })\`, which returns \`{ ok, greeting }\`. Replace it with your own tools in \`src/index.ts\`.`,
    "",
    "## Capabilities it needs",
    "",
    'None. The manifest in `package.json` has `"capabilities": []`, so the plugin loads on a server with the default capability set. If a tool you add needs more, name each capability in that array and say why in this section. An operator reads the list before enabling the plugin.',
    "",
    "## Network access",
    "",
    "None. The plugin opens no connection of its own. If you add one, say which hosts it contacts and why, here and in the changelog.",
    "",
    "## Develop",
    "",
    "```sh",
    "pnpm install",
    "pnpm build",
    "pnpm test",
    "```",
    "",
    "The build writes `dist/`, which `browxai.register` points at. Plugins load once, when the server starts, so rebuild and restart after every change.",
    "",
    "## Try it",
    "",
    "```sh",
    "browxai plugin install file:/abs/path/to/this/directory",
    "browxai doctor",
    "```",
    "",
    'Then restart the server and call `plugins_list()`. This plugin should read `status: "loaded"`.',
    "",
    "## Publish",
    "",
    "Add a `LICENSE` file and a `license` field to `package.json`, check `repository` and `description`, bump the version, then publish with your usual npm flow. To be listed on the community page, follow the pull request steps in the browxai docs: <https://browxai.com/plugins/community/>.",
    "",
    "## Authoring guide",
    "",
    "The full contract is at <https://browxai.com/plugins/authoring/>.",
  );
}

export function changelogMd(v: ScaffoldValues): string {
  return lines(
    "# Changelog",
    "",
    `All notable changes to ${v.name} are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/).`,
    "",
    "## Unreleased",
    "",
    "### Added",
    "",
    `- First version, with the \`${v.namespace}.${SCAFFOLD_TOOL}\` tool.`,
  );
}

export function gitignore(): string {
  return lines("node_modules/", "dist/");
}
