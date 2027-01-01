import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SETUP_RECORD_BACKUPS_KEPT,
  SetupRecordWriteError,
  decodeSetupRecord,
  directoryChainIsTrusted,
  readSetupRecord,
  setupBackupName,
  setupBackupsToPrune,
  setupRecordPath,
  writeSetupRecord,
} from "./setup-record-file.js";
import {
  SETUP_RECORD_MAX_BYTES,
  checkSetupRecord,
  type SetupRecord,
} from "./setup-record-schema.js";
import { draftChoices, mergeSetupRecord, setupStepState } from "./setup-record-merge.js";

const posix = process.platform !== "win32";
const AT = "2026-12-06T10:00:00Z";
const LATER = "2026-12-06T11:00:00Z";
const NOW = new Date("2026-12-06T12:00:00Z");

let tmp: string;
let dir: string;
let file: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "browx-setup-record-"));
  dir = join(tmp, "browxai");
  file = join(dir, "setup-record.json");
});
afterEach(() => {
  chmodSync(tmp, 0o700);
  rmSync(tmp, { recursive: true, force: true });
});

function refusal(fn: () => unknown): SetupRecordWriteError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(SetupRecordWriteError);
    return e as SetupRecordWriteError;
  }
  throw new Error("expected a SetupRecordWriteError");
}

/** Put `text` at the record path with `mode`, creating the directory 0700. */
function plant(text: string | Buffer, mode = 0o600): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
}

const backups = () => readdirSync(dir).filter((n) => n.includes(".browxai-bak-"));
const noTemps = () =>
  expect(readdirSync(dir).filter((n) => n.includes(".browxai-tmp-"))).toEqual([]);

describe("setupRecordPath", () => {
  it("puts the file in the platform's setup directory", () => {
    expect(setupRecordPath({ platform: "linux", env: {}, home: "/home/u" })).toBe(
      "/home/u/.config/browxai/setup-record.json",
    );
  });
});

describe("readSetupRecord", () => {
  it("is absent when neither the folder nor the file exists", () => {
    expect(readSetupRecord(file)).toEqual({ state: "absent" });
    mkdirSync(dir, { mode: 0o700 });
    expect(readSetupRecord(file)).toEqual({ state: "absent" });
  });

  it("reads a valid record", () => {
    plant(JSON.stringify({ version: 1, deviceKind: { value: "server", by: "app", at: AT } }));
    expect(readSetupRecord(file)).toEqual({
      state: "ok",
      record: { version: 1, deviceKind: { value: "server", by: "app", at: AT } },
    });
  });

  it.each([
    ["corrupt JSON", '{"version": 1', "malformed"],
    ["an unknown field", JSON.stringify({ version: 1, token: "abc" }), "invalid"],
    ["a newer version", JSON.stringify({ version: 2 }), "unsupported-version"],
  ])("ignores %s", (_name, text, reason) => {
    plant(text);
    expect(readSetupRecord(file)).toMatchObject({ state: "ignored", reason });
  });

  it("ignores a file over 64 KB before parsing it", () => {
    plant(Buffer.alloc(SETUP_RECORD_MAX_BYTES + 1, 0x20));
    expect(readSetupRecord(file)).toMatchObject({ state: "ignored", reason: "too-large" });
  });

  it("reads a file at exactly 64 KB", () => {
    const body = JSON.stringify({ version: 1 });
    plant(body + " ".repeat(SETUP_RECORD_MAX_BYTES - body.length));
    expect(readSetupRecord(file).state).toBe("ok");
  });

  it.runIf(posix)("ignores a symlink, even to a valid record", () => {
    mkdirSync(dir, { mode: 0o700 });
    const target = join(tmp, "elsewhere.json");
    writeFileSync(target, JSON.stringify({ version: 1 }), { mode: 0o600 });
    symlinkSync(target, file);
    expect(readSetupRecord(file)).toMatchObject({ state: "ignored", reason: "symlink" });
  });

  it("ignores a directory in the file's place", () => {
    mkdirSync(file, { recursive: true });
    expect(readSetupRecord(file)).toMatchObject({ state: "ignored", reason: "not-regular" });
  });

  it.runIf(posix).each([0o644, 0o640, 0o620, 0o606])("ignores a file with mode %o", (mode) => {
    plant(JSON.stringify({ version: 1 }), mode);
    expect(readSetupRecord(file)).toMatchObject({ state: "ignored", reason: "permissions" });
  });

  it.runIf(posix)("ignores a record whose folder is a symlink", () => {
    const real = join(tmp, "real");
    mkdirSync(real, { mode: 0o700 });
    writeFileSync(join(real, "setup-record.json"), JSON.stringify({ version: 1 }), { mode: 0o600 });
    symlinkSync(real, dir);
    expect(readSetupRecord(file)).toMatchObject({
      state: "ignored",
      reason: "untrusted-directory",
    });
  });

  it.runIf(posix)("ignores a record under a folder others can write", () => {
    const open = join(tmp, "open");
    dir = join(open, "browxai");
    file = join(dir, "setup-record.json");
    plant(JSON.stringify({ version: 1 }));
    chmodSync(open, 0o777);
    expect(readSetupRecord(file)).toMatchObject({
      state: "ignored",
      reason: "untrusted-directory",
    });
    chmodSync(open, 0o700);
  });
});

