// auth_save / auth_load / auth_list / dump_storage_state / inject_storage_state
// from a path, with and without an at-rest key (util/at-rest.ts).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authList, authLoad, authSave, dumpStorageState, readStorageStateFile } from "./storage.js";
import { profileStatus } from "./profile-status.js";
import { isAtRestEncrypted } from "../util/at-rest.js";
import { sealWorkspace } from "./at-rest-seal.js";

const COOKIE_VALUE = "s3cr3t-session-cookie";

let ws: string;
let keys: string;
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "browx-storage-at-rest-"));
  keys = mkdtempSync(join(tmpdir(), "browx-storage-keys-"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(ws, { recursive: true, force: true });
  rmSync(keys, { recursive: true, force: true });
});

function makeKey(name: string, mode = 0o600): { path: string; b64: string } {
  const b64 = randomBytes(32).toString("base64");
  const path = join(keys, name);
  writeFileSync(path, `${b64}\n`, { mode });
  chmodSync(path, mode);
  return { path, b64 };
}

function useKey(path: string, old: string[] = []): void {
  vi.stubEnv("BROWX_AT_REST_KEY_FILE", path);
  vi.stubEnv("BROWX_AT_REST_OLD_KEY_FILES", old.join(":"));
}

function fakeContext() {
  return {
    storageState: async () => ({
      cookies: [
        {
          name: "sid",
          value: COOKIE_VALUE,
          domain: "example.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: "Lax" as const,
        },
      ],
      origins: [{ origin: "https://example.com", localStorage: [{ name: "t", value: "v" }] }],
    }),
  } as never;
}

describe("no key configured", () => {
  it("writes plaintext JSON exactly as before and reports encrypted: false", async () => {
    vi.stubEnv("BROWX_AT_REST_KEY_FILE", "");
    vi.stubEnv("BROWX_AT_REST_OLD_KEY_FILES", "");
    const r = await authSave(fakeContext(), ws, "prod");
    const raw = readFileSync(r.path, "utf8");
    expect(JSON.parse(raw).cookies[0].value).toBe(COOKIE_VALUE);
    expect(r.encrypted).toBe(false);
    expect(r.bytes).toBe(Buffer.byteLength(raw));
    expect(authList(ws)[0]?.encrypted).toBe(false);
  });

  it("refuses an encrypted slot with a message that says how to fix it", async () => {
    useKey(makeKey("k").path);
    await authSave(fakeContext(), ws, "prod");
    vi.stubEnv("BROWX_AT_REST_KEY_FILE", "");
    expect(() => authLoad(ws, "prod")).toThrow(
      /auth_load: named state "prod" is encrypted at rest and no key is configured.*BROWX_AT_REST_KEY_FILE/,
    );
  });
});

