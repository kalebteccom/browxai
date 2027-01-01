// `browxai plugin install | upgrade | sync` against a package whose files changed.
// The package manager is stubbed: it reports success and leaves the files alone, as
// pnpm and npm do for a package that is already installed. A test that needs it to fetch
// sets `manager.fetch`.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPlugin } from "./cli.js";
import { legacySha256OfPackage } from "./legacy-pin.js";
import { PIN_VERSION, sha256OfPackage, type LockFile } from "./lock-store.js";

const manager = vi.hoisted(() => ({ fetch: undefined as (() => unknown) | undefined }));
vi.mock("./pm-runner.js", async (original) => ({
  ...(await original<typeof import("./pm-runner.js")>()),
  runPm: () => {
    manager.fetch?.();
    return Promise.resolve(0);
  },
}));

const NAME = "plugin-a";
let root: string;
let pkgRoot: string;
let stderr: string;
let savedWorkspace: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browxai-repin-"));
  savedWorkspace = process.env.BROWX_WORKSPACE;
  process.env.BROWX_WORKSPACE = root;
  pkgRoot = join(root, "plugins", "node_modules", NAME);
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  manager.fetch = undefined;
  vi.restoreAllMocks();
  if (savedWorkspace === undefined) delete process.env.BROWX_WORKSPACE;
  else process.env.BROWX_WORKSPACE = savedWorkspace;
  rmSync(root, { recursive: true, force: true });
});

function writePackage(version: string, body: string): string {
  mkdirSync(pkgRoot, { recursive: true });
  writeFileSync(
    join(pkgRoot, "package.json"),
    JSON.stringify({
      name: NAME,
      version,
      browxai: { apiVersion: "1.0.0", namespace: "a", register: "index.js" },
    }),
  );
  writeFileSync(join(pkgRoot, "index.js"), body);
  return sha256OfPackage(pkgRoot);
}

/** Install 1.0.0, declare and pin it from `source`. Returns the pinned hash. */
function installed(source: string): string {
  const contentSha256 = writePackage("1.0.0", "export function register(){}");
  writeFileSync(join(root, "plugins.json"), JSON.stringify({ plugins: [NAME] }));
  writeFileSync(
    join(root, "plugins-lock.json"),
    JSON.stringify({
      lockfileVersion: 1,
      entries: { [NAME]: { name: NAME, version: "1.0.0", source, contentSha256 } },
    }),
  );
  return contentSha256;
}

const INTEGRITY = "sha512-QUJDREVGR0g=";

/** The package manager's lockfile, naming the registry tarball of `version`. */
function writeManagerLock(version = "1.0.0"): void {
  mkdirSync(join(root, "plugins"), { recursive: true });
  writeFileSync(
    join(root, "plugins", "package-lock.json"),
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        [`node_modules/${NAME}`]: {
          version,
          resolved: `https://registry.npmjs.org/${NAME}/-/${NAME}-${version}.tgz`,
          integrity: INTEGRITY,
        },
      },
    }),
  );
}

/** Run a verb whose package manager fetches `version` from the registry. */
async function fetching(version: string, ...args: string[]): Promise<number> {
  manager.fetch = () => {
    writePackage(version, `export function register(){ /* ${version} */ }`);
    writeManagerLock(version);
  };
  try {
    return await runPlugin(args);
  } finally {
    manager.fetch = undefined;
  }
}

const pin = (): string | undefined =>
  (JSON.parse(readFileSync(join(root, "plugins-lock.json"), "utf8")) as LockFile).entries[NAME]
    ?.contentSha256;

describe("re-pinning a changed plugin", () => {
  it.each([["sync"], ["upgrade"], ["upgrade", NAME], ["install", NAME]])(
    "%s %s keeps the old pin at the same version, prints both hashes and exits 1",
    async (...args) => {
      const old = installed(NAME);
      const changed = writePackage("1.0.0", "export function register(){ /* edited */ }");
      expect(changed).not.toBe(old);
      expect(await runPlugin(args.filter((a) => a !== undefined))).toBe(1);
      expect(pin()).toBe(old);
      expect(stderr).toContain(old);
      expect(stderr).toContain(changed);
      expect(stderr).toContain("--accept-changed");
    },
  );

  it.each([
    ["sync", "--accept-changed"],
    ["install", "--accept-changed", NAME],
  ])("%s %s pins the new contents", async (...args) => {
    installed(NAME);
    const changed = writePackage("1.0.0", "export function register(){ /* audited */ }");
    expect(await runPlugin(args.filter((a) => a !== undefined))).toBe(0);
    expect(pin()).toBe(changed);
  });

  it("accepts a version change without the flag, and prints both hashes", async () => {
    const old = installed(NAME);
    const next = writePackage("1.1.0", "export function register(){ /* 1.1 */ }");
    expect(await runPlugin(["upgrade", NAME])).toBe(0);
    expect(pin()).toBe(next);
    expect(stderr).toContain(old);
    expect(stderr).toContain(next);
  });

  it("re-pins a file: install without the flag", async () => {
    installed("file:/work/plugin-a");
    const rebuilt = writePackage("1.0.0", "export function register(){ /* rebuilt */ }");
    expect(await runPlugin(["sync"])).toBe(0);
    expect(pin()).toBe(rebuilt);
  });

  it("says nothing about hashes when the contents did not change", async () => {
    const old = installed(NAME);
    expect(await runPlugin(["sync"])).toBe(0);
    expect(pin()).toBe(old);
    expect(stderr).not.toContain(old);
  });
});