describe("writeSetupRecord", () => {
  it.runIf(posix)("creates the folder at 0700 and the file at 0600", () => {
    const written = writeSetupRecord(file, { by: "cli", at: AT, deviceKind: "server" }, NOW);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(written).toEqual({ version: 1, deviceKind: { value: "server", by: "cli", at: AT } });
    expect(readSetupRecord(file)).toEqual({ state: "ok", record: written });
    noTemps();
  });

  it("changes only the fields it sets and keeps the other surface's answers and draft", () => {
    plant(
      JSON.stringify({
        version: 1,
        language: { value: "es", by: "app", at: LATER },
        drafts: { app: { step: "clients", selectedClients: ["claude-desktop"] } },
      }),
    );
    writeSetupRecord(file, {
      by: "cli",
      at: AT,
      deviceKind: "personal",
      draft: { step: "browser" },
    });
    expect(readSetupRecord(file)).toEqual({
      state: "ok",
      record: {
        version: 1,
        deviceKind: { value: "personal", by: "cli", at: AT },
        language: { value: "es", by: "app", at: LATER },
        drafts: {
          app: { step: "clients", selectedClients: ["claude-desktop"] },
          cli: { step: "browser" },
        },
      },
    });
    expect(backups()).toEqual([]);
  });

  it("keeps a newer answer to the same field", () => {
    plant(JSON.stringify({ version: 1, deviceKind: { value: "server", by: "app", at: LATER } }));
    const written = writeSetupRecord(file, { by: "cli", at: AT, deviceKind: "personal" });
    expect(written.deviceKind).toEqual({ value: "server", by: "app", at: LATER });
  });

  it.each([
    ["corrupt", '{"version": 1,'],
    ["schema-invalid", JSON.stringify({ version: 1, secret: "hunter2" })],
  ])("replaces a %s record after a 0600 backup of its bytes", (_name, text) => {
    plant(text);
    writeSetupRecord(file, { by: "cli", at: AT, completedOnce: true }, NOW);
    expect(backups()).toEqual(["setup-record.json.browxai-bak-20261206-120000"]);
    const backup = join(dir, backups()[0]!);
    expect(readFileSync(backup, "utf8")).toBe(text);
    if (posix) expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(readSetupRecord(file)).toEqual({
      state: "ok",
      record: { version: 1, completedOnce: { by: "cli", at: AT } },
    });
    expect(readFileSync(file, "utf8")).not.toContain("hunter2");
  });

  it.runIf(posix)("replaces a record others could read with a 0600 one, after a backup", () => {
    plant(JSON.stringify({ version: 1, language: { value: "es", by: "app", at: AT } }), 0o644);
    writeSetupRecord(file, { by: "cli", at: LATER, deviceKind: "server" }, NOW);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(backups()).toHaveLength(1);
  });

  it("refuses to replace a newer version and leaves it as it was", () => {
    const text = JSON.stringify({ version: 2, futureField: true });
    plant(text);
    const e = refusal(() => writeSetupRecord(file, { by: "cli", at: AT, deviceKind: "server" }));
    expect(e.reason).toBe("unsupported-version");
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(backups()).toEqual([]);
    noTemps();
  });

  it("refuses an oversized file and leaves it as it was", () => {
    const big = Buffer.alloc(SETUP_RECORD_MAX_BYTES + 10, 0x20);
    plant(big);
    expect(refusal(() => writeSetupRecord(file, { by: "cli", at: AT })).reason).toBe("too-large");
    expect(statSync(file).size).toBe(big.length);
    noTemps();
  });

  it.runIf(posix)("refuses a symlink and changes neither the link nor its target", () => {
    mkdirSync(dir, { mode: 0o700 });
    const target = join(tmp, "target.json");
    writeFileSync(target, "{}", { mode: 0o600 });
    symlinkSync(target, file);
    expect(refusal(() => writeSetupRecord(file, { by: "cli", at: AT })).reason).toBe("symlink");
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe("{}");
    noTemps();
  });

  it.runIf(posix)("refuses a symlinked folder and writes nothing through it", () => {
    const real = join(tmp, "real");
    mkdirSync(real, { mode: 0o700 });
    symlinkSync(real, dir);
    expect(refusal(() => writeSetupRecord(file, { by: "cli", at: AT })).reason).toBe(
      "untrusted-directory",
    );
    expect(readdirSync(real)).toEqual([]);
  });

  it.runIf(posix)("refuses a folder under a parent others can write", () => {
    const open = join(tmp, "open");
    mkdirSync(open, { mode: 0o700 });
    chmodSync(open, 0o777);
    dir = join(open, "browxai");
    file = join(dir, "setup-record.json");
    expect(refusal(() => writeSetupRecord(file, { by: "cli", at: AT })).reason).toBe(
      "untrusted-directory",
    );
    chmodSync(open, 0o700);
  });

  it.runIf(posix).each([
    ["sticky and world-writable", 0o1777],
    ["group-writable", 0o770],
  ])("refuses a record folder that is %s, on read and on write", (_name, mode) => {
    plant(JSON.stringify({ version: 1 }));
    chmodSync(dir, mode);
    expect(readSetupRecord(file)).toMatchObject({
      state: "ignored",
      reason: "untrusted-directory",
    });
    expect(refusal(() => writeSetupRecord(file, { by: "cli", at: AT })).reason).toBe(
      "untrusted-directory",
    );
    expect(readFileSync(file, "utf8")).toBe(JSON.stringify({ version: 1 }));
    chmodSync(dir, 0o700);
  });

  it.runIf(posix)("writes into a private folder below a sticky one", () => {
    const sticky = join(tmp, "shared");
    mkdirSync(sticky, { mode: 0o700 });
    chmodSync(sticky, 0o1777);
    dir = join(sticky, "browxai");
    file = join(dir, "setup-record.json");
    writeSetupRecord(file, { by: "cli", at: AT, deviceKind: "server" });
    expect(readSetupRecord(file).state).toBe("ok");
    chmodSync(sticky, 0o700);
  });

  it("refuses an update that would put a path in the record", () => {
    const e = refusal(() =>
      writeSetupRecord(file, {
        by: "cli",
        at: AT,
        draft: { step: "clients", selectedClients: ["/usr/local/bin/x"] },
      }),
    );
    expect(e.reason).toBe("invalid");
    expect(readSetupRecord(file)).toEqual({ state: "absent" });
  });

  it("keeps the newest three of its own backups and no foreign name is pruned", () => {
    mkdirSync(dir, { mode: 0o700 });
    for (let d = 1; d <= 4; d++)
      writeFileSync(join(dir, `setup-record.json.browxai-bak-2026120${d}-000000`), "x");
    writeFileSync(join(dir, "setup-record.json.browxai-bak-notours"), "x");
    plant("not json");
    writeSetupRecord(file, { by: "cli", at: AT }, NOW);
    expect(backups().sort()).toEqual([
      "setup-record.json.browxai-bak-20261203-000000",
      "setup-record.json.browxai-bak-20261204-000000",
      "setup-record.json.browxai-bak-20261206-120000",
      "setup-record.json.browxai-bak-notours",
    ]);
  });

  it("names a second backup in the same second with an attempt suffix", () => {
    plant("one");
    writeSetupRecord(file, { by: "cli", at: AT }, NOW);
    plant("two");
    writeSetupRecord(file, { by: "cli", at: AT }, NOW);
    expect(backups().sort()).toEqual([
      "setup-record.json.browxai-bak-20261206-120000",
      "setup-record.json.browxai-bak-20261206-120000-1",
    ]);
  });
});

