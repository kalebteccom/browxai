// The init writer under fault injection: a failed write and its cleanup, a
// symlink swapped in after the check, and a target replaced after the check.
// Real files in a temp directory; only the write call is wrapped, so a test can
// fail it or race it at an exact point.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planScaffold, type ScaffoldPlan } from "./scaffold.js";
import {
  REAL_WRITE_OPS,
  resolveTarget,
  targetIdentity,
  writePlan,
  type WriteOps,
} from "./init-write.js";

let root: string;
let outside: string;
let plan: ScaffoldPlan;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browxai-plugin-write-"));
  outside = mkdtempSync(join(tmpdir(), "browxai-plugin-write-outside-"));
  const planned = planScaffold("browxai-plugin-notes");
  if (!planned.ok) throw new Error(planned.error);
  plan = planned.plan;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

/** Real ops, except that `hook(callIndex, path)` runs before each file write and may throw. */
function opsWithHook(hook: (call: number, path: string) => void): WriteOps {
  let call = 0;
  return {
    ...REAL_WRITE_OPS,
    writeFile(path, content, created) {
      call += 1;
      hook(call, path);
      REAL_WRITE_OPS.writeFile(path, content, created);
    },
  };
}

const run = (target: string, ops: WriteOps, expected = targetIdentity(target)) =>
  writePlan(plan, target, root, expected, ops);

describe("writePlan: failure and cleanup", () => {
  it("removes the files and directories a failed run created", () => {
    const target = join(root, "fresh", "plugin");
    const error = run(
      target,
      opsWithHook((call) => {
        if (call === 4) throw new Error("disk full");
      }),
    );
    expect(error).toBe("disk full");
    expect(existsSync(join(root, "fresh", "plugin"))).toBe(false);
    expect(existsSync(join(root, "fresh"))).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  it("keeps a pre-existing empty target and empties it", () => {
    const target = join(root, "empty");
    mkdirSync(target);
    const error = run(
      target,
      opsWithHook((call) => {
        if (call === 7) throw new Error("boom");
      }),
    );
    expect(error).toBe("boom");
    expect(readdirSync(target)).toEqual([]);
  });

  it("removes a file that was created and then failed to write", () => {
    const target = join(root, "plugin");
    const error = run(target, {
      ...REAL_WRITE_OPS,
      writeFile(path, _content, created) {
        REAL_WRITE_OPS.writeFile(path, "", created);
        throw new Error("short write");
      },
    });
    expect(error).toBe("short write");
    expect(readdirSync(root)).toEqual([]);
  });

  it("does not touch a file it did not create", () => {
    const target = join(root, "plugin");
    mkdirSync(target);
    const error = run(
      target,
      opsWithHook((call, path) => {
        // A racer creates the second file first, so the exclusive create fails.
        if (call === 2) writeFileSync(path, "theirs");
      }),
    );
    expect(error).toMatch(/EEXIST/);
    expect(readFileSync(join(target, "tsconfig.json"), "utf8")).toBe("theirs");
    expect(existsSync(join(target, "package.json"))).toBe(false);
  });

  it("writes the whole tree when nothing fails", () => {
    const target = join(root, "ok");
    expect(run(target, REAL_WRITE_OPS)).toBeUndefined();
    expect(readdirSync(join(target, "src")).sort()).toEqual(["index.test.ts", "index.ts"]);
  });
});

const symlinks = process.platform === "win32" ? it.skip : it;
const skipNote = " (skipped on win32: creating symlinks needs elevated rights there)";

describe("writePlan: symlinks swapped in mid-run", () => {
  symlinks(`skips cleanup once the target became a symlink${skipNote}`, () => {
    for (const name of ["package.json", "tsconfig.json", "README.md"]) {
      writeFileSync(join(outside, name), "outside");
    }
    const target = join(root, "plugin");
    const error = run(
      target,
      opsWithHook((call) => {
        if (call === 3) {
          renameSync(target, `${target}.moved`);
          symlinkSync(outside, target);
          throw new Error("raced");
        }
      }),
    );
    expect(error).toMatch(/^raced; left in place: /);
    expect(error).toContain(join(target, "package.json"));
    for (const name of ["package.json", "tsconfig.json", "README.md"]) {
      expect(readFileSync(join(outside, name), "utf8")).toBe("outside");
    }
    expect(readdirSync(`${target}.moved`).sort()).toEqual(["package.json", "tsconfig.json"]);
  });

  symlinks(`does not unlink a file swapped for a symlink${skipNote}`, () => {
    const decoy = join(outside, "decoy.txt");
    writeFileSync(decoy, "outside");
    const target = join(root, "plugin");
    const error = run(
      target,
      opsWithHook((call) => {
        if (call === 3) {
          unlinkSync(join(target, "package.json"));
          symlinkSync(decoy, join(target, "package.json"));
          throw new Error("raced");
        }
      }),
    );
    // The swapped file stays, and so does the directory that still holds it.
    expect(error).toBe(`raced; left in place: ${join(target, "package.json")}, ${target}`);
    expect(readFileSync(decoy, "utf8")).toBe("outside");
    expect(readdirSync(target)).toEqual(["package.json"]);
  });

  symlinks(`refuses a subdirectory that became a symlink${skipNote}`, () => {
    const target = join(root, "plugin");
    const error = run(
      target,
      opsWithHook((call) => {
        // After package.json, a racer plants `src` as a link out of the target.
        if (call === 2) symlinkSync(outside, join(target, "src"));
      }),
    );
    expect(error).toMatch(/is not a real directory/);
    expect(readdirSync(outside)).toEqual([]);
  });

  symlinks(`refuses a target swapped for a symlink before the first write${skipNote}`, () => {
    const target = join(root, "plugin");
    mkdirSync(target);
    const expected = targetIdentity(target);
    rmSync(target, { recursive: true });
    symlinkSync(outside, target);
    expect(writePlan(plan, target, root, expected, REAL_WRITE_OPS)).toMatch(/not a real directory/);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("writePlan: the target changed after the check", () => {
  it("refuses a different directory at the same path", () => {
    const target = join(root, "plugin");
    mkdirSync(target);
    const expected = targetIdentity(target);
    renameSync(target, `${target}.old`);
    mkdirSync(target);
    expect(writePlan(plan, target, root, expected, REAL_WRITE_OPS)).toMatch(/was replaced/);
    expect(readdirSync(target)).toEqual([]);
    expect(readdirSync(`${target}.old`)).toEqual([]);
  });

  it("refuses a target that filled up after the check", () => {
    const target = join(root, "plugin");
    mkdirSync(target);
    const expected = targetIdentity(target);
    writeFileSync(join(target, "late.txt"), "mine");
    expect(writePlan(plan, target, root, expected, REAL_WRITE_OPS)).toMatch(/not empty/);
    expect(readdirSync(target)).toEqual(["late.txt"]);
  });

  it("refuses a pre-existing target when expected is undefined (SC-15)", () => {
    const target = join(root, "appeared");
    mkdirSync(target);
    expect(writePlan(plan, target, root, undefined, REAL_WRITE_OPS)).toMatch(/already exists/);
    expect(readdirSync(target)).toEqual([]);
  });

  it("refuses backslash, forward-slash, and mixed-slash UNC paths in resolveTarget", () => {
    for (const unc of [
      "\\\\server\\share\\plugin",
      "//server/share/plugin",
      "\\/server\\share\\plugin",
      "/\\server/share/plugin",
    ]) {
      const res = resolveTarget(unc, root);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toMatch(/UNC or Windows device path/);
    }
  });
});
