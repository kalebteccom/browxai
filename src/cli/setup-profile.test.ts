import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendToShellProfile, shellProfilePath } from "./setup-profile.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-profile-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("shellProfilePath", () => {
  it("picks ~/.zshrc for zsh, ~/.bashrc for bash, and ~/.profile otherwise", () => {
    expect(shellProfilePath({ SHELL: "/bin/zsh" }, "/home/u")).toBe(join("/home/u", ".zshrc"));
    expect(shellProfilePath({ SHELL: "/usr/bin/bash" }, "/home/u")).toBe(
      join("/home/u", ".bashrc"),
    );
    expect(shellProfilePath({ SHELL: "/bin/sh" }, "/home/u")).toBe(join("/home/u", ".profile"));
    expect(shellProfilePath({}, "/home/u")).toBe(join("/home/u", ".profile"));
  });
});

describe("appendToShellProfile", () => {
  const exportLine = 'export PATH="$HOME/.local/bin:$PATH"';

  it("creates a missing profile and appends the line once", () => {
    const dir = makeTempDir();
    const file = join(dir, ".zshrc");
    const first = appendToShellProfile(file, exportLine);
    expect(first).toEqual({ ok: true, status: "added", path: file });
    expect(readFileSync(file, "utf8")).toBe(`${exportLine}\n`);

    const second = appendToShellProfile(file, exportLine);
    expect(second).toEqual({ ok: true, status: "already-present", path: file });
    expect(readFileSync(file, "utf8")).toBe(`${exportLine}\n`);
  });

  it("adds a leading newline when the existing file has no trailing newline", () => {
    const dir = makeTempDir();
    const file = join(dir, ".bashrc");
    writeFileSync(file, "alias ll='ls -la'");
    expect(appendToShellProfile(file, exportLine)).toEqual({
      ok: true,
      status: "added",
      path: file,
    });
    expect(readFileSync(file, "utf8")).toBe(`alias ll='ls -la'\n${exportLine}\n`);
  });

  it("refuses symlinks, directories, another owner, and multiline strings", () => {
    const dir = makeTempDir();
    const real = join(dir, "real");
    writeFileSync(real, "");
    const link = join(dir, ".zshrc");
    symlinkSync(real, link);
    expect(appendToShellProfile(link, exportLine).ok).toBe(false);

    const sub = join(dir, "subdir");
    mkdirSync(sub);
    expect(appendToShellProfile(sub, exportLine).ok).toBe(false);

    expect(appendToShellProfile(real, exportLine, 999999).ok).toBe(false);
    expect(appendToShellProfile(real, "line1\nline2").ok).toBe(false);
    expect(appendToShellProfile(real, "   ").ok).toBe(false);
  });
});
