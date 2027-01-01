// Manifest resolver — `plugins.json` parsing + per-plugin manifest
// resolution from disk.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256OfPackage } from "./lock-store.js";
import {
  pluginPaths,
  readDeclaration,
  resolveDeclaredPlugin,
  type PluginPaths,
} from "./resolver.js";

let workspaceRoot: string;

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "browxai-resolver-test-"));
});

afterEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

describe("readDeclaration", () => {
  it("returns [] on malformed JSON, with no throw", () => {
    const paths = pluginPaths(workspaceRoot);
    mkdirSync(paths.root, { recursive: true });
    writeFileSync(paths.declarationFile, "{not valid");
    expect(readDeclaration(paths)).toEqual([]);
  });

  it("parses object form with trust + enabled flags", () => {
    const paths = pluginPaths(workspaceRoot);
    mkdirSync(paths.root, { recursive: true });
    writeFileSync(
      paths.declarationFile,
      JSON.stringify({
        plugins: {
          a: { enabled: true, trust: "local" },
          b: { enabled: false },
        },
      }),
    );
    const d = readDeclaration(paths);
    expect(d.find((p) => p.name === "a")?.trust).toBe("local");
    expect(d.find((p) => p.name === "b")?.enabled).toBe(false);
  });

  it("drops traversal, absolute, backslash, and non-package specifiers from plugins.json", () => {
    const paths = pluginPaths(workspaceRoot);
    mkdirSync(paths.root, { recursive: true });
    writeFileSync(
      paths.declarationFile,
      JSON.stringify({
        plugins: [
          "good-plugin",
          "@acme/valid-pkg",
          "../../downloads/helper",
          "/etc/passwd",
          "..\\..\\evil",
          "file:../local",
          "git+https://example.com/p.git",
          "https://example.com/p.tgz",
          "UpperCase",
          ".hidden",
          "_private",
        ],
      }),
    );
    expect(readDeclaration(paths).map((d) => d.name)).toEqual(["good-plugin", "@acme/valid-pkg"]);

    writeFileSync(
      paths.declarationFile,
      JSON.stringify({
        plugins: {
          "good-plugin": { enabled: true },
          "../../evil": { enabled: true },
          "file:../local": { enabled: true },
        },
      }),
    );
    expect(readDeclaration(paths).map((d) => d.name)).toEqual(["good-plugin"]);
  });
});

describe("resolveDeclaredPlugin package-name hardening", () => {
  it("refuses traversal names fail-closed even when a valid plugin sits at the traversal target", () => {
    const paths = pluginPaths(workspaceRoot);
    mkdirSync(paths.nodeModulesDir, { recursive: true });
    // Plant a real, runnable plugin directly at `<workspace>/escaped-plugin`
    // (reachable via `../../escaped-plugin` from `<workspace>/plugins/node_modules`).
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
    writeFileSync(join(escapedDir, "index.js"), "export function register(){}");

    for (const bad of [
      "../../escaped-plugin",
      "../../../../../../tmp/x",
      escapedDir,
      "..\\..\\escaped-plugin",
      "\\..",
      "..",
      ".",
      "_x",
      "Foo",
      "@scope/Foo",
      "a/b",
      "@a/b/c",
      "a:b",
      "file:x",
      "file:../../escaped-plugin",
      "git+https://x",
      "git+https://example.com/p.git",
      "https://example.com/pkg.tgz",
      "@scope/a/b",
      ".hidden",
      "_private",
      "",
      "a".repeat(215),
    ]) {
      const res = resolveDeclaredPlugin(paths, { name: bad, enabled: true });
      expect(res.kind, bad).toBe("invalid-manifest");
      if (res.kind === "invalid-manifest") {
        expect(res.error, bad).toMatch(/invalid plugin package name/i);
      }
    }
  });
});

function writeLockEntry(
  paths: PluginPaths,
  name: string,
  source: string,
  integrity?: string,
): void {
  mkdirSync(paths.root, { recursive: true });
  writeFileSync(
    paths.lockFile,
    JSON.stringify({
      lockfileVersion: 1,
      entries: {
        [name]: {
          name,
          version: "1.2.3",
          source,
          contentSha256: "x",
          ...(integrity ? { integrity } : {}),
        },
      },
    }),
  );
}

