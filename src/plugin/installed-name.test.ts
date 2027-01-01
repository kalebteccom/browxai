// The name `browxai plugin install` records for git, tarball, alias and bare
// path specs. The package manager is stubbed: `add` writes what pnpm and npm
// write, a dependency in the install dir's package.json and the installed
// manifest.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPlugin } from "./cli.js";

interface Added {
  key: string;
  recorded: string;
}

const pm = vi.hoisted(() => ({
  targets: [] as Array<string | undefined>,
  add: null as null | ((installDir: string) => void),
}));

vi.mock("./pm-runner.js", async (original) => ({
  ...(await original<typeof import("./pm-runner.js")>()),
  runPm: (paths: { installDir: string }, _op: string, target?: string) => {
    pm.targets.push(target);
    pm.add?.(paths.installDir);
    return Promise.resolve(0);
  },
}));

let root: string;
let savedWorkspace: string | undefined;
let stderr: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "browxai-installed-name-")));
  savedWorkspace = process.env.BROWX_WORKSPACE;
  process.env.BROWX_WORKSPACE = root;
  pm.targets.length = 0;
  pm.add = null;
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedWorkspace === undefined) delete process.env.BROWX_WORKSPACE;
  else process.env.BROWX_WORKSPACE = savedWorkspace;
  rmSync(root, { recursive: true, force: true });
});

function adds({ key, recorded }: Added): void {
  pm.add = (installDir) => {
    const pkgRoot = join(installDir, "node_modules", key);
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: key, version: "1.0.0" }));
    writeFileSync(
      join(installDir, "package.json"),
      JSON.stringify({ name: "browxai-plugins", dependencies: { [key]: recorded } }),
    );
  };
}

const declared = (): string[] =>
  Object.keys(
    (JSON.parse(readFileSync(join(root, "plugins.json"), "utf8")) as { plugins: object }).plugins,
  );

describe("browxai plugin install records the installed package name", () => {
  it.each<[string, Added]>([
    ["git+https://example.com/org/repo.git", { key: "plugin-git", recorded: "" }],
    ["https://example.com/pkg-1.0.0.tgz", { key: "@org/plugin-tar", recorded: "" }],
    ["org/repo", { key: "plugin-hosted", recorded: "github:org/repo" }],
    ["alias@npm:other@1.0.0", { key: "alias", recorded: "npm:other@1.0.0" }],
  ])("%s, and again on a reinstall", async (spec, added) => {
    adds({ key: added.key, recorded: added.recorded || spec });
    expect(await runPlugin(["install", spec])).toBe(0);
    expect(declared()).toEqual([added.key]);
    // The second add leaves package.json as it was.
    expect(await runPlugin(["install", spec])).toBe(0);
    expect(declared()).toEqual([added.key]);
  });

  it("exits 1 and writes nothing when no installed package can be told", async () => {
    expect(await runPlugin(["install", "git+https://example.com/org/repo.git"])).toBe(1);
    expect(stderr).toContain("git+https://example.com/org/repo.git");
    expect(stderr).toContain("were not changed");
    expect(existsSync(join(root, "plugins.json"))).toBe(false);
    expect(existsSync(join(root, "plugins-lock.json"))).toBe(false);
  });

  it("installs a bare relative directory as a file: spec", async () => {
    const dir = join(root, "my-plugin");
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "plugin-local" }));
    pm.add = (installDir) => {
      const pkgRoot = join(installDir, "node_modules", "plugin-local");
      mkdirSync(pkgRoot, { recursive: true });
      writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: "plugin-local" }));
    };
    expect(await runPlugin(["install", "./my-plugin"], root)).toBe(0);
    expect(pm.targets).toEqual([`file:${dir}`]);
    expect(declared()).toEqual(["plugin-local"]);
  });

  it("fails and writes nothing when installed package.json name mismatches (SC-07)", async () => {
    pm.add = (installDir) => {
      const pkgRoot = join(installDir, "node_modules", "plugin-a");
      mkdirSync(pkgRoot, { recursive: true });
      writeFileSync(
        join(pkgRoot, "package.json"),
        JSON.stringify({ name: "other-pkg", version: "1.0.0" }),
      );
      writeFileSync(
        join(installDir, "package.json"),
        JSON.stringify({ name: "browxai-plugins", dependencies: { "plugin-a": "1.0.0" } }),
      );
    };
    expect(await runPlugin(["install", "plugin-a"])).toBe(1);
    expect(existsSync(join(root, "plugins.json"))).toBe(false);
    expect(existsSync(join(root, "plugins-lock.json"))).toBe(false);
  });

  it("ignores invalid/uppercase/dash-prefixed dependency keys (SC-13)", async () => {
    adds({ key: "UpperCase", recorded: "1.0.0" });
    expect(await runPlugin(["install", "UpperCase"])).toBe(1);
    expect(existsSync(join(root, "plugins.json"))).toBe(false);
    adds({ key: "-dash", recorded: "1.0.0" });
    expect(await runPlugin(["install", "-dash"])).toBe(2);
  });

  it("fails before the package manager runs for a bare path that is not there", async () => {
    expect(await runPlugin(["install", "./nope"], root)).toBe(1);
    expect(pm.targets).toEqual([]);
    expect(stderr).toContain("no package.json");
  });
});
