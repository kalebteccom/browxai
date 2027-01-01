import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { writeFallbackCommandLink } from "./doctor-command-link.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("writeFallbackCommandLink", () => {
  it("creates missing real fallback directories and writes the command link", () => {
    const root = makeTempDir("browxai-fallback-ok-");
    const target = join(root, "browxai-bin");
    writeFileSync(target, "#!/bin/sh\n", { mode: 0o755 });
    const fallback = join(root, "home", ".local", "bin");

    const res = writeFallbackCommandLink(fallback, target);
    expect(res).toEqual({ ok: true, outcome: "created", path: join(fallback, "browxai") });
    expect(lstatSync(join(fallback, "browxai")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(fallback, "browxai"))).toBe(target);
  });

  it("refuses when the fallback directory itself is a symlink (no bypass via realpathSync)", () => {
    const root = makeTempDir("browxai-fallback-sym-dir-");
    const target = join(root, "browxai-bin");
    writeFileSync(target, "#!/bin/sh\n", { mode: 0o755 });
    const otherDir = join(root, "other-dir");
    mkdirSync(otherDir, { mode: 0o755 });
    const localDir = join(root, ".local");
    mkdirSync(localDir, { mode: 0o755 });
    const fallback = join(localDir, "bin");
    symlinkSync(otherDir, fallback);

    const res = writeFallbackCommandLink(fallback, target);
    expect(res).toEqual({
      ok: false,
      refusal: "symlink-in-path",
      path: join(fallback, "browxai"),
    });
    expect(existsSync(join(otherDir, "browxai"))).toBe(false);
  });

  it("refuses when a parent directory is a symlink and does not create child dirs inside target", () => {
    const root = makeTempDir("browxai-fallback-sym-parent-");
    const target = join(root, "browxai-bin");
    writeFileSync(target, "#!/bin/sh\n", { mode: 0o755 });
    const otherDir = join(root, "other-dir");
    mkdirSync(otherDir, { mode: 0o755 });
    const localDir = join(root, ".local");
    symlinkSync(otherDir, localDir);
    const fallback = join(localDir, "bin");

    const res = writeFallbackCommandLink(fallback, target);
    expect(res).toEqual({
      ok: false,
      refusal: "symlink-in-path",
      path: join(fallback, "browxai"),
    });
    expect(existsSync(join(otherDir, "bin"))).toBe(false);
  });

  it("refuses dangling symlinks, relative paths, and non-directory ancestors", () => {
    const root = makeTempDir("browxai-fallback-edge-");
    const target = join(root, "browxai-bin");
    writeFileSync(target, "#!/bin/sh\n", { mode: 0o755 });

    const dangling = join(root, "dangling-bin");
    symlinkSync(join(root, "does-not-exist"), dangling);
    expect(writeFallbackCommandLink(dangling, target)).toEqual({
      ok: false,
      refusal: "symlink-in-path",
      path: join(dangling, "browxai"),
    });

    expect(writeFallbackCommandLink(".local/bin", target)).toEqual({
      ok: false,
      refusal: "relative-path",
      path: join(".local/bin", "browxai"),
    });

    const uncreated = join(root, "never-created", ".local", "bin");
    expect(writeFallbackCommandLink(uncreated, "relative/browxai")).toEqual({
      ok: false,
      refusal: "relative-path",
      path: join(uncreated, "browxai"),
    });
    expect(existsSync(join(root, "never-created"))).toBe(false);

    const regularFile = join(root, "not-a-dir");
    writeFileSync(regularFile, "x");
    const underFile = join(regularFile, "bin");
    expect(writeFallbackCommandLink(underFile, target)).toEqual({
      ok: false,
      refusal: "not-directory",
      path: join(underFile, "browxai"),
    });
  });
});
