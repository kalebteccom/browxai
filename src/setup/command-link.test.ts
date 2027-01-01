import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decideCommandLink,
  entryEligibility,
  isBrowxaiLinkTarget,
  linuxTarballInstallDirs,
  type CommandLinkInput,
  type PathEntryFacts,
} from "./command-link.js";

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "test",
  "fixtures",
  "command-link",
  "cases.json",
);

type RawEntry = Omit<Partial<PathEntryFacts>, "mode"> & { mode?: string };

interface GoldenCase {
  id: string;
  setup: string;
  context?: Partial<Omit<CommandLinkInput, "entries">>;
  entries: RawEntry[];
  expected: {
    result: string;
    reason: string;
    dir?: string;
    oldTarget?: string;
    entries: string[];
  };
}

interface Golden {
  contextDefaults: Omit<CommandLinkInput, "entries">;
  entryDefaults: RawEntry;
  cases: GoldenCase[];
}

const golden = JSON.parse(readFileSync(FIXTURE, "utf8")) as Golden;

function inputOf(c: GoldenCase): CommandLinkInput {
  const entries = c.entries.map((raw) => {
    const merged = { ...golden.entryDefaults, ...raw };
    return { ...merged, mode: Number.parseInt(merged.mode ?? "0755", 8) } as PathEntryFacts;
  });
  return { ...golden.contextDefaults, ...c.context, entries };
}

describe("decideCommandLink goldens", () => {
  it("holds the 20 cases of the RFC table, L1 to L20", () => {
    expect(golden.cases.map((c) => c.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `L${i + 1}`),
    );
  });

  for (const c of golden.cases) {
    it(`${c.id}: ${c.setup}`, () => {
      const input = inputOf(c);
      const { decision, entries } = decideCommandLink(input);
      expect(decision.result).toBe(c.expected.result);
      expect(decision.reason).toBe(c.expected.reason);
      if (c.expected.dir !== undefined) expect(decision).toHaveProperty("dir", c.expected.dir);
      if (c.expected.oldTarget !== undefined) {
        expect(decision).toHaveProperty("oldTarget", c.expected.oldTarget);
      }
      if (decision.result === "noSafeDirectory") {
        expect(decision.fallback).toBe(`${input.home}/.local/bin`);
        expect(decision.exportLine).toBe('export PATH="$HOME/.local/bin:$PATH"');
      }
      const verdicts = entries.map((v) =>
        v.eligibility.eligible ? "eligible" : v.eligibility.reason,
      );
      expect(verdicts).toEqual(c.expected.entries);
    });
  }
});

describe("entryEligibility beyond the goldens", () => {
  const base: PathEntryFacts = {
    entry: "/Users/ana/.local/bin",
    exists: true,
    isDirectory: true,
    resolved: "/Users/ana/.local/bin",
    owner: "user",
    mode: 0o755,
    writable: true,
    ancestorWritableByOther: false,
    homebrewBin: false,
    command: { kind: "none" },
  };
  const ctx = { home: "/Users/ana" };

  it("refuses a directory inside the app bundle", () => {
    const facts = {
      ...base,
      entry: "/Applications/Browxai.app/Contents/Resources/bin",
      resolved: "/Applications/Browxai.app/Contents/Resources/bin",
    };
    expect(entryEligibility(facts, { ...ctx, bundle: "/Applications/Browxai.app" })).toEqual({
      eligible: false,
      reason: "app-bundle",
    });
  });

  it("refuses a file on PATH and every temp root", () => {
    expect(entryEligibility({ ...base, isDirectory: false }, ctx)).toEqual({
      eligible: false,
      reason: "not-directory",
    });
    for (const dir of [
      "/tmp/bin",
      "/private/tmp",
      "/var/folders/ab/cd/T/x",
      "/private/var/folders/ab",
    ]) {
      expect(entryEligibility({ ...base, resolved: dir }, ctx)).toEqual({
        eligible: false,
        reason: "temp-directory",
      });
    }
  });

  it("does not treat a sibling with a shared prefix as inside the workspace", () => {
    const facts = { ...base, resolved: "/Users/ana/work-bin" };
    expect(entryEligibility(facts, { ...ctx, workspace: "/Users/ana/work" })).toEqual({
      eligible: true,
    });
  });

  it("accepts a root-owned directory the user can write", () => {
    expect(entryEligibility({ ...base, owner: "root" }, ctx)).toEqual({ eligible: true });
  });
});

describe("decideCommandLink ordering", () => {
  const dir = (path: string, extra: Partial<PathEntryFacts> = {}): PathEntryFacts => ({
    entry: path,
    exists: true,
    isDirectory: true,
    resolved: path,
    owner: "user",
    mode: 0o755,
    writable: true,
    ancestorWritableByOther: false,
    homebrewBin: false,
    command: { kind: "none" },
    ...extra,
  });

  it("prefers a non-Homebrew directory outside home over Homebrew", () => {
    const { decision } = decideCommandLink({
      home: "/Users/ana",
      caskManaged: false,
      entries: [
        dir("/opt/homebrew/bin", { homebrewBin: true }),
        dir("/usr/local/bin", { owner: "root" }),
      ],
    });
    expect(decision).toEqual({
      result: "link",
      reason: "link-path-directory",
      dir: "/usr/local/bin",
    });
  });

  it("takes the first home directory in PATH order", () => {
    const { decision } = decideCommandLink({
      home: "/Users/ana",
      caskManaged: false,
      entries: [dir("/Users/ana/bin"), dir("/Users/ana/.local/bin")],
    });
    expect(decision).toEqual({
      result: "link",
      reason: "link-home-directory",
      dir: "/Users/ana/bin",
    });
  });

  it("lets a browxai already on PATH win over the cask", () => {
    const { decision } = decideCommandLink({
      home: "/Users/ana",
      caskManaged: true,
      entries: [dir("/Users/ana/bin", { command: { kind: "file" } })],
    });
    expect(decision.result).toBe("shadowed");
  });
});

