// Files that hold cookies, tokens or session content are written owner-only,
// and an existing file or directory that is looser is tightened on write.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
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
import { ensurePrivateDir, tightenMode, writePrivateFile } from "./private-write.js";

const mode = (p: string) => statSync(p).mode & 0o777;

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "browx-private-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("owner-only writes (POSIX)", () => {
  it("creates a directory 0700 and a file 0600", () => {
    const dir = join(tmp, "a", "b");
    ensurePrivateDir(dir);
    expect(mode(dir)).toBe(0o700);
    writePrivateFile(join(dir, "f.json"), "{}");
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

  it("does not chmod through a link", () => {
    const target = join(tmp, "target");
    writeFileSync(target, "x");
    chmodSync(target, 0o644);
    symlinkSync(target, join(tmp, "link"));
    tightenMode(join(tmp, "link"), 0o600);
    expect(mode(target)).toBe(0o644);
  });

  it("does nothing on win32", () => {
    const file = join(tmp, "w");
    writeFileSync(file, "x");
    chmodSync(file, 0o644);
    tightenMode(file, 0o600, "win32");
    expect(mode(file)).toBe(0o644);
  });
});
