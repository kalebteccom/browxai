// Pins written by the first hash algorithm. The expected hashes are spelled out from
// the bytes that algorithm read, so a change to `legacy-pin.ts` fails here.

import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { log } from "../util/logging.js";
import { checkPin, inspectPin, renewPins } from "./content-pin.js";
import { legacySha256OfPackage } from "./legacy-pin.js";
import {
  inspectLock,
  PIN_VERSION,
  sha256OfPackage,
  type LockEntry,
  type LockFile,
} from "./lock-store.js";
import { pluginPaths } from "./resolver.js";

const NAME = "@browxai/plugin-a";
const PKG_JSON = JSON.stringify({
  name: NAME,
  version: "1.0.0",
  main: "index.js",
  files: ["lib", "README.md"],
  browxai: { apiVersion: "1.0.0", namespace: "a", register: "index.js" },
});
const INDEX = "export function register() {}";

let root: string;
let pkgRoot: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browxai-pin-"));
  pkgRoot = join(root, "plugins", "node_modules", NAME);
  mkdirSync(join(pkgRoot, "lib"), { recursive: true });
  writeFileSync(join(pkgRoot, "package.json"), PKG_JSON);
  writeFileSync(join(pkgRoot, "index.js"), INDEX);
  writeFileSync(join(pkgRoot, "lib", "one.js"), "1");
  vi.spyOn(log, "info").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** The first algorithm, written out for this package: no README.md on disk. */
function firstPin(): string {
  return createHash("sha256")
    .update(PKG_JSON)
    .update("index.js")
    .update(INDEX)
    .update("lib/one.js")
    .update("1")
    .digest("hex");
}

const entryWith = (over: Partial<LockEntry>): LockEntry => ({
  name: NAME,
  version: "1.0.0",
  source: NAME,
  contentSha256: firstPin(),
  integrity: "sha512-QUJDREVGR0g=",
  ...over,
});

function writeLockFile(entry: LockEntry): void {
  const lock: LockFile = { lockfileVersion: 1, entries: { [NAME]: entry } };
  writeFileSync(join(root, "plugins-lock.json"), JSON.stringify(lock));
}
const storedEntry = (): LockEntry | undefined =>
  (JSON.parse(readFileSync(join(root, "plugins-lock.json"), "utf8")) as LockFile).entries[NAME];

describe("checkPin", () => {
  it("keeps the first algorithm as it was", () => {
    expect(legacySha256OfPackage(pkgRoot)).toBe(firstPin());
    expect(sha256OfPackage(pkgRoot)).not.toBe(firstPin());
  });

  it("matches a current pin, with or without its version", () => {
    const contentSha256 = sha256OfPackage(pkgRoot);
    expect(checkPin(entryWith({ contentSha256, pinVersion: PIN_VERSION }), pkgRoot)).toEqual({});
    expect(checkPin(entryWith({ contentSha256 }), pkgRoot)).toEqual({});
  });

  it("matches a pin of the first algorithm and gives the current hash", () => {
    expect(checkPin(entryWith({}), pkgRoot)).toEqual({ renewed: sha256OfPackage(pkgRoot) });
  });

  it("reports a changed file under either algorithm", () => {
    const current = entryWith({ contentSha256: sha256OfPackage(pkgRoot), pinVersion: PIN_VERSION });
    const first = entryWith({});
    writeFileSync(join(pkgRoot, "index.js"), "changed");
    expect(checkPin(first, pkgRoot).mismatch?.blocks).toBe(true);
    expect(checkPin(first, pkgRoot).renewed).toBeUndefined();
    expect(checkPin(current, pkgRoot).mismatch?.blocks).toBe(true);
  });

  it("does not read a first-algorithm hash under a stated version", () => {
    for (const pinVersion of [PIN_VERSION, 1, 3]) {
      expect(checkPin(entryWith({ pinVersion }), pkgRoot).mismatch).toBeDefined();
    }
    const contentSha256 = sha256OfPackage(pkgRoot);
    expect(checkPin(entryWith({ contentSha256, pinVersion: 3 }), pkgRoot).mismatch).toBeDefined();
  });

  it.skipIf(process.platform === "win32")(
    "reports a package the current algorithm refuses, even when the older pin matches",
    () => {
      symlinkSync(tmpdir(), join(pkgRoot, "out"));
      expect(legacySha256OfPackage(pkgRoot)).toBe(firstPin());
      expect(checkPin(entryWith({}), pkgRoot).mismatch?.onDisk).toBe("(unreadable)");
    },
  );
});

describe("renewPins", () => {
  const paths = () => pluginPaths(root);

  it("replaces the hash and keeps the source and integrity", () => {
    writeLockFile(entryWith({}));
    const { refusal, renewal } = inspectPin(inspectLock(paths()), NAME, pkgRoot);
    expect(refusal).toBeUndefined();
    renewPins(paths(), [renewal!]);
    expect(storedEntry()).toEqual(
      entryWith({ contentSha256: sha256OfPackage(pkgRoot), pinVersion: PIN_VERSION }),
    );
    expect(inspectPin(inspectLock(paths()), NAME, pkgRoot)).toEqual({});
  });

  it("leaves an entry that changed since it was checked", () => {
    const other = entryWith({ contentSha256: "a".repeat(64) });
    writeLockFile(other);
    renewPins(paths(), [{ name: NAME, from: firstPin(), to: sha256OfPackage(pkgRoot) }]);
    expect(storedEntry()).toEqual(other);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "logs a lock it cannot write and keeps the older pin",
    () => {
      const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
      writeLockFile(entryWith({}));
      chmodSync(root, 0o500);
      try {
        renewPins(paths(), [{ name: NAME, from: firstPin(), to: sha256OfPackage(pkgRoot) }]);
      } finally {
        chmodSync(root, 0o700);
      }
      expect(warn).toHaveBeenCalledTimes(1);
      expect(storedEntry()).toEqual(entryWith({}));
    },
  );
});