describe("isBrowxaiLinkTarget", () => {
  it("recognises the app wrapper, the runtime launcher and the npm bin", () => {
    expect(isBrowxaiLinkTarget("/Applications/Browxai.app/Contents/Resources/bin/browxai")).toBe(
      true,
    );
    expect(isBrowxaiLinkTarget("/Users/ana/.browxai-runtime/bin/browxai")).toBe(true);
    expect(isBrowxaiLinkTarget("/usr/local/lib/node_modules/browxai/dist/cli.js")).toBe(true);
    expect(isBrowxaiLinkTarget("/srv/rt/bin/browxai", ["/srv/rt/"])).toBe(true);
  });

  it("recognises the Linux tarball's bin, current and versions links under an install dir", () => {
    const dirs = ["/home/ana/.local/share/browxai"];
    for (const t of [
      "/home/ana/.local/share/browxai/bin/browxai",
      "/home/ana/.local/share/browxai/current/bin/browxai",
      "/home/ana/.local/share/browxai/versions/0.28.0/bin/browxai",
    ]) {
      expect(isBrowxaiLinkTarget(t, [], dirs), t).toBe(true);
      expect(isBrowxaiLinkTarget(t), t).toBe(false);
    }
    expect(isBrowxaiLinkTarget("/home/ana/.local/share/browxai/bin/other", [], dirs)).toBe(false);
    expect(isBrowxaiLinkTarget("/home/bob/.local/share/browxai/bin/browxai", [], dirs)).toBe(false);
    expect(
      isBrowxaiLinkTarget("/home/ana/.local/share/browxai/versions/bin/browxai", [], dirs),
    ).toBe(false);
  });

  it("finds the tarball install dir the way install.sh does", () => {
    expect(linuxTarballInstallDirs({}, "/home/ana")).toEqual(["/home/ana/.local/share/browxai"]);
    expect(linuxTarballInstallDirs({ XDG_DATA_HOME: "/data/" }, "/home/ana")).toEqual([
      "/data/browxai",
    ]);
    for (const bad of ["", "relative/dir", "/data/../etc", "/data/..", "/"]) {
      expect(linuxTarballInstallDirs({ XDG_DATA_HOME: bad }, "/home/ana")).toEqual([
        "/home/ana/.local/share/browxai",
      ]);
    }
  });

  it("strips exactly one trailing slash, as install.sh does", () => {
    expect(linuxTarballInstallDirs({ XDG_DATA_HOME: "/data//" }, "/home/ana")).toEqual([
      "/data//browxai",
    ]);
    expect(linuxTarballInstallDirs({ XDG_DATA_HOME: "//" }, "/home/ana")).toEqual(["//browxai"]);
    expect(linuxTarballInstallDirs({}, "/home/ana/")).toEqual(["/home/ana/.local/share/browxai"]);
  });

  it("never recognises a target with a . or .. segment", () => {
    const dirs = ["/home/ana/.local/share/browxai"];
    for (const t of [
      "/home/ana/.local/share/browxai/versions/../../../../usr/local/bin/browxai",
      "/home/ana/.local/share/browxai/bin/../bin/browxai",
      "/home/ana/.local/share/browxai/./bin/browxai",
      "/home/ana/.local/share/browxai/versions/0.28.0/bin/browxai/..",
      "/x/../Browxai.app/Contents/Resources/bin/browxai",
      "/usr/lib/node_modules/../node_modules/browxai/dist/cli.js",
    ]) {
      expect(isBrowxaiLinkTarget(t, [], dirs), t).toBe(false);
    }
  });

  it("refuses anything else", () => {
    expect(isBrowxaiLinkTarget("/usr/local/lib/other-tool/bin/x")).toBe(false);
    expect(isBrowxaiLinkTarget("/Users/ana/scripts/browxai")).toBe(false);
    expect(isBrowxaiLinkTarget("/srv/rt/bin/browxai")).toBe(false);
  });

  it("rejects null bytes and empty or root runtime/install dirs", () => {
    expect(isBrowxaiLinkTarget("/Applications/Browxai.app/Contents/Resources/bin/browxai\0")).toBe(
      false,
    );
    expect(isBrowxaiLinkTarget("/bin/browxai", ["", "/", "//"])).toBe(false);
    expect(isBrowxaiLinkTarget("/bin/browxai", [], ["", "/", "//"])).toBe(false);
    expect(isBrowxaiLinkTarget("/current/bin/browxai", [], ["", "/", "//"])).toBe(false);
    expect(isBrowxaiLinkTarget("///bin/browxai", [], ["//"])).toBe(false);
  });
});
