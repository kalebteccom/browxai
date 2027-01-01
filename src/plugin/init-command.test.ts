// `browxai plugin init`: name validation, refusal cases, the generated tree and a
// typecheck of the generated package. Every test works in a temp directory and
// passes it as the working directory, so nothing touches the real cwd.

import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { format, resolveConfig } from "prettier";
import { isValidNpmPackageName } from "../util/npm-package-name.js";
import { runPlugin } from "./cli.js";
import { shellQuote } from "./init-write.js";
import { parseManifestField } from "./manifest.js";
import { deriveNamespace, planScaffold } from "./scaffold.js";

let cwd: string;
let stdout: string[];
let stderr: string[];
let origOut: typeof process.stdout.write;
let origErr: typeof process.stderr.write;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "browxai-plugin-init-"));
  stdout = [];
  stderr = [];
  origOut = process.stdout.write.bind(process.stdout);
  origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (chunk: unknown): boolean => {
    stdout.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk: unknown): boolean => {
    stderr.push(String(chunk));
    return true;
  };
});

afterEach(() => {
  process.stdout.write = origOut;
  process.stderr.write = origErr;
  rmSync(cwd, { recursive: true, force: true });
});

const init = (...args: string[]): Promise<number> => runPlugin(["init", ...args], cwd);

/** Every file under `root`, as sorted POSIX paths relative to it. */
function tree(root: string, prefix = ""): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) found.push(...tree(root, rel));
    else found.push(rel);
  }
  return found.sort();
}