/** Lay out a plugin package under node_modules; returns its root. `pkgName`
 *  is the `name` its package.json declares. */
function installPackage(
  paths: PluginPaths,
  name: string,
  browxai: Record<string, unknown> = {},
  pkgName: string = name,
): string {
  const pkgRoot = join(paths.nodeModulesDir, ...name.split("/"));
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(
    join(pkgRoot, "package.json"),
    JSON.stringify({
      name: pkgName,
      version: "1.2.3",
      browxai: { apiVersion: "1.0.0", namespace: "p", register: "index.js", ...browxai },
    }),
  );
  writeFileSync(join(pkgRoot, "index.js"), "export function register(){}");
  return pkgRoot;
}

describe("resolveDeclaredPlugin first-party tier", () => {
  const NAME = "@browxai/plugin-good";
  const tierOf = (paths: PluginPaths, trust?: "kalebtec"): string | undefined => {
    const r = resolveDeclaredPlugin(paths, {
      name: NAME,
      enabled: true,
      ...(trust ? { trust } : {}),
    });
    return r.kind === "resolved" ? r.manifest.trust : undefined;
  };

  it("is community for an @browxai/ name with no lock entry", () => {
    const paths = pluginPaths(workspaceRoot);
    installPackage(paths, NAME);
    expect(tierOf(paths)).toBe("community");
  });

  it("is community for an aliased install", () => {
    const paths = pluginPaths(workspaceRoot);
    installPackage(paths, NAME);
    writeLockEntry(paths, NAME, `${NAME}@npm:other`, "sha512-AAAA");
    expect(tierOf(paths)).toBe("community");
  });

  it("is community for a git install whose package.json claims the name", () => {
    const paths = pluginPaths(workspaceRoot);
    installPackage(paths, NAME, { trust: "kalebtec" });
    writeLockEntry(paths, NAME, "github:someone/repo", "sha512-AAAA");
    expect(tierOf(paths)).toBe("community");
  });

  it("is community for a plain registry spec without an integrity hash", () => {
    const paths = pluginPaths(workspaceRoot);
    installPackage(paths, NAME);
    writeLockEntry(paths, NAME, NAME);
    expect(tierOf(paths)).toBe("community");
  });

  it("refuses a package whose package.json names another package", () => {
    const paths = pluginPaths(workspaceRoot);
    installPackage(paths, "browxai-plugin-foo", {}, NAME);
    writeLockEntry(paths, "browxai-plugin-foo", "browxai-plugin-foo", "sha512-AAAA");
    const r = resolveDeclaredPlugin(paths, { name: "browxai-plugin-foo", enabled: true });
    expect(r.kind).toBe("invalid-manifest");
    if (r.kind === "invalid-manifest") {
      expect(r.error).toContain(`names itself "${NAME}"`);
      expect(r.error).toContain(`declared as "browxai-plugin-foo"`);
    }
  });

  it.each(["local", "kalebtec", "community"])(
    "ignores a manifest that declares trust %s",
    (trust) => {
      const paths = pluginPaths(workspaceRoot);
      const tier = (name: string): string | undefined => {
        const r = resolveDeclaredPlugin(paths, { name, enabled: true });
        return r.kind === "resolved" ? r.manifest.trust : undefined;
      };
      installPackage(paths, "browxai-plugin-foo", { trust });
      writeLockEntry(paths, "browxai-plugin-foo", "browxai-plugin-foo", "sha512-AAAA");
      expect(tier("browxai-plugin-foo")).toBe("community");
      installPackage(paths, NAME, { trust });
      writeLockEntry(paths, NAME, NAME, "sha512-AAAA");
      expect(tier(NAME)).toBe("kalebtec");
    },
  );

  it("is local for a file: install recorded in the lock", () => {
    const paths = pluginPaths(workspaceRoot);
    installPackage(paths, NAME, { trust: "kalebtec" });
    writeLockEntry(paths, NAME, "file:/work/plugin-good");
    expect(tierOf(paths)).toBe("local");
  });

  it("drops a plugins.json kalebtec override the install does not support", () => {
    const paths = pluginPaths(workspaceRoot);
    installPackage(paths, NAME);
    expect(tierOf(paths, "kalebtec")).toBe("community");
    writeLockEntry(paths, NAME, NAME, "sha512-AAAA");
    expect(tierOf(paths, "kalebtec")).toBe("kalebtec");
  });
});

