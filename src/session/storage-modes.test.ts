// auth_save, dump_storage_state and artifact_save write cookies, tokens and
// session content owner-only, and tighten an older file or directory on write.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dumpStorageState, authSave } from "./storage.js";
import { ArtifactsRegistry } from "./artifacts.js";

const mode = (p: string) => statSync(p).mode & 0o777;

let tmp: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "browx-storage-modes-"));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function fakeContext() {
  return {
    storageState: async () => ({
      cookies: [
        {
          name: "sid",
          value: "secret",
          domain: "example.com",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: "Lax" as const,
        },
      ],
      origins: [],
    }),
  } as never;
}

describe.skipIf(process.platform === "win32")("sensitive writes are owner-only (POSIX)", () => {
  it("auth_save writes .auth-states 0700 and the slot 0600, and tightens old ones", async () => {
    mkdirSync(join(tmp, ".auth-states"));
    chmodSync(join(tmp, ".auth-states"), 0o755);
    writeFileSync(join(tmp, ".auth-states", "prod.json"), "{}");
    chmodSync(join(tmp, ".auth-states", "prod.json"), 0o644);
    const r = await authSave(fakeContext(), tmp, "prod");
    expect(mode(join(tmp, ".auth-states"))).toBe(0o700);
    expect(mode(r.path)).toBe(0o600);
    const fresh = await authSave(fakeContext(), tmp, "other");
    expect(mode(fresh.path)).toBe(0o600);
  });

  it("dump_storage_state writes its file 0600 and a new parent 0700", async () => {
    const r = await dumpStorageState(fakeContext(), tmp, { path: "dumps/state.json" });
    expect(mode(r.path!)).toBe(0o600);
    expect(mode(join(tmp, "dumps"))).toBe(0o700);
    writeFileSync(join(tmp, "loose.json"), "{}");
    chmodSync(join(tmp, "loose.json"), 0o666);
    const again = await dumpStorageState(fakeContext(), tmp, { path: "loose.json" });
    expect(mode(again.path!)).toBe(0o600);
  });

  it("artifact_save writes the session directory 0700 and the artifact 0600", () => {
    const storage = join(tmp, ".artifacts", "s1");
    mkdirSync(storage, { recursive: true });
    chmodSync(storage, 0o755);
    const reg = new ArtifactsRegistry(storage, tmp);
    reg.save("a.txt", "hello");
    expect(mode(storage)).toBe(0o700);
    expect(mode(join(storage, "a.txt"))).toBe(0o600);
    chmodSync(join(storage, "a.txt"), 0o644);
    reg.save("a.txt", "again");
    expect(mode(join(storage, "a.txt"))).toBe(0o600);
  });
});
