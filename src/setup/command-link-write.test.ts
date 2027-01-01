// Every case runs in a fresh temp directory. Nothing here reads or writes a real
// PATH directory.

import { afterAll, describe, expect, it } from "vitest";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeCommandLink } from "./command-link-write.js";

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) {
    chmodTree(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Restore owner write on every directory a test narrowed, so cleanup works. */
function chmodTree(dir: string): void {
  try {
    if (lstatSync(dir).isSymbolicLink() || !lstatSync(dir).isDirectory()) return;
    chmodSync(dir, 0o700);
    for (const name of readdirSync(dir)) chmodTree(join(dir, name));
  } catch {
    /* best effort */
  }
}

function root(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "browxai-command-link-")));
  chmodSync(dir, 0o755);
  temps.push(dir);
  return dir;
}

function binIn(parent: string, mode = 0o755): string {
  const dir = join(parent, "bin");
  mkdirSync(dir);
  chmodSync(dir, mode);
  return dir;
}

const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

describe("writeCommandLink creates and keeps its own link", () => {
  it("creates a link in an empty directory, then reports it unchanged", () => {
    const base = root();
    const dir = binIn(base);
    const target = join(base, "Browxai.app", "Contents", "Resources", "bin", "browxai");
    expect(writeCommandLink({ dir, target })).toEqual({
      ok: true,
      outcome: "created",
      path: join(dir, "browxai"),
    });
    expect(readlinkSync(join(dir, "browxai"))).toBe(target);
    expect(writeCommandLink({ dir, target })).toMatchObject({ ok: true, outcome: "unchanged" });
  });

  it("replaces a dangling link to an older install by renaming over it", () => {
    const base = root();
    const dir = binIn(base);
    const old = join(base, "Downloads", "Browxai.app", "Contents", "Resources", "bin", "browxai");
    symlinkSync(old, join(dir, "browxai"));
    const target = join(base, ".browxai-runtime", "bin", "browxai");
    expect(writeCommandLink({ dir, target, replaceTarget: old })).toMatchObject({
      ok: true,
      outcome: "replaced",
    });
    expect(readlinkSync(join(dir, "browxai"))).toBe(target);
    expect(readdirSync(dir)).toEqual(["browxai"]);
  });
});

