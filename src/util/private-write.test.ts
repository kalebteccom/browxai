// Files that hold cookies, tokens or session content are written owner-only,
// and an existing file or directory that is looser is tightened on write.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { log } from "./logging.js";
import {
  ensurePrivateDir,
  ensurePrivateParent,
  tightenMode,
  writePrivateFile,
} from "./private-write.js";

/** A path whose chmod/fchmod fails as it does for an entry another user owns. */
const foreign = vi.hoisted(() => ({ path: "", fds: new Set<number>() }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (p: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
      const fd = (actual.openSync as (...a: unknown[]) => number)(p, ...rest);
      if (foreign.path && p === foreign.path) foreign.fds.add(fd);
      return fd;
    },
    closeSync: (fd: number) => {
      foreign.fds.delete(fd);
      actual.closeSync(fd);
    },
    fchmodSync: (fd: number, mode: number) => {
      if (foreign.fds.has(fd)) {
        throw Object.assign(new Error(`EPERM: operation not permitted, fchmod`), {
          code: "EPERM",
        });
      }
      actual.fchmodSync(fd, mode);
    },
    chmodSync: (p: string, mode: number) => {
      if (foreign.path && p === foreign.path) {
        throw Object.assign(new Error(`EPERM: operation not permitted, chmod '${p}'`), {
          code: "EPERM",
        });
      }
      actual.chmodSync(p, mode);
    },
  };
});

const mode = (p: string) => statSync(p).mode & 0o777;

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "browx-private-"));
});
afterEach(() => {
  foreign.path = "";
  foreign.fds.clear();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("owner-only writes (POSIX)", () => {
  it("creates a directory 0700 and a file 0600", () => {
    const dir = join(tmp, "a", "b");
    ensurePrivateDir(dir);
    expect(mode(dir)).toBe(0o700);
    expect(writePrivateFile(join(dir, "f.json"), "{}")).toBe(true);
    expect(mode(join(dir, "f.json"))).toBe(0o600);
  });

  it("tightens an existing directory and file that are looser", () => {
    const dir = join(tmp, "d");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const file = join(dir, "f");
    writeFileSync(file, "old");
    chmodSync(file, 0o644);
    ensurePrivateDir(dir);
    writePrivateFile(file, "new");
    expect(mode(dir)).toBe(0o700);
    expect(mode(file)).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("new");
  });

  it("leaves an existing parent directory's mode alone", () => {
    const parent = join(tmp, "p");
    mkdirSync(parent);
    chmodSync(parent, 0o755);
    ensurePrivateDir(join(parent, "child"));
    expect(mode(parent)).toBe(0o755);
  });

  it("creates a missing parent 0700 and leaves an existing one alone", () => {
    const chosen = join(tmp, "chosen");
    mkdirSync(chosen);
    chmodSync(chosen, 0o755);
    ensurePrivateParent(chosen);
    expect(mode(chosen)).toBe(0o755);
    ensurePrivateParent(join(chosen, "made"));
    expect(mode(join(chosen, "made"))).toBe(0o700);
  });

  it("does not chmod through a link", () => {
    const target = join(tmp, "target");
    writeFileSync(target, "x");
    chmodSync(target, 0o644);
    symlinkSync(target, join(tmp, "link"));
    tightenMode(join(tmp, "link"), 0o600);
    expect(mode(target)).toBe(0o644);
  });

  it("refuses to write through a symlink (O_NOFOLLOW)", () => {
    const target = join(tmp, "target");
    writeFileSync(target, "keep");
    const link = join(tmp, "link");
    symlinkSync(target, link);
    expect(() => writePrivateFile(link, "clobber")).toThrow();
    expect(readFileSync(target, "utf8")).toBe("keep");
  });

  it("still writes a file and uses a directory it may not chmod, and warns once for each", () => {
    const warn = vi.spyOn(log, "warn").mockImplementation(() => undefined);
    const dir = join(tmp, "theirs");
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const file = join(dir, "f.json");
    writeFileSync(file, "old");
    chmodSync(file, 0o644);
    foreign.path = dir;
    ensurePrivateDir(dir);
    foreign.path = file;
    // Two attempts per write, one warning for the file.
    expect(writePrivateFile(file, "new")).toBe(false);
    // The log names it once, and the caller hears of it every time.
    expect(tightenMode(file, 0o600)).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("new");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0]?.[0])).toContain(dir);
    expect(String(warn.mock.calls[1]?.[0])).toContain(file);
  });

  it("does nothing on win32", () => {
    const file = join(tmp, "w");
    writeFileSync(file, "x");
    chmodSync(file, 0o644);
    tightenMode(file, 0o600, "win32");
    expect(mode(file)).toBe(0o644);
  });
});