describe("decodeSetupRecord", () => {
  const bytes = Buffer.from(JSON.stringify({ version: 1 }));

  it("reads a record with the 0o666 mode Node reports on Windows", () => {
    expect(decodeSetupRecord({ bytes, mode: 0o666 }, "win32")).toEqual({
      state: "ok",
      record: { version: 1 },
    });
  });

  it("refuses the same mode on a POSIX platform", () => {
    expect(decodeSetupRecord({ bytes, mode: 0o666 }, "linux")).toMatchObject({
      state: "ignored",
      reason: "permissions",
    });
  });
});

describe("backup names", () => {
  it("uses the app writer's UTC stamp and attempt suffix", () => {
    expect(setupBackupName("a.json", new Date(0))).toBe("a.json.browxai-bak-19700101-000000");
    expect(setupBackupName("a.json", new Date(0), 2)).toBe("a.json.browxai-bak-19700101-000000-2");
  });

  it("prunes only its own names, oldest first, beyond the newest three", () => {
    const names = [
      ...Array.from({ length: 5 }, (_, i) => `a.json.browxai-bak-2026120${i + 1}-000000`),
      "a.json",
      "a.json.bak",
      "b.json.browxai-bak-20260101-000000",
      "a.json.browxai-bak-19700101-000000-x",
    ];
    expect(SETUP_RECORD_BACKUPS_KEPT).toBe(3);
    expect(setupBackupsToPrune(names, "a.json")).toEqual([
      "a.json.browxai-bak-20261201-000000",
      "a.json.browxai-bak-20261202-000000",
    ]);
  });
});

