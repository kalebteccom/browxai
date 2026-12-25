// `browxai at-rest seal` core: plaintext slots become envelopes in place,
// owner-only, idempotently, with counts and no contents.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifySealEntryName, sealWorkspace } from "./at-rest-seal.js";
import { authLoad } from "./storage.js";
import { isAtRestEncrypted, loadAtRestKeyring } from "../util/at-rest.js";

const COOKIE = "s3cr3t-seal-cookie";
const STATE = JSON.stringify({ cookies: [{ name: "sid", value: COOKIE }], origins: [] });

let ws: string;
let keys: string;
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "browx-seal-"));
  keys = mkdtempSync(join(tmpdir(), "browx-seal-keys-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(ws, { recursive: true, force: true });
  rmSync(keys, { recursive: true, force: true });
});

function makeKey(name: string): string {
  const path = join(keys, name);
  writeFileSync(path, randomBytes(32).toString("base64"), { mode: 0o600 });
  return path;
}

function slot(name: string, body: string): string {
  mkdirSync(join(ws, ".auth-states"), { recursive: true, mode: 0o700 });
  const p = join(ws, ".auth-states", `${name}.json`);
  writeFileSync(p, body, { mode: 0o600 });
  return p;
}

describe("sealWorkspace", () => {
  it("refuses with no current key", () => {
    expect(() => sealWorkspace(ws, null)).toThrow(/no current at-rest key is configured/);
  });

  it("seals plaintext slots in place, owner-only, and is idempotent", () => {
    const p = slot("prod", STATE);
    vi.stubEnv("BROWX_AT_REST_KEY_FILE", makeKey("k"));
    const first = sealWorkspace(ws);
    expect(first.slots).toEqual({ sealed: 1, already: 0, otherKey: 0, failed: 0 });
    expect(first.failures).toEqual([]);
    const raw = readFileSync(p);
    expect(isAtRestEncrypted(raw)).toBe(true);
    expect(raw.toString("latin1")).not.toContain(COOKIE);
    if (process.platform !== "win32") expect(statSync(p).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(ws, ".auth-states"))).toEqual(["prod.json"]);
    expect(authLoad(ws, "prod").cookies[0]?.value).toBe(COOKIE);
    const second = sealWorkspace(ws);
    expect(second.slots).toEqual({ sealed: 0, already: 1, otherKey: 0, failed: 0 });
    expect(readFileSync(p).equals(raw)).toBe(true);
  });

  it("seals a slot whose file name is as long as the filesystem allows", () => {
    const name = "n".repeat(255 - ".json".length);
    const p = slot(name, STATE);
    vi.stubEnv("BROWX_AT_REST_KEY_FILE", makeKey("k"));
    const r = sealWorkspace(ws);
    expect(r.failures).toEqual([]);
    expect(r.slots).toEqual({ sealed: 1, already: 0, otherKey: 0, failed: 0 });
    expect(isAtRestEncrypted(readFileSync(p))).toBe(true);
    expect(readdirSync(join(ws, ".auth-states"))).toEqual([`${name}.json`]);
    expect(authLoad(ws, name).cookies[0]?.value).toBe(COOKIE);
  });

  it("reports a slot that is a link, since the file behind it would stay in clear", () => {
    const target = join(ws, "elsewhere.json");
    writeFileSync(target, STATE);
    const p = slot("linked", STATE);
    rmSync(p);
    symlinkSync(target, p);
    const r = sealWorkspace(ws, loadAtRestKeyring({ BROWX_AT_REST_KEY_FILE: makeKey("k") }));
    expect(r.slots).toEqual({ sealed: 0, already: 0, otherKey: 0, failed: 1 });
    expect(r.failures[0]).toContain('slot "linked": it is a symbolic link');
    expect(lstatSync(p).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(STATE);
  });

  it("reports a snapshot directory that is a link and leaves it", () => {
    const target = join(ws, "elsewhere");
    mkdirSync(target);
    writeFileSync(join(target, "Cookies"), COOKIE);
    mkdirSync(join(ws, "profile-snapshots"));
    const link = join(ws, "profile-snapshots", "linked");
    symlinkSync(target, link, "dir");
    const r = sealWorkspace(ws, loadAtRestKeyring({ BROWX_AT_REST_KEY_FILE: makeKey("k") }));
    expect(r.snapshots).toEqual({ sealed: 0, already: 0, otherKey: 0, failed: 1 });
    expect(r.failures[0]).toContain('snapshot "linked": it is a symbolic link');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(target, "Cookies"), "utf8")).toBe(COOKIE);
  });

  it("counts a slot under an old key and leaves it", () => {
    const oldKey = makeKey("old");
    vi.stubEnv("BROWX_AT_REST_KEY_FILE", oldKey);
    const p = slot("prod", STATE);
    sealWorkspace(ws);
    const before = readFileSync(p);
    vi.stubEnv("BROWX_AT_REST_KEY_FILE", makeKey("new"));
    vi.stubEnv("BROWX_AT_REST_OLD_KEY_FILES", oldKey);
    expect(sealWorkspace(ws).slots).toEqual({ sealed: 0, already: 0, otherKey: 1, failed: 0 });
    expect(readFileSync(p).equals(before)).toBe(true);
  });

  it("reports a slot that is not JSON without quoting it, and leaves it", () => {
    const p = slot("junk", `not json ${COOKIE}`);
    const r = sealWorkspace(ws, loadAtRestKeyring({ BROWX_AT_REST_KEY_FILE: makeKey("k") }));
    expect(r.slots.failed).toBe(1);
    expect(r.failures).toEqual(['slot "junk": slot "junk" is not JSON, so it was left as it is']);
    expect(readFileSync(p, "utf8")).toBe(`not json ${COOKIE}`);
  });

  it("does nothing in an empty workspace", () => {
    const r = sealWorkspace(ws, loadAtRestKeyring({ BROWX_AT_REST_KEY_FILE: makeKey("k") }));
    expect(r.slots).toEqual({ sealed: 0, already: 0, otherKey: 0, failed: 0 });
    expect(r.snapshots).toEqual({ sealed: 0, already: 0, otherKey: 0, failed: 0 });
  });

  it("skips names that are not slots", () => {
    slot("ok", STATE);
    writeFileSync(join(ws, ".auth-states", "notes.txt"), "x");
    chmodSync(join(ws, ".auth-states"), 0o700);
    const r = sealWorkspace(ws, loadAtRestKeyring({ BROWX_AT_REST_KEY_FILE: makeKey("k") }));
    expect(r.slots.sealed).toBe(1);
    expect(readFileSync(join(ws, ".auth-states", "notes.txt"), "utf8")).toBe("x");
  });

  it("classifies legacy POSIX reserved names as valid on POSIX and win32-reserved on win32", () => {
    for (const name of ["con", "aux", "nul", "report."]) {
      expect(classifySealEntryName(name, "linux"), `linux:${name}`).toBe("valid");
      expect(classifySealEntryName(name, "darwin"), `darwin:${name}`).toBe("valid");
      expect(classifySealEntryName(name, "win32"), `win32:${name}`).toBe("win32-reserved");
    }
    expect(classifySealEntryName(".seal-abc", "win32")).toBe("valid");
    expect(classifySealEntryName("../evil", "win32")).toBe("ignore");
    expect(classifySealEntryName("bad name", "win32")).toBe("ignore");
  });

  if (process.platform !== "win32") {
    it("seals legacy POSIX con/aux/nul slots on POSIX and reports them as failures instead of skipping under win32", () => {
      const pCon = slot("con", STATE);
      const pAux = slot("aux", STATE);
      mkdirSync(join(ws, "profile-snapshots", "nul"), { recursive: true });
      const keyFile = makeKey("k");
      vi.stubEnv("BROWX_AT_REST_KEY_FILE", keyFile);

      // Under win32 semantics, refused names are reported as failures rather than silently skipped.
      const winReport = sealWorkspace(ws, loadAtRestKeyring(), "win32");
      expect(winReport.slots).toEqual({ sealed: 0, already: 0, otherKey: 0, failed: 2 });
      expect(winReport.snapshots).toEqual({ sealed: 0, already: 0, otherKey: 0, failed: 1 });
      expect(winReport.failures).toHaveLength(3);
      expect(winReport.failures[0]).toContain('slot "aux": name is a Windows reserved device name');
      expect(winReport.failures[1]).toContain('slot "con": name is a Windows reserved device name');
      expect(winReport.failures[2]).toContain(
        'snapshot "nul": name is a Windows reserved device name',
      );
      rmSync(join(ws, "profile-snapshots", "nul"), { recursive: true, force: true });

      // On POSIX, existing legacy slots seal cleanly and remain readable via authLoad.
      const posixReport = sealWorkspace(ws, loadAtRestKeyring(), "linux");
      expect(posixReport.failures).toEqual([]);
      expect(posixReport.slots).toEqual({ sealed: 2, already: 0, otherKey: 0, failed: 0 });
      expect(isAtRestEncrypted(readFileSync(pCon))).toBe(true);
      expect(isAtRestEncrypted(readFileSync(pAux))).toBe(true);
      expect(authLoad(ws, "con").cookies[0]?.value).toBe(COOKIE);
      expect(authLoad(ws, "aux").cookies[0]?.value).toBe(COOKIE);
    });
  }
});