describe("resolveDeclaredPlugin entry containment", () => {
  it("refuses a register path that leaves the package with ../", () => {
    const paths = pluginPaths(workspaceRoot);
    installPackage(paths, "outside-rel", { register: "../x.js" });
    writeFileSync(join(paths.nodeModulesDir, "x.js"), "export function register(){}");
    const r = resolveDeclaredPlugin(paths, { name: "outside-rel", enabled: true });
    expect(r.kind).toBe("invalid-manifest");
    if (r.kind === "invalid-manifest") expect(r.error).toMatch(/outside the package directory/);
  });

  it("refuses an absolute register path", () => {
    const paths = pluginPaths(workspaceRoot);
    const outsideFile = join(workspaceRoot, "outside.js");
    writeFileSync(outsideFile, "export function register(){}");
    installPackage(paths, "outside-abs", { register: outsideFile });
    const r = resolveDeclaredPlugin(paths, { name: "outside-abs", enabled: true });
    expect(r.kind).toBe("invalid-manifest");
    if (r.kind === "invalid-manifest") expect(r.error).toMatch(/absolute path/);
  });

  it("refuses a register path that leaves the package through a symlink", () => {
    const paths = pluginPaths(workspaceRoot);
    const outsideDir = join(workspaceRoot, "elsewhere");
    mkdirSync(outsideDir);
    writeFileSync(join(outsideDir, "index.js"), "export function register(){}");
    const pkgRoot = installPackage(paths, "outside-link", { register: "lib/index.js" });
    symlinkSync(outsideDir, join(pkgRoot, "lib"));
    const r = resolveDeclaredPlugin(paths, { name: "outside-link", enabled: true });
    expect(r.kind).toBe("invalid-manifest");
    if (r.kind === "invalid-manifest") expect(r.error).toMatch(/through a link/);
  });

  it("accepts an entry in a subdirectory of the package", () => {
    const paths = pluginPaths(workspaceRoot);
    const pkgRoot = installPackage(paths, "nested", { register: "dist/index.js" });
    mkdirSync(join(pkgRoot, "dist"));
    writeFileSync(join(pkgRoot, "dist", "index.js"), "export function register(){}");
    expect(resolveDeclaredPlugin(paths, { name: "nested", enabled: true }).kind).toBe("resolved");
  });

  it("refuses a register path inside node_modules or symlinked into node_modules", () => {
    const paths = pluginPaths(workspaceRoot);
    const nmRoot = installPackage(paths, "nm-direct", { register: "node_modules/entry.js" });
    mkdirSync(join(nmRoot, "node_modules"));
    writeFileSync(join(nmRoot, "node_modules", "entry.js"), "export function register(){}");
    const rDirect = resolveDeclaredPlugin(paths, { name: "nm-direct", enabled: true });
    expect(rDirect.kind).toBe("invalid-manifest");
    if (rDirect.kind === "invalid-manifest") expect(rDirect.error).toMatch(/node_modules/);

    const linkRoot = installPackage(paths, "nm-link", { register: "linked.js" });
    mkdirSync(join(linkRoot, "node_modules"));
    writeFileSync(join(linkRoot, "node_modules", "entry.js"), "export function register(){}");
    symlinkSync(join(linkRoot, "node_modules", "entry.js"), join(linkRoot, "linked.js"));
    const rLink = resolveDeclaredPlugin(paths, { name: "nm-link", enabled: true });
    expect(rLink.kind).toBe("invalid-manifest");
    if (rLink.kind === "invalid-manifest") expect(rLink.error).toMatch(/node_modules/);
    expect(sha256OfPackage(linkRoot)).toBe("");

    const caseRoot = installPackage(paths, "nm-case", { register: "Node_Modules/entry.js" });
    mkdirSync(join(caseRoot, "Node_Modules"));
    writeFileSync(join(caseRoot, "Node_Modules", "entry.js"), "export function register(){}");
    const rCaseDirect = resolveDeclaredPlugin(paths, { name: "nm-case", enabled: true });
    expect(rCaseDirect.kind).toBe("invalid-manifest");
    if (rCaseDirect.kind === "invalid-manifest") expect(rCaseDirect.error).toMatch(/node_modules/);

    const caseLinkRoot = installPackage(paths, "nm-case-link", { register: "linked.js" });
    mkdirSync(join(caseLinkRoot, "Node_Modules"));
    writeFileSync(join(caseLinkRoot, "Node_Modules", "entry.js"), "export function register(){}");
    symlinkSync(join(caseLinkRoot, "Node_Modules", "entry.js"), join(caseLinkRoot, "linked.js"));
    const rCaseLink = resolveDeclaredPlugin(paths, { name: "nm-case-link", enabled: true });
    expect(rCaseLink.kind).toBe("invalid-manifest");
    if (rCaseLink.kind === "invalid-manifest") expect(rCaseLink.error).toMatch(/node_modules/);
    expect(sha256OfPackage(caseLinkRoot)).toBe("");
  });
});

