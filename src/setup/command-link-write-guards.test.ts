// Two guards in the checked writer: the directory descriptor is closed when a
// check after the open throws, and a directory that vanishes during the write is
// a refusal. Both are driven by failing one filesystem call in a temp directory.

import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const failures = vi.hoisted(() => ({
  fstat: false,
  lstatDir: undefined as { dir: string; code: string } | undefined,
  closed: 0,
  vanishAfterLink: undefined as string | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    fstatSync: (fd: number) => {
      if (failures.fstat) throw Object.assign(new Error("fstat failed"), { code: "EIO" });
      return real.fstatSync(fd);
    },
    lstatSync: (path: string, ...rest: unknown[]) => {
      const f = failures.lstatDir;
      if (f && path === f.dir) {
        throw Object.assign(new Error("gone"), { code: f.code });
      }
      return (real.lstatSync as (p: string, ...r: unknown[]) => unknown)(path, ...rest);
    },
    symlinkSync: (target: string, path: string) => {
      real.symlinkSync(target, path);
      if (failures.vanishAfterLink) {
        failures.lstatDir = { dir: failures.vanishAfterLink, code: "ENOENT" };
      }
    },
    closeSync: (fd: number) => {
      failures.closed += 1;
      return real.closeSync(fd);
    },
  };
});

const { writeCommandLink } = await import("./command-link-write.js");

const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  failures.fstat = false;
  failures.lstatDir = undefined;
  failures.closed = 0;
  failures.vanishAfterLink = undefined;
});

function tempDir(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "browxai-link-guards-")));
  temps.push(dir);
  return dir;
}

describe("writeCommandLink guards", () => {
  it("closes the directory descriptor when a check after the open throws", () => {
    const dir = tempDir();
    failures.fstat = true;
    const closedBefore = failures.closed;
    expect(() => writeCommandLink({ dir, target: join(dir, "x") })).toThrow("fstat failed");
    // One close for the failed check. The caller never got a descriptor to close.
    expect(failures.closed - closedBefore).toBe(1);
  });

  it("refuses with directory-changed when the directory vanishes during the write", () => {
    const dir = tempDir();
    const target = join(dir, "app", "Contents", "Resources", "bin", "browxai");
    // The link is made, then the path stops naming a directory.
    failures.vanishAfterLink = dir;
    const result = writeCommandLink({ dir, target });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusal).toBe("directory-changed");
  });
});
