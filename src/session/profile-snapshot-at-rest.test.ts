// profile_snapshot / profile_restore with an at-rest key: encrypted files, a
// version 2 manifest whose MAC covers the key id, and restores that fail
// closed without touching the profile.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  cpSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreProfile, snapshotProfile, treeDigest } from "./profile-snapshot.js";
import { sealOldName } from "./snapshot-swap.js";
import { isAtRestEncrypted } from "../util/at-rest.js";
import { sealWorkspace } from "./at-rest-seal.js";
import { clearSnapshotLeftovers, sealMayStillRun } from "./seal-leftovers.js";

const COOKIE = "s3cr3t-profile-cookie";

let ws: string;
let keys: string;
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "browx-snap-at-rest-"));
  keys = mkdtempSync(join(tmpdir(), "browx-snap-keys-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(ws, { recursive: true, force: true });
  rmSync(keys, { recursive: true, force: true });
});

function makeKey(name: string): string {
  const path = join(keys, name);
  writeFileSync(path, `${randomBytes(32).toString("base64")}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

function useKey(path: string | null, old: string[] = []): void {
  vi.stubEnv("BROWX_AT_REST_KEY_FILE", path ?? "");
  vi.stubEnv("BROWX_AT_REST_OLD_KEY_FILES", old.join(":"));
}

const profile = () => join(ws, "profile");
const snap = (name: string) => join(ws, "profile-snapshots", name);
const manifestOf = (name: string) =>
  JSON.parse(readFileSync(join(snap(name), ".browx-snapshot.json"), "utf8")) as Record<
    string,
    unknown
  >;

function seedProfile(): void {
  mkdirSync(join(profile(), "Default", "Network"), { recursive: true });
  writeFileSync(join(profile(), "Default", "Network", "Cookies"), `cookie=${COOKIE}`);
  writeFileSync(join(profile(), "Local State"), '{"x":1}');
  writeFileSync(join(profile(), "big.bin"), randomBytes((1 << 20) + 17));
  if (process.platform !== "win32") symlinkSync("host-123", join(profile(), "SingletonLock"));
}

function filesUnder(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...filesUnder(dir, r));
    else if (e.isFile()) out.push(r);
  }
  return out;
}

describe("snapshot with a key", () => {
  it("encrypts every file, writes a version 2 manifest, and restores the exact tree", () => {
    useKey(makeKey("k"));
    seedProfile();
    const before = treeDigest(profile());
    const r = snapshotProfile(ws, undefined, "clean");
    expect(r).toEqual({
      ok: true,
      action: "snapshot",
      profile: "default",
      snapshot: "clean",
      encrypted: true,
    });
    for (const f of filesUnder(snap("clean"))) {
      if (f === ".browx-snapshot.json") continue;
      const bytes = readFileSync(join(snap("clean"), f));
      expect(isAtRestEncrypted(bytes), f).toBe(true);
      expect(bytes.toString("latin1")).not.toContain(COOKIE);
    }
    const m = manifestOf("clean");
    expect(m.version).toBe(2);
    expect(m.encryption).toMatchObject({
      alg: "A256GCM",
      keyId: expect.stringMatching(/^[0-9a-f]{16}$/),
    });

    writeFileSync(join(profile(), "Default", "Network", "Cookies"), "dirty");
    writeFileSync(join(profile(), "extra"), "x");
    const back = restoreProfile(ws, undefined, "clean");
    expect(back.encrypted).toBe(true);
    expect(treeDigest(profile())).toBe(before);
    expect(readFileSync(join(profile(), "Default", "Network", "Cookies"), "utf8")).toBe(
      `cookie=${COOKIE}`,
    );
  });

  it("restores a file whose name is as long as the filesystem allows", () => {
    useKey(makeKey("k"));
    seedProfile();
    const long = "n".repeat(255);
    writeFileSync(join(profile(), "Default", long), "long");
    // The name a restore would pick first for its temp file.
    writeFileSync(join(profile(), ".browx-dec-0"), "mine");
    const before = treeDigest(profile());
    snapshotProfile(ws, undefined, "long");
    writeFileSync(join(profile(), "Default", long), "dirty");
    restoreProfile(ws, undefined, "long");
    expect(treeDigest(profile())).toBe(before);
    expect(readFileSync(join(profile(), ".browx-dec-0"), "utf8")).toBe("mine");
  });

  it("without a key the snapshot and manifest are unchanged (version 1, plaintext)", () => {
    useKey(null);
    seedProfile();
    const r = snapshotProfile(ws, undefined, "plain");
    expect(r).toEqual({ ok: true, action: "snapshot", profile: "default", snapshot: "plain" });
    expect(manifestOf("plain").version).toBe(1);
    expect(manifestOf("plain").encryption).toBeUndefined();
    expect(readFileSync(join(snap("plain"), "Default", "Network", "Cookies"), "utf8")).toBe(
      `cookie=${COOKIE}`,
    );
  });

  it("refuses a version 1 plaintext snapshot while a key is configured, until it is sealed", () => {
    useKey(null);
    seedProfile();
    const original = treeDigest(profile());
    snapshotProfile(ws, undefined, "old");
    writeFileSync(join(profile(), "Default", "Network", "Cookies"), "current");
    const dirty = treeDigest(profile());
    useKey(makeKey("k"));
    let msg = "";
    try {
      restoreProfile(ws, undefined, "old");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/snapshot "old" is not encrypted at rest and an at-rest key is configured/);
    expect(msg).toContain("browxai at-rest seal");
    expect(msg).not.toContain(COOKIE);
    expect(treeDigest(profile())).toBe(dirty);

    const report = sealWorkspace(ws);
    expect(report.snapshots).toEqual({ sealed: 1, already: 0, otherKey: 0, failed: 0 });
    expect(manifestOf("old").version).toBe(2);
    expect(isAtRestEncrypted(readFileSync(join(snap("old"), "Local State")))).toBe(true);
    expect(restoreProfile(ws, undefined, "old").encrypted).toBe(true);
    expect(treeDigest(profile())).toBe(original);
    expect(sealWorkspace(ws).snapshots).toEqual({ sealed: 0, already: 1, otherKey: 0, failed: 0 });
  });

  it("seal refuses a plaintext snapshot whose files changed, and leaves it as it is", () => {
    useKey(null);
    seedProfile();
    snapshotProfile(ws, undefined, "s");
    writeFileSync(join(snap("s"), "Local State"), "planted");
    useKey(makeKey("k"));
    const report = sealWorkspace(ws);
    expect(report.snapshots.failed).toBe(1);
    expect(report.failures[0]).toMatch(/snapshot "s": refusing snapshot "s": its files changed/);
    expect(readFileSync(join(snap("s"), "Local State"), "utf8")).toBe("planted");
    expect(readdirSync(join(ws, "profile-snapshots"))).toEqual(["s"]);
  });

  it("restore sweeps staging copies a crashed restore left beside the profile", () => {
    useKey(makeKey("k"));
    seedProfile();
    snapshotProfile(ws, undefined, "s");
    const tag = `4242-${Date.now().toString(36)}`;
    mkdirSync(join(ws, `.profile.restore-${tag}`, "Default"), { recursive: true });
    writeFileSync(join(ws, `.profile.restore-${tag}`, "Default", "Cookies"), "stale");
    mkdirSync(join(ws, `.profile.old-${tag}`));
    mkdirSync(join(ws, `.profilex.old-${tag}`));
    restoreProfile(ws, undefined, "s");
    expect(readdirSync(ws).filter((n) => n.startsWith(".profile."))).toEqual([]);
    expect(existsSync(join(ws, `.profilex.old-${tag}`))).toBe(true);
  });

  it("restore keeps a sibling directory a person named like a staging copy", () => {
    useKey(null);
    seedProfile();
    snapshotProfile(ws, undefined, "s");
    const mine = [
      ".profile.old-backup",
      ".profile.old-2024-backup",
      ".profile.old-2024-zzbackup",
      ".profile.restore-1-abc",
      `.profile.old-7-${Date.now().toString(36)}-keep`,
    ];
    for (const n of mine) {
      mkdirSync(join(ws, n));
      writeFileSync(join(ws, n, "note"), "mine");
    }
    restoreProfile(ws, undefined, "s");
    for (const n of mine) expect(existsSync(join(ws, n, "note")), n).toBe(true);
  });

  it("restores after rotation with the old key listed", () => {
    const oldKey = makeKey("old");
    useKey(oldKey);
    seedProfile();
    snapshotProfile(ws, undefined, "s");
    useKey(makeKey("new"), [oldKey]);
    expect(restoreProfile(ws, undefined, "s").ok).toBe(true);
  });
});

describe("a seal after an interrupted one", () => {
  const tagOf = (pid: number) => `${pid}-${Date.now().toString(36)}`;
  const listing = () => readdirSync(join(ws, "profile-snapshots")).sort();
  /** Move the snapshot directory `from` aside as a seal would. */
  function moveAside(from: string, tag: string, name = "s"): string {
    const old = sealOldName(tag);
    mkdirSync(snap(old));
    renameSync(from, join(snap(old), name));
    return old;
  }

  function plainSnapshot(): string {
    useKey(null);
    seedProfile();
    const original = treeDigest(profile());
    snapshotProfile(ws, undefined, "s");
    useKey(makeKey("k"));
    return original;
  }

  it("removes the plaintext copy left beside the sealed snapshot, and says so", () => {
    plainSnapshot();
    cpSync(snap("s"), join(ws, "copy"), { recursive: true, verbatimSymlinks: true });
    sealWorkspace(ws);
    const old = moveAside(join(ws, "copy"), tagOf(process.pid));
    const report = sealWorkspace(ws);
    expect(listing()).toEqual(["s"]);
    expect(report.recovered).toEqual([
      `removed "${old}", the earlier copy of snapshot "s" an interrupted run left`,
    ]);
    expect(report.snapshots).toEqual({ sealed: 0, already: 1, otherKey: 0, failed: 0 });
  });

  it("puts back and seals a snapshot that vanished between the two renames", () => {
    const original = plainSnapshot();
    const tag = tagOf(process.pid);
    moveAside(snap("s"), tag);
    mkdirSync(snap(`.seal-${tag}`));
    const report = sealWorkspace(ws);
    expect(listing()).toEqual(["s"]);
    expect(report.recovered).toHaveLength(2);
    expect(report.recovered.join()).toContain('put snapshot "s" back');
    expect(report.snapshots).toEqual({ sealed: 1, already: 0, otherKey: 0, failed: 0 });
    expect(restoreProfile(ws, undefined, "s").encrypted).toBe(true);
    expect(treeDigest(profile())).toBe(original);
  });

  it("seals a snapshot whose name is near the filesystem limit, and puts one back", () => {
    const long = "n".repeat(240);
    useKey(null);
    seedProfile();
    snapshotProfile(ws, undefined, long);
    useKey(makeKey("k"));
    moveAside(snap(long), tagOf(process.pid), long);
    const report = sealWorkspace(ws);
    expect(report.failures).toEqual([]);
    expect(report.recovered).toHaveLength(1);
    expect(report.snapshots).toEqual({ sealed: 1, already: 0, otherKey: 0, failed: 0 });
    expect(listing()).toEqual([long]);
    expect(restoreProfile(ws, undefined, long).encrypted).toBe(true);
  });

  it("the snapshot tools put a moved-aside snapshot back too, with no key", () => {
    plainSnapshot();
    useKey(null);
    const tag = tagOf(process.pid);
    moveAside(snap("s"), tag);
    mkdirSync(snap(`.seal-${tag}`));
    clearSnapshotLeftovers(ws);
    expect(listing()).toEqual(["s"]);
    expect(restoreProfile(ws, undefined, "s").ok).toBe(true);
  });

  it("removes an empty directory, and keeps one whose contents name no snapshot", () => {
    plainSnapshot();
    const empty = sealOldName(tagOf(process.pid));
    mkdirSync(snap(empty));
    expect(sealWorkspace(ws).recovered).toEqual([
      `removed "${empty}", an empty directory from an interrupted run`,
    ]);
    const odd = sealOldName(tagOf(process.pid));
    mkdirSync(join(snap(odd), "Default"), { recursive: true });
    writeFileSync(join(snap(odd), "Local State"), "x");
    const report = sealWorkspace(ws);
    expect(listing()).toEqual([odd, "s"]);
    expect(report.failures.join()).toContain("its contents do not say which");
  });

  it("keeps the plaintext copy, as a failure, when the snapshot in place is damaged", () => {
    plainSnapshot();
    cpSync(snap("s"), join(ws, "copy"), { recursive: true, verbatimSymlinks: true });
    const old = moveAside(join(ws, "copy"), tagOf(process.pid));
    writeFileSync(join(snap("s"), "Local State"), "damaged");
    const report = sealWorkspace(ws);
    expect(listing()).toEqual([old, "s"]);
    expect(report.recovered).toEqual([]);
    expect(report.failures.join("\n")).toContain(`leftover "${old}": it holds an earlier copy`);
    expect(report.snapshots.failed).toBe(2);
  });

  it("keeps the plaintext copy, as a failure, while the sealed snapshot's key is not configured", () => {
    plainSnapshot();
    const keyA = join(keys, "k");
    cpSync(snap("s"), join(ws, "copy"), { recursive: true, verbatimSymlinks: true });
    sealWorkspace(ws);
    const keyId = (manifestOf("s").encryption as { keyId: string }).keyId;
    const old = moveAside(join(ws, "copy"), tagOf(process.pid));
    const keyB = makeKey("b");
    useKey(keyB);
    const report = sealWorkspace(ws);
    expect(listing()).toEqual([old, "s"]);
    expect(report.recovered).toEqual([]);
    expect(report.failures.join("\n")).toContain(`encrypted with key ${keyId}, which is not`);
    expect(report.snapshots).toEqual({ sealed: 0, already: 0, otherKey: 1, failed: 1 });
    // With the old key listed the sealed snapshot opens, so the copy goes.
    useKey(keyB, [keyA]);
    expect(sealWorkspace(ws).recovered).toHaveLength(1);
    expect(listing()).toEqual(["s"]);
  });

  it("leaves the directories of a seal that may still run, as a failure", () => {
    plainSnapshot();
    const stage = `.seal-${tagOf(process.ppid)}`;
    mkdirSync(snap(stage));
    const report = sealWorkspace(ws);
    expect(listing()).toEqual([stage, "s"]);
    expect(report.failures[0]).toMatch(/may still be running/);
  });

  it("clears a day-old leftover although its pid is in use again", () => {
    plainSnapshot();
    const twoDaysAgo = Date.now() - 2 * 24 * 60 * 60 * 1000;
    mkdirSync(snap(`.seal-${process.ppid}-${twoDaysAgo.toString(36)}`));
    const report = sealWorkspace(ws);
    expect(listing()).toEqual(["s"]);
    expect(report.failures).toEqual([]);
    expect(report.recovered).toHaveLength(1);
  });

  it("ignores a live pid on a leftover written before the last boot", () => {
    const now = Date.now();
    const minute = 60_000;
    const left = { pid: process.ppid, at: now - 10 * minute };
    expect(sealMayStillRun(left, now, now - 5 * minute)).toBe(false);
    expect(sealMayStillRun(left, now, now - 20 * minute)).toBe(true);
  });
});

describe("restore fails closed and leaves the profile alone", () => {
  function dirtyProfileDigest(): string {
    writeFileSync(join(profile(), "Default", "Network", "Cookies"), "current");
    return treeDigest(profile());
  }

  it("refuses with no key configured", () => {
    useKey(makeKey("k"));
    seedProfile();
    snapshotProfile(ws, undefined, "s");
    const d = dirtyProfileDigest();
    useKey(null);
    expect(() => restoreProfile(ws, undefined, "s")).toThrow(
      /profile_restore: snapshot "s" is encrypted at rest and no key is configured/,
    );
    expect(treeDigest(profile())).toBe(d);
  });

  it("refuses with a different key and names the snapshot's key id", () => {
    useKey(makeKey("a"));
    seedProfile();
    snapshotProfile(ws, undefined, "s");
    const keyId = (manifestOf("s").encryption as { keyId: string }).keyId;
    const d = dirtyProfileDigest();
    useKey(makeKey("b"));
    expect(() => restoreProfile(ws, undefined, "s")).toThrow(
      new RegExp(`encrypted with key ${keyId}, which is not configured`),
    );
    expect(treeDigest(profile())).toBe(d);
  });

  it("refuses a manifest rewritten to claim plaintext or another key id", () => {
    useKey(makeKey("k"));
    seedProfile();
    snapshotProfile(ws, undefined, "s");
    const m = manifestOf("s");
    const mf = join(snap("s"), ".browx-snapshot.json");
    writeFileSync(mf, JSON.stringify({ version: 1, digest: m.digest, mac: m.mac }));
    expect(() => restoreProfile(ws, undefined, "s")).toThrow(/not signed by this workspace/);
    writeFileSync(
      mf,
      JSON.stringify({ ...m, encryption: { alg: "A256GCM", keyId: "0123456789abcdef" } }),
    );
    expect(() => restoreProfile(ws, undefined, "s")).toThrow(/not signed by this workspace/);
    writeFileSync(mf, JSON.stringify({ ...m, encryption: { alg: "none", keyId: "x" } }));
    expect(() => restoreProfile(ws, undefined, "s")).toThrow(/manifest is malformed/);
  });

  it("refuses a file whose tag fails even under a re-signed manifest, and leaves no staging copy", () => {
    useKey(makeKey("k"));
    seedProfile();
    snapshotProfile(ws, undefined, "s");
    // An attacker who also holds the workspace snapshot key re-signs the
    // manifest over a changed ciphertext: the tag check still refuses.
    const f = join(snap("s"), "Local State");
    const bytes = readFileSync(f);
    bytes[bytes.length - 1] = bytes[bytes.length - 1]! ^ 1;
    writeFileSync(f, bytes);
    const m = manifestOf("s");
    const keyId = (m.encryption as { keyId: string }).keyId;
    const digest = treeDigest(snap("s"));
    const wsKey = readFileSync(join(ws, ".browx-snapshot-key"));
    const mac = createHmac("sha256", wsKey)
      .update(`browx-snapshot\0v2\0s\0${digest}\0A256GCM\0${keyId}`)
      .digest("hex");
    writeFileSync(join(snap("s"), ".browx-snapshot.json"), JSON.stringify({ ...m, digest, mac }));
    const d = dirtyProfileDigest();
    let msg = "";
    try {
      restoreProfile(ws, undefined, "s");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/file "Local State" failed its integrity check/);
    expect(msg).not.toContain(COOKIE);
    expect(treeDigest(profile())).toBe(d);
    expect(readdirSync(ws).filter((n) => n.includes(".restore-"))).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("a misconfigured key (POSIX)", () => {
  it("profile_snapshot refuses before it removes the old snapshot", () => {
    useKey(null);
    seedProfile();
    snapshotProfile(ws, undefined, "keep");
    const loose = makeKey("loose");
    chmodSync(loose, 0o644);
    useKey(loose);
    expect(() => snapshotProfile(ws, undefined, "keep")).toThrow(
      /profile_snapshot: at-rest encryption: the key file .* is open to other users/,
    );
    expect(existsSync(join(snap("keep"), ".browx-snapshot.json"))).toBe(true);
  });
});