describe("the integrity of a pin whose contents did not change", () => {
  const entry = () =>
    (JSON.parse(readFileSync(join(root, "plugins-lock.json"), "utf8")) as LockFile).entries[NAME];

  it("is recorded at the first install and kept by a plain sync", async () => {
    expect(await fetching("1.0.0", "install", NAME)).toBe(0);
    expect(entry()?.integrity).toBe(INTEGRITY);
    expect(await runPlugin(["sync"])).toBe(0);
    expect(entry()?.integrity).toBe(INTEGRITY);
  });

  it.each([["sync"], ["upgrade"], ["install", NAME], ["install", `${NAME}@1.0.0`]])(
    "stays absent after --accept-changed, then %s %s",
    async (...args) => {
      expect(await fetching("1.0.0", "install", NAME)).toBe(0);
      const changed = writePackage("1.0.0", "export function register(){ /* audited */ }");
      expect(await runPlugin(["sync", "--accept-changed"])).toBe(0);
      expect(entry()?.integrity).toBeUndefined();
      expect(await runPlugin(args.filter((a) => a !== undefined))).toBe(0);
      expect(entry()?.contentSha256).toBe(changed);
      expect(entry()?.integrity).toBeUndefined();
    },
  );
});

describe("the integrity of a package the manager did not write", () => {
  const entry = () =>
    (JSON.parse(readFileSync(join(root, "plugins-lock.json"), "utf8")) as LockFile).entries[NAME];

  /** Install 1.0.0 from the registry, change a file and accept it. */
  async function accepted(): Promise<void> {
    expect(await fetching("1.0.0", "install", NAME)).toBe(0);
    expect(entry()?.integrity).toBe(INTEGRITY);
    writePackage("1.0.0", "export function register(){ /* audited */ }");
    expect(await runPlugin(["sync", "--accept-changed"])).toBe(0);
    expect(entry()?.integrity).toBeUndefined();
  }

  it.each([["sync"], ["sync", "--accept-changed"], ["install", NAME]])(
    "stays absent when the lock was deleted, then %s %s",
    async (...args) => {
      await accepted();
      rmSync(join(root, "plugins-lock.json"));
      expect(await runPlugin(args.filter((a) => a !== undefined))).toBe(0);
      expect(entry()?.contentSha256).toBe(sha256OfPackage(pkgRoot));
      expect(entry()?.integrity).toBeUndefined();
      expect(stderr).toContain("pinned without its registry integrity");
    },
  );

  it.each([["sync"], ["upgrade"], ["install", NAME]])(
    "stays absent when the version changed and came back, with %s %s",
    async (...args) => {
      const run = () => runPlugin(args.filter((a) => a !== undefined));
      await accepted();
      for (const version of ["1.0.1", "1.0.0"]) {
        writePackage(version, "export function register(){ /* audited */ }");
        expect(await run()).toBe(0);
        expect(entry()?.version).toBe(version);
        expect(entry()?.integrity).toBeUndefined();
      }
    },
  );

  it("stays absent when pnpm links a copy it kept in its virtual store", async () => {
    await accepted();
    const kept = join(root, "plugins/node_modules/.pnpm", `${NAME}@1.0.0`, "node_modules", NAME);
    mkdirSync(join(kept, ".."), { recursive: true });
    renameSync(pkgRoot, kept);
    rmSync(join(root, "plugins-lock.json"));
    manager.fetch = () => symlinkSync(kept, pkgRoot, "junction");
    expect(await runPlugin(["install", NAME])).toBe(0);
    expect(entry()?.contentSha256).toBe(sha256OfPackage(kept));
    expect(entry()?.integrity).toBeUndefined();
  });

  it("is recorded when pnpm fetches a new copy into its virtual store", async () => {
    const dir = join(root, "plugins/node_modules/.pnpm", `${NAME}@1.0.0`, "node_modules");
    manager.fetch = () => {
      writePackage("1.0.0", "export function register(){}");
      writeManagerLock();
      mkdirSync(dir, { recursive: true });
      renameSync(pkgRoot, join(dir, NAME));
      symlinkSync(join(dir, NAME), pkgRoot, "junction");
    };
    expect(await runPlugin(["install", NAME])).toBe(0);
    expect(entry()?.integrity).toBe(INTEGRITY);
  });

  it("is recorded when an upgrade fetches a new version", async () => {
    await accepted();
    expect(await fetching("1.1.0", "upgrade", NAME)).toBe(0);
    expect(entry()).toMatchObject({ version: "1.1.0", integrity: INTEGRITY });
  });

  it("is recorded when sync fetches a package that was gone, with no lock", async () => {
    await accepted();
    rmSync(join(root, "plugins-lock.json"));
    rmSync(pkgRoot, { recursive: true });
    expect(await fetching("1.0.0", "sync")).toBe(0);
    expect(entry()?.integrity).toBe(INTEGRITY);
  });
});

