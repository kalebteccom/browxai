import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  commandOnPath,
  isTransientPathEntry,
  realExecutable,
  realPaths,
  type ShortCommandInput,
} from "./short-command.js";

const OWN = "/usr/local/lib/node_modules/browxai/dist/cli.js";

/** A lookup over a fixed map of `<dir>/browxai` to its real path. */
function input(path: string, found: Record<string, string>, own = [OWN]): ShortCommandInput {
  return { pathValue: path, platform: "darwin", own, lookup: (p) => found[p] };
}

describe("commandOnPath", () => {
  it("is true when the first browxai on PATH is this install", () => {
    expect(commandOnPath(input("/usr/bin:/usr/local/bin", { "/usr/local/bin/browxai": OWN }))).toBe(
      true,
    );
  });

  it("is false when the first browxai is another install, even if this one comes later", () => {
    const found = { "/opt/a/browxai": "/opt/a/other.js", "/usr/local/bin/browxai": OWN };
    expect(commandOnPath(input("/opt/a:/usr/local/bin", found))).toBe(false);
  });

  it("is false when no browxai is on PATH, or PATH is unset or empty", () => {
    expect(commandOnPath(input("/usr/bin:/bin", {}))).toBe(false);
    expect(commandOnPath({ ...input("", {}), pathValue: undefined })).toBe(false);
    expect(commandOnPath(input("", {}))).toBe(false);
  });

  it("skips empty, relative and package-runner entries", () => {
    const found = {
      "./browxai": OWN,
      "/p/node_modules/.bin/browxai": OWN,
      "/h/.npm/_npx/abc/node_modules/.bin/browxai": OWN,
    };
    expect(
      commandOnPath(input("::.:/p/node_modules/.bin:/h/.npm/_npx/abc/node_modules/.bin", found)),
    ).toBe(false);
  });

  it("matches the runtime launcher or the app wrapper as well as cli.js", () => {
    const shim = "/home/u/.browxai-runtime/bin/browxai";
    expect(
      commandOnPath(input("/home/u/.local/bin", { "/home/u/.local/bin/browxai": shim }, [shim])),
    ).toBe(true);
  });

  it("is false on Windows and with nothing to match", () => {
    const found = { "/usr/local/bin/browxai": OWN };
    expect(commandOnPath({ ...input("/usr/local/bin", found), platform: "win32" })).toBe(false);
    expect(commandOnPath(input("/usr/local/bin", found, []))).toBe(false);
  });
});

describe("isTransientPathEntry", () => {
  it("knows node_modules/.bin and the npx cache", () => {
    expect(isTransientPathEntry("/repo/node_modules/.bin")).toBe(true);
    expect(isTransientPathEntry("/repo/node_modules/.bin/")).toBe(true);
    expect(isTransientPathEntry("/h/.npm/_npx/1a2b/node_modules/.bin")).toBe(true);
    expect(isTransientPathEntry("/usr/local/bin")).toBe(false);
    expect(isTransientPathEntry("/home/u/.local/bin")).toBe(false);
  });
});

describe("realExecutable and realPaths", () => {
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("follows a link to an executable file, and refuses a plain file or a folder", () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "browxai-short-")));
    const target = join(dir, "cli.js");
    writeFileSync(target, "#!/usr/bin/env node\n");
    chmodSync(target, 0o755);
    mkdirSync(join(dir, "bin"));
    symlinkSync(target, join(dir, "bin", "browxai"));
    expect(realExecutable(join(dir, "bin", "browxai"))).toBe(target);
    writeFileSync(join(dir, "plain"), "");
    chmodSync(join(dir, "plain"), 0o644);
    expect(realExecutable(join(dir, "plain"))).toBeUndefined();
    expect(realExecutable(join(dir, "bin"))).toBeUndefined();
    expect(realExecutable(join(dir, "missing"))).toBeUndefined();
    expect(realPaths([join(dir, "bin", "browxai"), undefined, join(dir, "missing")])).toEqual([
      target,
    ]);
  });
});