const FILES = [
  ".gitignore",
  "CHANGELOG.md",
  "README.md",
  "package.json",
  "schema.d.ts",
  "src/index.test.ts",
  "src/index.ts",
  "tsconfig.json",
];

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("plugin init: name validation", () => {
  it.each([
    "",
    "Upper",
    "has space",
    "a/b/c",
    "@scope",
    "@scope/",
    ".hidden",
    "_private",
    "../escape",
    "..",
    "a\\b",
    "x".repeat(215),
    "https://example.com/p",
    "git+https://example.com/p.git",
  ])("refuses %j and creates nothing", async (name) => {
    expect(await init(name)).toBe(2);
    expect(stderr.join("")).toMatch(/not a valid package name/);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("agrees with the shared validator", () => {
    expect(isValidNpmPackageName("browxai-plugin-notes")).toBe(true);
    expect(planScaffold("browxai-plugin-notes").ok).toBe(true);
    expect(isValidNpmPackageName("Notes")).toBe(false);
    expect(planScaffold("Notes").ok).toBe(false);
  });

  it("refuses the first-party scope", async () => {
    expect(await init("@browxai/plugin-mine")).toBe(2);
    expect(stderr.join("")).toMatch(/first-party/);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it.each([
    ["browxai-plugin-notes", "notes"],
    ["@acme/browxai-plugin-my-notes", "my_notes"],
    ["browxai-plugin-a.b~c", "a_b_c"],
    ["plain-name", "plain_name"],
  ])("derives the namespace of %s as %s", (name, namespace) => {
    expect(deriveNamespace(name)).toBe(namespace);
  });

  it.each([
    ["browxai-plugin-core", "reserved"],
    ["browxai-plugin-9lives", "must match"],
    ["browxai-plugin-", "cannot derive"],
  ])("refuses %s when no usable namespace comes out", async (name, message) => {
    expect(await init(name)).toBe(2);
    expect(stderr.join("")).toContain(message);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it.each(["core", "browxai", "Bad", "9x", "a.b", "a-b"])(
    "refuses --namespace %s",
    async (namespace) => {
      expect(await init("browxai-plugin-ok", "--namespace", namespace)).toBe(2);
      expect(readdirSync(cwd)).toEqual([]);
    },
  );

  it("takes an explicit namespace", async () => {
    expect(await init("browxai-plugin-core", "--namespace=corelike")).toBe(0);
    const pkg = readJson(join(cwd, "browxai-plugin-core", "package.json"));
    expect((pkg.browxai as { namespace: string }).namespace).toBe("corelike");
  });
});

describe("plugin init: arguments", () => {
  it("prints usage for --help", async () => {
    expect(await init("--help")).toBe(0);
    expect(stdout.join("")).toMatch(/Usage: browxai plugin init <name>/);
  });

  it.each([
    [[], /missing <name>/],
    [["a", "b"], /unexpected argument b/],
    [["a", "--bogus"], /unknown option --bogus/],
    [["a", "--dir"], /--dir needs a value/],
    [["a", "--dir", "--namespace"], /cannot start with "-"/],
    [["a", "--namespace", "-x"], /cannot start with "-"/],
    [["a", "--namespace="], /--namespace needs a value/],
  ] as const)("rejects %j", async (args, message) => {
    expect(await init(...args)).toBe(2);
    expect(stderr.join("")).toMatch(message);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("refuses to run without a working directory", async () => {
    expect(await runPlugin(["init", "browxai-plugin-notes"])).toBe(2);
    expect(stderr.join("")).toMatch(/no working directory/);
  });

  it("lists init in the plugin help", async () => {
    expect(await runPlugin(["help"], cwd)).toBe(0);
    expect(stdout.join("")).toMatch(/init <name>/);
  });
});

describe("plugin init: generated tree", () => {
  it("writes the expected files into ./<name> by default", async () => {
    expect(await init("browxai-plugin-notes")).toBe(0);
    expect(tree(join(cwd, "browxai-plugin-notes"))).toEqual(FILES);
    expect(stdout.join("")).toMatch(/nothing has been installed or run/);
  });

  it("puts a scoped package in a directory named after its unscoped part", async () => {
    expect(await init("@acme/browxai-plugin-notes")).toBe(0);
    expect(tree(join(cwd, "browxai-plugin-notes"))).toEqual(FILES);
  });

  it("honours --dir, creating missing parents", async () => {
    expect(await init("browxai-plugin-notes", "--dir", "deep/er/plugin")).toBe(0);
    expect(tree(join(cwd, "deep", "er", "plugin"))).toEqual(FILES);
  });

  it("writes into an existing empty directory", async () => {
    mkdirSync(join(cwd, "empty"));
    expect(await init("browxai-plugin-notes", "--dir", "empty")).toBe(0);
    expect(tree(join(cwd, "empty"))).toEqual(FILES);
  });

  it("writes package.json with the manifest, keywords and peer dependency", async () => {
    expect(await init("@acme/browxai-plugin-my-notes")).toBe(0);
    const pkg = readJson(join(cwd, "browxai-plugin-my-notes", "package.json"));
    expect(pkg).toEqual({
      name: "@acme/browxai-plugin-my-notes",
      version: "0.1.0",
      description: "A browxai plugin that adds the my_notes.greet tool.",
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
        apiVersion: "1.0.0",
        browxaiVersion: ">=0.14.0",
        namespace: "my_notes",
        register: "dist/index.js",
        capabilities: [],
        dependsOn: [],
      },
      engines: { node: ">=22" },
      peerDependencies: { browxai: ">=0.14.0" },
      peerDependenciesMeta: { browxai: { optional: true } },
      devDependencies: { typescript: "^5.5.0", vitest: "^4.1.12" },
    });
  });

  it("writes a manifest the runtime parser accepts, with no trust claim", async () => {
    expect(await init("browxai-plugin-notes")).toBe(0);
    const pkg = readJson(join(cwd, "browxai-plugin-notes", "package.json"));
    const manifest = parseManifestField(pkg.browxai);
    expect(manifest.namespace).toBe("notes");
    expect(manifest.capabilities).toEqual([]);
    expect(manifest.trust).toBeUndefined();
    expect(isValidNpmPackageName(pkg.name as string)).toBe(true);
  });

  it("registers a tool under the namespace and says so in the docs it writes", async () => {
    expect(await init("browxai-plugin-notes")).toBe(0);
    const root = join(cwd, "browxai-plugin-notes");
    const index = readFileSync(join(root, "src", "index.ts"), "utf8");
    expect(index).toContain("`${api.namespace}.greet`");
    expect(index).toContain("export function register(api: PluginApi): void");
    expect(index).toContain("export default register;");
    expect(readFileSync(join(root, "schema.d.ts"), "utf8")).toContain(
      "export interface NotesPluginSchema",
    );
    expect(readFileSync(join(root, "README.md"), "utf8")).toMatch(
      /## Capabilities it needs\n\nNone\./,
    );
    expect(readFileSync(join(root, "README.md"), "utf8")).toMatch(/## Network access\n\nNone\./);
    expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toContain("## Unreleased");
  });

  it("writes only plain punctuation", async () => {
    expect(await init("@acme/browxai-plugin-notes")).toBe(0);
    const root = join(cwd, "browxai-plugin-notes");
    for (const file of tree(root)) {
      expect(readFileSync(join(root, file), "utf8"), file).not.toMatch(
        new RegExp("[\\u2013\\u2014]"),
      );
    }
  });

  it("writes files a formatter leaves alone", async () => {
    const config = (await resolveConfig(fileURLToPath(import.meta.url))) ?? {};
    const planned = planScaffold("@acme/browxai-plugin-notes");
    if (!planned.ok) throw new Error(planned.error);
    for (const [path, content] of planned.plan.files) {
      if (path === ".gitignore") continue;
      expect(await format(content, { ...config, filepath: path }), path).toBe(content);
    }
  });

  it("renders the same bytes on every run", () => {
    const a = planScaffold("browxai-plugin-notes");
    const b = planScaffold("browxai-plugin-notes");
    expect(a).toEqual(b);
  });
});

describe("plugin init: output directory refusals", () => {
  it("refuses a non-empty directory and leaves it untouched", async () => {
    mkdirSync(join(cwd, "taken"));
    writeFileSync(join(cwd, "taken", "keep.txt"), "mine");
    expect(await init("browxai-plugin-notes", "--dir", "taken")).toBe(1);
    expect(stderr.join("")).toMatch(/not empty/);
    expect(tree(join(cwd, "taken"))).toEqual(["keep.txt"]);
    expect(readFileSync(join(cwd, "taken", "keep.txt"), "utf8")).toBe("mine");
  });

  it("refuses a second run into the same directory", async () => {
    expect(await init("browxai-plugin-notes")).toBe(0);
    const before = readFileSync(join(cwd, "browxai-plugin-notes", "package.json"), "utf8");
    stderr.length = 0;
    expect(await init("browxai-plugin-notes")).toBe(1);
    expect(stderr.join("")).toMatch(/not empty/);
    expect(readFileSync(join(cwd, "browxai-plugin-notes", "package.json"), "utf8")).toBe(before);
  });

  it("refuses a target that is a file", async () => {
    writeFileSync(join(cwd, "afile"), "x");
    expect(await init("browxai-plugin-notes", "--dir", "afile")).toBe(1);
    expect(stderr.join("")).toMatch(/not a directory/);
    expect(readFileSync(join(cwd, "afile"), "utf8")).toBe("x");
  });

  it("refuses an absolute target that already holds files", async () => {
    const abs = join(cwd, "abs");
    mkdirSync(abs);
    writeFileSync(join(abs, "keep.txt"), "mine");
    expect(await init("browxai-plugin-notes", "--dir", abs)).toBe(1);
    expect(tree(abs)).toEqual(["keep.txt"]);
  });

  it.each(["../escape", "a/../../escape", "a\\..\\escape", ".."])(
    "refuses path traversal in --dir %j",
    async (dir) => {
      expect(await init("browxai-plugin-notes", "--dir", dir)).toBe(1);
      expect(stderr.join("")).toMatch(/"\.\." segment/);
      expect(readdirSync(cwd)).toEqual([]);
      expect(existsSync(join(dirname(cwd), "escape"))).toBe(false);
    },
  );

  const symlinks = process.platform === "win32" ? it.skip : it;

  symlinks("refuses a symlink as the target, even to an empty directory", async () => {
    mkdirSync(join(cwd, "real"));
    symlinkSync(join(cwd, "real"), join(cwd, "link"));
    expect(await init("browxai-plugin-notes", "--dir", "link")).toBe(1);
    expect(stderr.join("")).toMatch(/is a symlink/);
    expect(readdirSync(join(cwd, "real"))).toEqual([]);
  });

  symlinks("refuses a dangling symlink as the target", async () => {
    symlinkSync(join(cwd, "nowhere"), join(cwd, "link"));
    expect(await init("browxai-plugin-notes", "--dir", "link")).toBe(1);
    expect(stderr.join("")).toMatch(/is a symlink/);
    expect(existsSync(join(cwd, "nowhere"))).toBe(false);
  });

  symlinks("refuses a symlink in the middle of a relative target", async () => {
    const outside = mkdtempSync(join(tmpdir(), "browxai-plugin-init-outside-"));
    try {
      symlinkSync(outside, join(cwd, "hop"));
      expect(await init("browxai-plugin-notes", "--dir", "hop/plugin")).toBe(1);
      expect(stderr.join("")).toMatch(/is a symlink/);
      expect(readdirSync(outside)).toEqual([]);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  symlinks("refuses an absolute target that is a symlink", async () => {
    mkdirSync(join(cwd, "real"));
    symlinkSync(join(cwd, "real"), join(cwd, "link"));
    expect(await init("browxai-plugin-notes", "--dir", join(cwd, "link"))).toBe(1);
    expect(readdirSync(join(cwd, "real"))).toEqual([]);
  });
});

describe("plugin init: Windows-hostile and shell-hostile names", () => {
  it.each([
    "con",
    "CON",
    "nul",
    "prn",
    "aux",
    "com1",
    "COM9",
    "lpt1",
    "lpt9",
    "nul.txt",
    "con.d.ts",
    "aux ",
    "a/con",
    "a\\nul.log",
    "con/sub",
  ])("refuses the device name in --dir %j", async (dir) => {
    expect(await init("browxai-plugin-notes", "--dir", dir)).toBe(1);
    expect(stderr.join("")).toMatch(/reserved device name/);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("refuses an absolute --dir whose last segment is a device name", async () => {
    expect(await init("browxai-plugin-notes", "--dir", join(cwd, "com3"))).toBe(1);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it.each(["con", "@acme/nul", "lpt1.txt"])(
    "refuses the default directory for package %s",
    async (name) => {
      expect(await init(name, "--namespace", "ok")).toBe(1);
      expect(stderr.join("")).toMatch(/reserved device name/);
      expect(readdirSync(cwd)).toEqual([]);
    },
  );

  it.each(["com10", "console", "con-plugin", "nullable", "lpt"])(
    "accepts %s as a directory name",
    async (dir) => {
      expect(await init("browxai-plugin-notes", "--dir", dir)).toBe(0);
      expect(readdirSync(join(cwd, dir)).length).toBeGreaterThan(0);
    },
  );

  it.each(["C:foo", "c:", "Z:plugin/sub", "D:..\\x"])(
    "refuses the drive-relative --dir %j",
    async (dir) => {
      expect(await init("browxai-plugin-notes", "--dir", dir)).toBe(1);
      expect(stderr.join("")).toMatch(/drive-relative|"\.\." segment/);
      expect(readdirSync(cwd)).toEqual([]);
    },
  );

  it.each(["~", "@acme/~"])("refuses the package name %s", async (name) => {
    expect(await init(name, "--namespace", "ok")).toBe(2);
    expect(stderr.join("")).toMatch(/home directory/);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("quotes a target with a space and a quote in the printed commands", async () => {
    expect(await init("browxai-plugin-notes", "--dir", "my dir's $HOME")).toBe(0);
    const text = stdout.join("");
    const target = join(cwd, "my dir's $HOME");
    expect(text).toContain(`  cd ${shellQuote(target)}\n`);
    expect(text).toContain(`'${target.replace(/'/g, "'\\''")}'`);
    expect(text).toContain(`browxai plugin install '${`file:${target}`.replace(/'/g, "'\\''")}'`);
  });

  it("leaves a plain target unquoted", async () => {
    expect(await init("browxai-plugin-notes")).toBe(0);
    expect(stdout.join("")).toMatch(/\n {2}cd [^'"\n]+browxai-plugin-notes\n/);
  });

  it.each([
    ["/tmp/plain/dir-1", "linux", "/tmp/plain/dir-1"],
    ["/tmp/my dir", "linux", "'/tmp/my dir'"],
    ["/tmp/it's", "linux", "'/tmp/it'\\''s'"],
    ["/tmp/$(x);y", "linux", "'/tmp/$(x);y'"],
    ["/tmp/a\\b", "linux", "'/tmp/a\\b'"],
    ["C:\\work\\plugin", "win32", "C:\\work\\plugin"],
    ["C:\\my work\\plugin", "win32", '"C:\\my work\\plugin"'],
    ["C:\\%TEMP%\\plugin", "win32", "'C:\\%TEMP%\\plugin'"],
    ["C:\\$(evil)\\plugin", "win32", "'C:\\$(evil)\\plugin'"],
    ["C:\\it's $HOME", "win32", "'C:\\it''s $HOME'"],
  ] as const)("shellQuote(%j, %s)", (path, platform, expected) => {
    expect(shellQuote(path, platform)).toBe(expected);
  });

  it("refuses CR/LF/NUL in win32 shellQuote (SC-14)", () => {
    expect(() => shellQuote("C:\\a\nb", "win32")).toThrow(/CR, LF, or NUL/);
    expect(() => shellQuote("C:\\a\rb", "win32")).toThrow(/CR, LF, or NUL/);
  });

  it.each(["\\\\server\\share\\plugin", "CONIN$", "CONOUT$", "dir:stream", "bad.", "bad "])(
    "refuses Windows-unsafe --dir %j (SC-15)",
    async (dir) => {
      expect(await init("browxai-plugin-notes", "--dir", dir)).toBe(1);
      expect(readdirSync(cwd)).toEqual([]);
    },
  );

  it.each(["-bad", "~bad", "@acme/-bad", "@acme/~bad"])(
    "refuses leading dash or tilde package name %s (SC-13)",
    async (name) => {
      expect(await init(name, "--namespace", "ok")).toBe(2);
      expect(readdirSync(cwd)).toEqual([]);
    },
  );
});

describe("plugin init: stays offline", () => {
  it("imports no process, network or package manager module", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    for (const file of [
      "init-command.ts",
      "init-write.ts",
      "scaffold.ts",
      "scaffold-templates.ts",
    ]) {
      const source = readFileSync(join(here, file), "utf8");
      expect(source, file).not.toMatch(
        /from "node:(child_process|net|http|https|http2|dgram|dns|tls|worker_threads)"/,
      );
      expect(source, file).not.toMatch(/\bfetch\(|pm-runner|runPm\b/);
    }
  });
});

describe("plugin init: the generated package typechecks", () => {
  it("compiles under its own tsconfig, tests included", () => {
    expect(planScaffold("@acme/browxai-plugin-notes").ok).toBe(true);
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = join(here, "..", "..");
    const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
    return init("@acme/browxai-plugin-notes").then((code) => {
      expect(code).toBe(0);
      const root = join(cwd, "browxai-plugin-notes");
      // Resolve `vitest` for the generated test file from the repo's own install.
      symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"), "dir");
      // The shipped tsconfig leaves tests out of the build, so check them under a sibling config.
      writeFileSync(
        join(root, "tsconfig.check.json"),
        JSON.stringify({
          extends: "./tsconfig.json",
          compilerOptions: { noEmit: true },
          include: ["src", "schema.d.ts"],
          exclude: [],
        }),
      );
      const result = spawnSync(process.execPath, [tsc, "-p", "tsconfig.check.json"], {
        cwd: root,
        encoding: "utf8",
        timeout: 60_000,
      });
      expect(result.stdout + result.stderr).toBe("");
      expect(result.status).toBe(0);
    });
  }, 90_000);
});