describe("directoryChainIsTrusted", () => {
  it.runIf(posix)(
    "accepts a private folder and a sticky one, refuses one below a folder others can write",
    () => {
      expect(directoryChainIsTrusted(tmp)).toBe(true);
      const open = join(tmp, "open");
      const inner = join(open, "inner");
      mkdirSync(inner, { recursive: true });
      chmodSync(open, 0o777);
      expect(directoryChainIsTrusted(inner)).toBe(false);
      chmodSync(open, 0o770);
      expect(directoryChainIsTrusted(inner)).toBe(false);
      chmodSync(open, 0o1777);
      expect(directoryChainIsTrusted(inner)).toBe(true);
      chmodSync(open, 0o700);
      expect(directoryChainIsTrusted(inner)).toBe(true);
    },
  );

  it.runIf(posix).each([0o1777, 0o1770, 0o770, 0o720, 0o702])(
    "refuses the folder itself with mode %o, sticky or not",
    (mode) => {
      const leaf = join(tmp, "leaf");
      mkdirSync(leaf);
      chmodSync(leaf, mode);
      expect(directoryChainIsTrusted(leaf)).toBe(false);
      chmodSync(leaf, 0o700);
    },
  );

  it("refuses a folder that does not exist", () => {
    expect(directoryChainIsTrusted(join(tmp, "missing"))).toBe(false);
    expect(directoryChainIsTrusted(join(tmp, "missing"), { platform: "win32" })).toBe(false);
  });

  it("walks ancestors with lstat on win32 and refuses symlinked ancestors", () => {
    const realTmp = realpathSync(tmp);
    const safe = join(realTmp, "safe", "browxai");
    mkdirSync(safe, { recursive: true });
    expect(directoryChainIsTrusted(safe, { platform: "win32" })).toBe(true);

    const realTarget = join(realTmp, "real-target");
    mkdirSync(realTarget);
    const linkParent = join(realTmp, "link-parent");
    symlinkSync(realTarget, linkParent);
    const underLink = join(linkParent, "browxai");
    mkdirSync(join(realTarget, "browxai"));
    expect(directoryChainIsTrusted(underLink, { platform: "win32" })).toBe(false);
  });

  it("retries transient EBUSY renames when writing the setup record on win32", () => {
    let attempts = 0;
    const sleepSync = vi.fn();
    writeSetupRecord(file, { by: "cli", at: AT, deviceKind: "server" }, NOW, {
      platform: "win32",
      sleepSync,
      rename: (from, to) => {
        attempts++;
        if (attempts === 1) {
          const err = new Error("busy") as NodeJS.ErrnoException;
          err.code = "EBUSY";
          throw err;
        }
        renameSync(from, to);
      },
    });
    expect(attempts).toBe(2);
    expect(sleepSync).toHaveBeenCalledOnce();
    expect(readSetupRecord(file).state).toBe("ok");
  });

  it("reports untrusted-directory when a parent is a file or symlink loop", () => {
    const fileParent = join(tmp, "not-a-dir");
    writeFileSync(fileParent, "x");
    expect(readSetupRecord(join(fileParent, "browxai", "setup-record.json"))).toMatchObject({
      state: "ignored",
      reason: "untrusted-directory",
    });
    if (posix) {
      const loopA = join(tmp, "loop-a");
      const loopB = join(tmp, "loop-b");
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      expect(readSetupRecord(join(loopA, "setup-record.json"))).toMatchObject({
        state: "ignored",
        reason: "untrusted-directory",
      });
    }
  });

  it.runIf(posix)(
    "does not create a directory inside a world-writable parent or dangling symlink",
    () => {
      const open = join(tmp, "open-parent");
      mkdirSync(open, { mode: 0o700 });
      chmodSync(open, 0o777);
      const insideOpen = join(open, "browxai");
      expect(
        refusal(() =>
          writeSetupRecord(join(insideOpen, "setup-record.json"), { by: "cli", at: AT }),
        ).reason,
      ).toBe("untrusted-directory");
      expect(() => lstatSync(insideOpen)).toThrow();
      chmodSync(open, 0o700);

      const dangling = join(tmp, "dangling");
      symlinkSync(join(tmp, "nonexistent-target"), dangling);
      expect(
        refusal(() =>
          writeSetupRecord(join(dangling, "browxai", "setup-record.json"), { by: "cli", at: AT }),
        ).reason,
      ).toBe("untrusted-directory");

      const safeTarget = join(tmp, "safe-target");
      mkdirSync(safeTarget, { mode: 0o700 });
      chmodSync(open, 0o777);
      const linkInOpen = join(open, "link-to-safe");
      symlinkSync(safeTarget, linkInOpen);
      const underLink = join(safeTarget, "browxai");
      expect(
        refusal(() =>
          writeSetupRecord(join(linkInOpen, "browxai", "setup-record.json"), { by: "cli", at: AT }),
        ).reason,
      ).toBe("untrusted-directory");
      expect(() => lstatSync(underLink)).toThrow();
      chmodSync(open, 0o700);
    },
  );

  it("enforces the 64 KB cap in decodeSetupRecord and escapes regex chars in backup names", () => {
    const big = Buffer.alloc(SETUP_RECORD_MAX_BYTES + 1, 0x20);
    expect(decodeSetupRecord({ bytes: big, mode: 0o600 })).toMatchObject({
      state: "ignored",
      reason: "too-large",
    });
    const names = [
      "a+(b).json.browxai-bak-20261201-000000",
      "a+(b).json.browxai-bak-20261202-000000",
      "a+(b).json.browxai-bak-20261203-000000",
      "a+(b).json.browxai-bak-20261204-000000",
      "aaab.json.browxai-bak-20261200-000000",
    ];
    expect(setupBackupsToPrune(names, "a+(b).json")).toEqual([
      "a+(b).json.browxai-bak-20261201-000000",
    ]);
  });

  it("rejects non-plain objects, clones selectedClients, and guards prototype lookups", () => {
    const inherited = Object.create({ version: 2 });
    expect(checkSetupRecord(inherited)).toMatchObject({ ok: false, reason: "invalid" });
    const clients = ["cursor"];
    const checked = checkSetupRecord({
      version: 1,
      drafts: { cli: { step: "clients", selectedClients: clients } },
    });
    expect(checked.ok).toBe(true);
    clients.push("claude-code");
    if (checked.ok) {
      expect(checked.record.drafts?.cli?.selectedClients).toEqual(["cursor"]);
    }
    const base: SetupRecord = { version: 1 };
    const merged = mergeSetupRecord(base, {
      by: "cli",
      at: AT,
      consent: { defaultsVersion: 1, desktopApps: true, extra: "leak" } as never,
      skip: ["__proto__" as never, "constructor" as never],
    });
    expect(merged.consent).toEqual({ defaultsVersion: 1, desktopApps: true, by: "cli", at: AT });
    expect(({} as Record<string, unknown>).at).toBeUndefined();
    expect(checkSetupRecord(merged)).toMatchObject({ ok: false, reason: "invalid" });
    expect(setupStepState("toString" as never, { record: base, defaultsVersion: 1 })).toEqual({
      done: false,
      skipped: false,
    });
    expect(draftChoices(base, "constructor" as never, 1)).toBeUndefined();
  });

  it("passes opts.platform when decoding an existing record before merge", () => {
    plant(JSON.stringify({ version: 1, language: { value: "es", by: "app", at: AT } }), 0o666);
    const written = writeSetupRecord(file, { by: "cli", at: LATER, deviceKind: "server" }, NOW, {
      platform: "win32",
    });
    expect(written).toEqual({
      version: 1,
      deviceKind: { value: "server", by: "cli", at: LATER },
      language: { value: "es", by: "app", at: AT },
    });
    expect(backups()).toEqual([]);
  });
});