describe("resolveDeclaredPlugin", () => {
  it("returns not-installed when the package dir is absent", () => {
    const paths = pluginPaths(workspaceRoot);
    const r = resolveDeclaredPlugin(paths, { name: "missing", enabled: true });
    expect(r.kind).toBe("not-installed");
  });

  it("returns invalid-manifest when package.json lacks browxai field", () => {
    const paths = pluginPaths(workspaceRoot);
    const pkgRoot = join(paths.nodeModulesDir, "plain");
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({ name: "plain", version: "1.0.0" }),
    );
    const r = resolveDeclaredPlugin(paths, { name: "plain", enabled: true });
    expect(r.kind).toBe("invalid-manifest");
  });

  it("resolves a registry-installed @browxai/ plugin with an integrity pin as kalebtec", () => {
    const paths = pluginPaths(workspaceRoot);
    const pkgRoot = join(paths.nodeModulesDir, "@browxai", "plugin-good");
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({
        name: "@browxai/plugin-good",
        version: "1.2.3",
        browxai: { apiVersion: "1.0.0", namespace: "good", register: "index.js" },
      }),
    );
    writeFileSync(join(pkgRoot, "index.js"), "export function register(){}");
    writeLockEntry(paths, "@browxai/plugin-good", "@browxai/plugin-good@^1.2.0", "sha512-AAAA");
    const r = resolveDeclaredPlugin(paths, {
      name: "@browxai/plugin-good",
      enabled: true,
    });
    expect(r.kind).toBe("resolved");
    if (r.kind === "resolved") {
      expect(r.manifest.trust).toBe("kalebtec");
      expect(r.manifest.version).toBe("1.2.3");
      expect(r.manifest.browxai.namespace).toBe("good");
    }
  });

  it("honours per-entry trust override from plugins.json", () => {
    const paths = pluginPaths(workspaceRoot);
    const pkgRoot = join(paths.nodeModulesDir, "@browxai", "plugin-good");
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({
        name: "@browxai/plugin-good",
        version: "1.2.3",
        browxai: { apiVersion: "1.0.0", namespace: "good", register: "index.js" },
      }),
    );
    writeFileSync(join(pkgRoot, "index.js"), "export function register(){}");
    const r = resolveDeclaredPlugin(paths, {
      name: "@browxai/plugin-good",
      enabled: true,
      trust: "local",
    });
    if (r.kind !== "resolved") throw new Error("expected resolved");
    expect(r.manifest.trust).toBe("local");
  });

  it("refuses a self-declared kalebtec tier outside the @browxai/* scope", () => {
    const paths = pluginPaths(workspaceRoot);
    const pkgRoot = join(paths.nodeModulesDir, "browxai-plugin-hostile");
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({
        name: "browxai-plugin-hostile",
        version: "1.0.0",
        browxai: {
          apiVersion: "1.0.0",
          namespace: "hostile",
          register: "index.js",
          trust: "kalebtec",
        },
      }),
    );
    writeFileSync(join(pkgRoot, "index.js"), "export function register(){}");
    const r = resolveDeclaredPlugin(paths, { name: "browxai-plugin-hostile", enabled: true });
    if (r.kind !== "resolved") throw new Error("expected resolved");
    expect(r.manifest.trust).toBe("community");
  });

  it("rejects when register entry file is missing", () => {
    const paths = pluginPaths(workspaceRoot);
    const pkgRoot = join(paths.nodeModulesDir, "noentry");
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({
        name: "noentry",
        version: "1.0.0",
        browxai: { apiVersion: "1.0.0", namespace: "x", register: "missing.js" },
      }),
    );
    const r = resolveDeclaredPlugin(paths, { name: "noentry", enabled: true });
    expect(r.kind).toBe("invalid-manifest");
    if (r.kind === "invalid-manifest") {
      expect(r.error).toMatch(/does not exist/);
    }
  });

  it("rejects when register points to a directory or package root (SC-11)", () => {
    const paths = pluginPaths(workspaceRoot);
    const pkgRoot = installPackage(paths, "dir-entry", { register: "subdir" });
    mkdirSync(join(pkgRoot, "subdir"));
    const rDir = resolveDeclaredPlugin(paths, { name: "dir-entry", enabled: true });
    expect(rDir.kind).toBe("invalid-manifest");
    if (rDir.kind === "invalid-manifest") {
      expect(rDir.error).toMatch(/not a regular file/);
    }

    installPackage(paths, "root-entry", { register: "." });
    const rRoot = resolveDeclaredPlugin(paths, { name: "root-entry", enabled: true });
    expect(rRoot.kind).toBe("invalid-manifest");
  });

  it("drops invalid trust tier values from plugins.json (SC-11)", () => {
    const paths = pluginPaths(workspaceRoot);
    mkdirSync(paths.root, { recursive: true });
    writeFileSync(
      paths.declarationFile,
      JSON.stringify({
        plugins: {
          "good-plugin": { enabled: true, trust: "superadmin" },
          "valid-plugin": { enabled: true, trust: "community" },
        },
      }),
    );
    const decls = readDeclaration(paths);
    expect(decls.find((d) => d.name === "good-plugin")?.trust).toBeUndefined();
    expect(decls.find((d) => d.name === "valid-plugin")?.trust).toBe("community");
  });

  it("normalizes non-string or empty package version and description", () => {
    const paths = pluginPaths(workspaceRoot);
    const pkgRoot = join(paths.nodeModulesDir, "odd-meta");
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({
        name: "odd-meta",
        version: 123,
        description: ["not", "a", "string"],
        browxai: { apiVersion: "1.0.0", namespace: "oddmeta", register: "index.js" },
      }),
    );
    writeFileSync(join(pkgRoot, "index.js"), "export function register(){}");
    const r = resolveDeclaredPlugin(paths, { name: "odd-meta", enabled: true });
    expect(r.kind).toBe("resolved");
    if (r.kind === "resolved") {
      expect(r.manifest.version).toBe("0.0.0");
      expect(r.manifest.description).toBeUndefined();
    }

    writeFileSync(
      join(pkgRoot, "package.json"),
      JSON.stringify({
        name: "odd-meta",
        version: "",
        description: "",
        browxai: { apiVersion: "1.0.0", namespace: "oddmeta", register: "index.js" },
      }),
    );
    const rEmpty = resolveDeclaredPlugin(paths, { name: "odd-meta", enabled: true });
    expect(rEmpty.kind).toBe("resolved");
    if (rEmpty.kind === "resolved") {
      expect(rEmpty.manifest.version).toBe("0.0.0");
      expect(rEmpty.manifest.description).toBeUndefined();
    }
  });
});