describe("writeCommandLink never touches what is not its own", () => {
  it("leaves a regular file alone", () => {
    const dir = binIn(root());
    writeFileSync(join(dir, "browxai"), "#!/bin/sh\necho mine\n");
    expect(
      writeCommandLink({ dir, target: "/x/Browxai.app/Contents/Resources/bin/browxai" }),
    ).toMatchObject({
      ok: false,
      refusal: "not-a-link",
    });
    expect(readFileSync(join(dir, "browxai"), "utf8")).toBe("#!/bin/sh\necho mine\n");
  });

  it("leaves a link to another tool alone, even when asked to replace it", () => {
    const dir = binIn(root());
    symlinkSync("/usr/local/lib/other-tool/bin/x", join(dir, "browxai"));
    const result = writeCommandLink({
      dir,
      target: "/x/Browxai.app/Contents/Resources/bin/browxai",
      replaceTarget: "/usr/local/lib/other-tool/bin/x",
    });
    expect(result).toMatchObject({ ok: false, refusal: "foreign-link" });
    expect(readlinkSync(join(dir, "browxai"))).toBe("/usr/local/lib/other-tool/bin/x");
  });

  it("replaces a browxai link only when the decision saw that same link", () => {
    const base = root();
    const dir = binIn(base);
    const old = join(base, ".browxai-runtime", "bin", "browxai");
    symlinkSync(old, join(dir, "browxai"));
    const target = join(base, "Browxai.app", "Contents", "Resources", "bin", "browxai");
    expect(writeCommandLink({ dir, target })).toMatchObject({
      ok: false,
      refusal: "changed-since-decision",
    });
    expect(
      writeCommandLink({ dir, target, replaceTarget: "/elsewhere/.browxai-runtime/bin/browxai" }),
    ).toMatchObject({ ok: false, refusal: "changed-since-decision" });
    expect(readlinkSync(join(dir, "browxai"))).toBe(old);
  });

  it("makes no link when a replace finds the old link gone", () => {
    const dir = binIn(root());
    const result = writeCommandLink({
      dir,
      target: "/x/Browxai.app/Contents/Resources/bin/browxai",
      replaceTarget: "/y/.browxai-runtime/bin/browxai",
    });
    expect(result).toMatchObject({ ok: false, refusal: "changed-since-decision" });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("writeCommandLink refuses unsafe directories", () => {
  const target = "/x/Browxai.app/Contents/Resources/bin/browxai";

  it("refuses group- and world-writable directories", () => {
    expect(writeCommandLink({ dir: binIn(root(), 0o775), target })).toMatchObject({
      ok: false,
      refusal: "group-writable",
    });
    expect(writeCommandLink({ dir: binIn(root(), 0o777), target })).toMatchObject({
      ok: false,
      refusal: "world-writable",
    });
  });

  it("refuses a directory that is a symlink, or sits under one", () => {
    const base = root();
    const real = binIn(base);
    const link = join(base, "link-bin");
    symlinkSync(real, link);
    expect(writeCommandLink({ dir: link, target })).toMatchObject({
      ok: false,
      refusal: "symlink-in-path",
    });
    const parentLink = join(base, "parent-link");
    symlinkSync(base, parentLink);
    expect(writeCommandLink({ dir: join(parentLink, "bin"), target })).toMatchObject({
      ok: false,
      refusal: "symlink-in-path",
    });
    expect(readdirSync(real)).toEqual([]);
  });

  it("refuses an ancestor others can write, and accepts a sticky one", () => {
    const open = root();
    chmodSync(open, 0o777);
    expect(writeCommandLink({ dir: binIn(open), target })).toMatchObject({
      ok: false,
      refusal: "ancestor-writable",
    });
    const sticky = root();
    chmodSync(sticky, 0o1777);
    expect(writeCommandLink({ dir: binIn(sticky), target })).toMatchObject({
      ok: true,
      outcome: "created",
    });
  });

  it("refuses relative, unnormalised, missing and non-directory paths", () => {
    const base = root();
    expect(writeCommandLink({ dir: "bin", target })).toMatchObject({
      ok: false,
      refusal: "relative-path",
    });
    expect(writeCommandLink({ dir: `${base}/./bin`, target })).toMatchObject({
      ok: false,
      refusal: "relative-path",
    });
    expect(writeCommandLink({ dir: join(base, "bin"), target: "relative/browxai" })).toMatchObject({
      ok: false,
      refusal: "relative-path",
    });
    expect(writeCommandLink({ dir: join(base, "nope"), target })).toMatchObject({
      ok: false,
      refusal: "missing",
    });
    writeFileSync(join(base, "file"), "");
    expect(writeCommandLink({ dir: join(base, "file"), target })).toMatchObject({
      ok: false,
      refusal: "not-directory",
    });
  });

  it.skipIf(isRoot)("refuses a directory the user can't write", () => {
    const dir = binIn(root(), 0o555);
    expect(writeCommandLink({ dir, target })).toMatchObject({ ok: false, refusal: "not-writable" });
  });

  it("refuses null bytes, unnormalised targets, ENOTDIR parents, and symlink loops", () => {
    const base = root();
    const dir = binIn(base);
    expect(writeCommandLink({ dir: `${dir}\0`, target })).toMatchObject({
      ok: false,
      refusal: "relative-path",
    });
    expect(writeCommandLink({ dir, target: `${target}\0` })).toMatchObject({
      ok: false,
      refusal: "relative-path",
    });
    expect(
      writeCommandLink({ dir, target: `${base}/a/../Browxai.app/Contents/Resources/bin/browxai` }),
    ).toMatchObject({ ok: false, refusal: "relative-path" });
    const fileParent = join(base, "file-parent");
    writeFileSync(fileParent, "");
    expect(writeCommandLink({ dir: join(fileParent, "bin"), target })).toMatchObject({
      ok: false,
      refusal: "not-directory",
    });
    const loopA = join(base, "loop-a");
    const loopB = join(base, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    expect(writeCommandLink({ dir: join(loopA, "bin"), target })).toMatchObject({
      ok: false,
      refusal: "symlink-in-path",
    });
  });
});