describe("a pin in the older format", () => {
  const entry = () =>
    (JSON.parse(readFileSync(join(root, "plugins-lock.json"), "utf8")) as LockFile).entries[NAME];

  function installedBefore(integrity?: string): void {
    installed(NAME);
    const contentSha256 = legacySha256OfPackage(pkgRoot);
    writeFileSync(
      join(root, "plugins-lock.json"),
      JSON.stringify({
        lockfileVersion: 1,
        entries: {
          [NAME]: {
            name: NAME,
            version: "1.0.0",
            source: NAME,
            contentSha256,
            ...(integrity ? { integrity } : {}),
          },
        },
      }),
    );
  }

  it.each([[INTEGRITY], [undefined]])(
    "sync rewrites it without the flag and keeps the integrity (%s)",
    async (integrity) => {
      installedBefore(integrity);
      writeManagerLock();
      expect(await runPlugin(["sync"])).toBe(0);
      expect(entry()?.contentSha256).toBe(sha256OfPackage(pkgRoot));
      expect(entry()?.pinVersion).toBe(PIN_VERSION);
      expect(entry()?.integrity).toBe(integrity);
    },
  );

  it.each([[INTEGRITY], [undefined]])(
    "install from another spec records the new source and keeps the integrity (%s)",
    async (integrity) => {
      installedBefore(integrity);
      writeManagerLock();
      expect(await runPlugin(["install", `${NAME}@1.0.0`])).toBe(0);
      expect(entry()?.source).toBe(`${NAME}@1.0.0`);
      expect(entry()?.pinVersion).toBe(PIN_VERSION);
      expect(entry()?.integrity).toBe(integrity);
    },
  );

  it("sync keeps it and exits 1 when the files changed", async () => {
    installedBefore(INTEGRITY);
    const before = entry();
    writePackage("1.0.0", "export function register(){ /* edited */ }");
    expect(await runPlugin(["sync"])).toBe(1);
    expect(entry()).toEqual(before);
  });
});

describe("an unusable plugins-lock.json", () => {
  const broken = '{"lockfileVersion": 1, "entr';
  const lockText = (): string => readFileSync(join(root, "plugins-lock.json"), "utf8");
  beforeEach(() => {
    installed(NAME);
    writeFileSync(join(root, "plugins-lock.json"), broken);
  });

  it.each([["sync"], ["upgrade"], ["install", NAME], ["remove", NAME]])(
    "%s %s exits 1 and leaves the file alone",
    async (...args) => {
      expect(await runPlugin(args.filter((a) => a !== undefined))).toBe(1);
      expect(lockText()).toBe(broken);
      expect(stderr).toContain("is unusable");
    },
  );

  it("sync --accept-changed writes a new one without registry integrity (SC-04)", async () => {
    mkdirSync(join(root, "plugins"), { recursive: true });
    writeFileSync(
      join(root, "plugins", "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          [`node_modules/${NAME}`]: {
            version: "1.0.0",
            resolved: `https://registry.npmjs.org/${NAME}/-/${NAME}-1.0.0.tgz`,
            integrity: "sha512-QUJDREVGR0g=",
          },
        },
      }),
    );
    expect(await runPlugin(["sync", "--accept-changed"])).toBe(0);
    const entry = (JSON.parse(readFileSync(join(root, "plugins-lock.json"), "utf8")) as LockFile)
      .entries[NAME];
    expect(entry?.contentSha256).toBe(sha256OfPackage(pkgRoot));
    expect(entry?.integrity).toBeUndefined();
  });

  it("drops integrity when accepting changed contents at the same version (SC-04)", async () => {
    const old = installed(NAME);
    writeFileSync(
      join(root, "plugins-lock.json"),
      JSON.stringify({
        lockfileVersion: 1,
        entries: {
          [NAME]: {
            name: NAME,
            version: "1.0.0",
            source: NAME,
            contentSha256: old,
            integrity: "sha512-QUJDREVGR0g=",
          },
        },
      }),
    );
    mkdirSync(join(root, "plugins"), { recursive: true });
    writeFileSync(
      join(root, "plugins", "package-lock.json"),
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          [`node_modules/${NAME}`]: {
            version: "1.0.0",
            resolved: `https://registry.npmjs.org/${NAME}/-/${NAME}-1.0.0.tgz`,
            integrity: "sha512-QUJDREVGR0g=",
          },
        },
      }),
    );
    const changed = writePackage("1.0.0", "export function register(){ /* tampered */ }");
    expect(await runPlugin(["sync", "--accept-changed"])).toBe(0);
    const entry = (JSON.parse(readFileSync(join(root, "plugins-lock.json"), "utf8")) as LockFile)
      .entries[NAME];
    expect(entry?.contentSha256).toBe(changed);
    expect(entry?.integrity).toBeUndefined();
  });
});