describe("with a key configured", () => {
  it("auth_save writes an envelope that auth_load reads back", async () => {
    useKey(makeKey("k").path);
    const r = await authSave(fakeContext(), ws, "prod");
    const raw = readFileSync(r.path);
    expect(isAtRestEncrypted(raw)).toBe(true);
    expect(raw.toString("latin1")).not.toContain(COOKIE_VALUE);
    expect(r.encrypted).toBe(true);
    expect(r.bytes).toBe(raw.length);
    expect(authLoad(ws, "prod").cookies[0]?.value).toBe(COOKIE_VALUE);
    expect(authList(ws)).toMatchObject([{ name: "prod", encrypted: true }]);
  });

  it("dump_storage_state writes an envelope that inject_storage_state's reader opens", async () => {
    useKey(makeKey("k").path);
    const r = await dumpStorageState(fakeContext(), ws, { path: "dumps/state.json" });
    expect(r.encrypted).toBe(true);
    expect(isAtRestEncrypted(readFileSync(r.path!))).toBe(true);
    const back = readStorageStateFile(ws, "dumps/state.json", "inject_storage_state");
    expect(back.cookies[0]?.value).toBe(COOKIE_VALUE);
  });

  it("binds the slot name: a slot copied over another name, or a dump copied into a slot, is refused", async () => {
    useKey(makeKey("k").path);
    await authSave(fakeContext(), ws, "alice");
    const slots = join(ws, ".auth-states");
    writeFileSync(join(slots, "bob.json"), readFileSync(join(slots, "alice.json")));
    expect(() => authLoad(ws, "bob")).toThrow(/named state "bob" failed its integrity check/);
    const r = await dumpStorageState(fakeContext(), ws, { path: "state.json" });
    writeFileSync(join(slots, "carol.json"), readFileSync(r.path!));
    expect(() => authLoad(ws, "carol")).toThrow(/failed its integrity check/);
    expect(authLoad(ws, "alice").cookies[0]?.value).toBe(COOKIE_VALUE);
  });

  it("refuses an older plaintext slot, names the seal command, and reads it once sealed", async () => {
    vi.stubEnv("BROWX_AT_REST_KEY_FILE", "");
    await authSave(fakeContext(), ws, "legacy");
    useKey(makeKey("k").path);
    let msg = "";
    try {
      authLoad(ws, "legacy");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/auth_load: named state "legacy" is not encrypted at rest/);
    expect(msg).toContain("browxai at-rest seal");
    expect(msg).not.toContain(COOKIE_VALUE);
    expect(sealWorkspace(ws).slots.sealed).toBe(1);
    expect(authLoad(ws, "legacy").cookies[0]?.value).toBe(COOKIE_VALUE);
  });

  it("refuses a plaintext dump file passed to inject_storage_state's reader", async () => {
    vi.stubEnv("BROWX_AT_REST_KEY_FILE", "");
    await dumpStorageState(fakeContext(), ws, { path: "plain.json" });
    useKey(makeKey("k").path);
    expect(() => readStorageStateFile(ws, "plain.json", "inject_storage_state")).toThrow(
      /inject_storage_state: storage-state file .* is not encrypted at rest/,
    );
  });

  it("names what works for a plaintext state file: the seal command leaves it alone", async () => {
    vi.stubEnv("BROWX_AT_REST_KEY_FILE", "");
    await dumpStorageState(fakeContext(), ws, { path: "plain.json" });
    useKey(makeKey("k").path);
    let msg = "";
    try {
      readStorageStateFile(ws, "plain.json", "open_session");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).not.toContain("at-rest seal");
    expect(msg).toContain("dump_storage_state({ path })");
    expect(msg).toContain("inline as { cookies, origins }");
    // The advice holds: dumping again to the same path makes it readable.
    await dumpStorageState(fakeContext(), ws, { path: "plain.json" });
    expect(readStorageStateFile(ws, "plain.json", "open_session").cookies[0]?.value).toBe(
      COOKIE_VALUE,
    );
  });

  it("reads a slot written with an old key after rotation, and re-saves it under the new key", async () => {
    const oldKey = makeKey("old");
    useKey(oldKey.path);
    await authSave(fakeContext(), ws, "prod");
    const newKey = makeKey("new");
    useKey(newKey.path, [oldKey.path]);
    expect(authLoad(ws, "prod").cookies[0]?.value).toBe(COOKIE_VALUE);
    await authSave(fakeContext(), ws, "prod");
    useKey(newKey.path);
    expect(authLoad(ws, "prod").cookies[0]?.value).toBe(COOKIE_VALUE);
  });

  it("refuses a slot written with a key that is not configured", async () => {
    useKey(makeKey("a").path);
    await authSave(fakeContext(), ws, "prod");
    useKey(makeKey("b").path);
    expect(() => authLoad(ws, "prod")).toThrow(
      /was encrypted with key [0-9a-f]{16}, which is not configured/,
    );
  });

  it("refuses a tampered or truncated slot without quoting it", async () => {
    useKey(makeKey("k").path);
    const r = await authSave(fakeContext(), ws, "prod");
    const raw = readFileSync(r.path);
    const flipped = Buffer.from(raw);
    flipped[40] = flipped[40]! ^ 0x01;
    writeFileSync(r.path, flipped);
    let msg = "";
    try {
      authLoad(ws, "prod");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/failed its integrity check/);
    writeFileSync(r.path, raw.subarray(0, raw.length - 20));
    expect(() => authLoad(ws, "prod")).toThrow(/failed its integrity check|truncated/);
    expect(msg).not.toContain(COOKIE_VALUE);
  });

  it("profile_status reads an encrypted same-named slot", async () => {
    useKey(makeKey("k").path);
    mkdirSync(join(ws, "profiles", "prod"), { recursive: true });
    await authSave(fakeContext(), ws, "prod");
    const saved = (await profileStatus(ws, [])).profiles[0]?.savedAuthState;
    expect(saved?.cookieDomains).toEqual(["example.com"]);
    expect(saved?.encrypted).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("a misconfigured key fails closed (POSIX)", () => {
  it("auth_save refuses a world-readable key file and writes nothing", async () => {
    useKey(makeKey("k", 0o644).path);
    await expect(authSave(fakeContext(), ws, "prod")).rejects.toThrow(
      /auth_save: at-rest encryption: the key file .* is open to other users \(mode 0644\)/,
    );
    expect(existsSync(join(ws, ".auth-states", "prod.json"))).toBe(false);
  });

  it("dump_storage_state refuses and writes nothing", async () => {
    useKey(join(keys, "missing"));
    await expect(dumpStorageState(fakeContext(), ws, { path: "s.json" })).rejects.toThrow(
      /dump_storage_state: at-rest encryption: the key file .* could not be opened/,
    );
    expect(existsSync(join(ws, "s.json"))).toBe(false);
  });

  it("auth_load refuses even a plaintext slot while the key is misconfigured", async () => {
    vi.stubEnv("BROWX_AT_REST_KEY_FILE", "");
    await authSave(fakeContext(), ws, "legacy");
    const loose = makeKey("loose", 0o640);
    useKey(loose.path);
    let msg = "";
    try {
      authLoad(ws, "legacy");
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toMatch(/at-rest encryption/);
    expect(msg).not.toContain(loose.b64);
    expect(msg).not.toContain(COOKIE_VALUE);
  });
});
