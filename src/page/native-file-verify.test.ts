import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveWorkspaceWriteFilePath } from "../util/workspace.js";
import {
  assertNoSymlinkSegmentsUnderRoot,
  assertNotExistingDir,
  verifyPulledLocalFile,
} from "./native-file-verify.js";

const dirs: string[] = [];

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "browx-file-verify-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("resolveWorkspaceWriteFilePath", () => {
  it("rejects the workspace root itself and accepts files inside it", () => {
    const root = makeTempDir();
    expect(() => resolveWorkspaceWriteFilePath(root, ".", "pdf_save")).toThrow(/workspace root/);
    expect(() => resolveWorkspaceWriteFilePath(root, "./", "pdf_save")).toThrow(/workspace root/);
    expect(() => resolveWorkspaceWriteFilePath(root, root, "pdf_save")).toThrow(/workspace root/);
    expect(resolveWorkspaceWriteFilePath(root, "out/report.pdf", "pdf_save")).toBe(
      join(root, "out", "report.pdf"),
    );
  });
});

describe("native-file-verify helpers", () => {
  it("rejects existing directories and ignores missing paths", () => {
    const root = makeTempDir();
    const dir = join(root, "existing");
    mkdirSync(dir);
    expect(() => assertNotExistingDir(dir, "is a dir")).toThrow(/is a dir/);
    expect(() => assertNotExistingDir(join(root, "missing"), "is a dir")).not.toThrow();
  });

  it("refuses symlink segments inside the workspace and paths outside it", () => {
    const root = makeTempDir();
    const outside = makeTempDir();
    const linkDir = join(root, "link");
    symlinkSync(outside, linkDir);
    expect(() => assertNoSymlinkSegmentsUnderRoot(root, join(linkDir, "f.txt"))).toThrow(
      /native-file-symlink-refused/,
    );
    expect(() => assertNoSymlinkSegmentsUnderRoot(root, join(outside, "f.txt"))).toThrow(
      /outside root/,
    );
    expect(() => assertNoSymlinkSegmentsUnderRoot(root, join(root, "ok", "f.txt"))).not.toThrow();
  });

  it("verifies pulled regular files, tightens permissions, and deletes oversized or symlinked targets", () => {
    const root = makeTempDir();
    const okFile = join(root, "ok.bin");
    writeFileSync(okFile, "hello");
    if (process.platform !== "win32") chmodSync(okFile, 0o644);
    expect(verifyPulledLocalFile(root, okFile, 1024)).toBe(5);
    if (process.platform !== "win32") {
      expect(statSync(okFile).mode & 0o777).toBe(0o600);
    }

    const bigFile = join(root, "big.bin");
    writeFileSync(bigFile, "0123456789");
    expect(() => verifyPulledLocalFile(root, bigFile, 5)).toThrow(/native-file-too-large/);
    expect(existsSync(bigFile)).toBe(false);

    const link = join(root, "sym.bin");
    symlinkSync(okFile, link);
    expect(() => verifyPulledLocalFile(root, link, 1024)).toThrow(/native-file-symlink-refused/);
    expect(lstatSync(link, { throwIfNoEntry: false })).toBeUndefined();
    expect(existsSync(okFile)).toBe(true);

    const dir = join(root, "subdir");
    mkdirSync(dir);
    expect(() => verifyPulledLocalFile(root, dir, 1024)).toThrow(/native-file-not-regular/);
  });

  it("leaves a refused target in place when its parent path leaves the root", () => {
    const root = makeTempDir();
    const outside = makeTempDir();
    const outsideFile = join(outside, "big.bin");
    writeFileSync(outsideFile, "0123456789");
    symlinkSync(outside, join(root, "link"));
    for (const target of [join(root, "link", "big.bin"), outsideFile]) {
      expect(() => verifyPulledLocalFile(root, target, 5)).toThrow(/native-file-too-large/);
      expect(existsSync(outsideFile)).toBe(true);
    }
  });
});
