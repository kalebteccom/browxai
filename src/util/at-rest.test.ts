// At-rest envelope: round trip, every fail-closed path, rotation, the key
// file checks, and that no key bytes or file contents reach an error or a log
// line.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AT_REST_HEADER_BYTES,
  AtRestError,
  atRestKeyFileList,
  decryptAtRest,
  decryptFileTo,
  encryptAtRest,
  encryptFileTo,
  isAtRestEncrypted,
  loadAtRestKeyring,
  openFromDisk,
  readAtRestKeyFile,
  sealForWrite,
  type AtRestKeyring,
  type KeyFileDeps,
} from "./at-rest.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "browx-at-rest-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Write a fresh key file and return its path and base64 text. */
function makeKey(name: string, mode = 0o600): { path: string; b64: string } {
  const b64 = randomBytes(32).toString("base64");
  const path = join(dir, name);
  writeFileSync(path, `${b64}\n`, { mode });
  chmodSync(path, mode);
  return { path, b64 };
}

function ring(path: string, old: string[] = []): AtRestKeyring {
  const k = loadAtRestKeyring({
    BROWX_AT_REST_KEY_FILE: path,
    BROWX_AT_REST_OLD_KEY_FILES: old.join(":"),
  });
  if (!k) throw new Error("expected a keyring");
  return k;
}

/** Everything written to stderr while `fn` runs. */
function captureStderr(fn: () => void): string {
  const out: string[] = [];
  const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
  return out.join("");
}

function errorOf(fn: () => unknown): AtRestError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AtRestError);
    return e as AtRestError;
  }
  throw new Error("expected a throw");
}

const SECRET = '{"cookies":[{"name":"sid","value":"s3cr3t-cookie-value"}],"origins":[]}';

describe("envelope round trip", () => {
  it("decrypts what it encrypted, and the ciphertext does not hold the plaintext", () => {
    const k = ring(makeKey("k").path);
    const sealed = encryptAtRest(k.current!, Buffer.from(SECRET), "storage-state");
    expect(isAtRestEncrypted(sealed)).toBe(true);
    expect(sealed.toString("latin1")).not.toContain("s3cr3t");
    expect(decryptAtRest(k, sealed, "storage-state", "f").toString()).toBe(SECRET);
  });

  it("uses a fresh nonce per write", () => {
    const k = ring(makeKey("k").path);
    const a = encryptAtRest(k.current!, Buffer.from(SECRET), "p");
    const b = encryptAtRest(k.current!, Buffer.from(SECRET), "p");
    expect(a.equals(b)).toBe(false);
  });

  it("round-trips an empty body", () => {
    const k = ring(makeKey("k").path);
    const sealed = encryptAtRest(k.current!, Buffer.alloc(0), "p");
    expect(decryptAtRest(k, sealed, "p", "f").length).toBe(0);
  });
});

describe("fails closed", () => {
  it("refuses a changed ciphertext byte, header byte, or tag byte", () => {
    const k = ring(makeKey("k").path);
    const sealed = encryptAtRest(k.current!, Buffer.from(SECRET), "p");
    for (const at of [AT_REST_HEADER_BYTES + 3, AT_REST_HEADER_BYTES - 1, sealed.length - 1]) {
      const bad = Buffer.from(sealed);
      bad[at] = bad[at]! ^ 0x01;
      expect(errorOf(() => decryptAtRest(k, bad, "p", "slot")).code).toBe("auth-failed");
    }
  });

  it("refuses a file sealed for another purpose", () => {
    const k = ring(makeKey("k").path);
    const sealed = encryptAtRest(k.current!, Buffer.from(SECRET), "storage-state");
    expect(errorOf(() => decryptAtRest(k, sealed, "profile-snapshot\0a", "f")).code).toBe(
      "auth-failed",
    );
  });

  it("refuses a key that is not configured, and names its id", () => {
    const a = ring(makeKey("a").path);
    const b = ring(makeKey("b").path);
    const sealed = encryptAtRest(a.current!, Buffer.from(SECRET), "p");
    const e = errorOf(() => decryptAtRest(b, sealed, "p", "slot"));
    expect(e.code).toBe("unknown-key");
    expect(e.message).toContain(a.current!.id);
  });

  it("refuses an encrypted file when no key is configured", () => {
    const k = ring(makeKey("k").path);
    const sealed = encryptAtRest(k.current!, Buffer.from(SECRET), "p");
    expect(errorOf(() => decryptAtRest(null, sealed, "p", "slot")).code).toBe("key-missing");
  });

  it("refuses an unknown format version before it looks for a key", () => {
    const k = ring(makeKey("k").path);
    const sealed = encryptAtRest(k.current!, Buffer.from(SECRET), "p");
    sealed[8] = 2;
    const e = errorOf(() => decryptAtRest(null, sealed, "p", "slot"));
    expect(e.code).toBe("unsupported-version");
    expect(e.message).toMatch(/version 2/);
  });

  it("refuses a truncated file at every cut", () => {
    const k = ring(makeKey("k").path);
    const sealed = encryptAtRest(k.current!, Buffer.from(SECRET), "p");
    for (const len of [10, AT_REST_HEADER_BYTES, AT_REST_HEADER_BYTES + 5, sealed.length - 1]) {
      const code = errorOf(() => decryptAtRest(k, sealed.subarray(0, len), "p", "slot")).code;
      expect(["truncated", "auth-failed"]).toContain(code);
    }
  });
});

describe("rotation", () => {
  it("writes with the current key and reads files written with an old one", () => {
    const oldKey = makeKey("old");
    const before = ring(oldKey.path);
    const sealedOld = encryptAtRest(before.current!, Buffer.from(SECRET), "p");
    const after = ring(makeKey("new").path, [oldKey.path]);
    expect(after.current!.id).not.toBe(before.current!.id);
    expect(decryptAtRest(after, sealedOld, "p", "f").toString()).toBe(SECRET);
    const sealedNew = sealForWrite(SECRET, "p", after);
    expect(sealedNew.encrypted).toBe(true);
    expect(errorOf(() => decryptAtRest(before, sealedNew.bytes, "p", "f")).code).toBe(
      "unknown-key",
    );
  });

  it("with old keys only, reads encrypted files and writes plaintext", () => {
    const oldKey = makeKey("old");
    const sealed = encryptAtRest(ring(oldKey.path).current!, Buffer.from(SECRET), "p");
    const onlyOld = loadAtRestKeyring({ BROWX_AT_REST_OLD_KEY_FILES: oldKey.path });
    expect(onlyOld?.current).toBeNull();
    expect(decryptAtRest(onlyOld, sealed, "p", "f").toString()).toBe(SECRET);
    expect(sealForWrite(SECRET, "p", onlyOld)).toEqual({
      bytes: Buffer.from(SECRET),
      encrypted: false,
    });
  });

  it("is null, and writes plaintext, when no key file is named", () => {
    expect(loadAtRestKeyring({})).toBeNull();
    expect(sealForWrite(SECRET, "p", null).encrypted).toBe(false);
  });
});

describe("plaintext files", () => {
  it("refuses plaintext while a current key is configured, naming the seal command and not the contents", () => {
    const k = ring(makeKey("k").path);
    const log = captureStderr(() => {
      const e = errorOf(() => openFromDisk(Buffer.from(SECRET), "p", 'named state "prod"', k));
      expect(e.code).toBe("plaintext-refused");
      expect(e.message).toMatch(/named state "prod" is not encrypted at rest/);
      expect(e.message).toContain("browxai at-rest seal");
      expect(e.message).not.toContain("s3cr3t");
    });
    expect(log).toBe("");
  });

  it("passes plaintext through silently when no key is configured", () => {
    const log = captureStderr(() => {
      expect(openFromDisk(Buffer.from(SECRET), "p", "f", null).encrypted).toBe(false);
    });
    expect(log).toBe("");
  });

  it("passes plaintext through when only old keys are configured", () => {
    const onlyOld = loadAtRestKeyring({ BROWX_AT_REST_OLD_KEY_FILES: makeKey("old").path });
    expect(openFromDisk(Buffer.from(SECRET), "p", "f", onlyOld).encrypted).toBe(false);
  });
});

describe("key file list for the protected paths", () => {
  it("parses each entry on its own, so a malformed one keeps the others protected", () => {
    const current = join(dir, "current.key");
    const good = join(dir, "good.key");
    const list = atRestKeyFileList(
      {
        BROWX_AT_REST_KEY_FILE: current,
        BROWX_AT_REST_OLD_KEY_FILES: `relative/old.key:${good}:~/home.key`,
      },
      { home: "/home/me", platform: "linux" },
    );
    expect(list).toEqual([current, "relative/old.key", good, "/home/me/home.key"]);
  });

  it("is empty with nothing set", () => {
    expect(atRestKeyFileList({})).toEqual([]);
  });
});

describe("streamed files", () => {
  it("round-trips a file larger than one read chunk", () => {
    const k = ring(makeKey("k").path);
    const body = randomBytes((1 << 20) * 2 + 123);
    writeFileSync(join(dir, "plain"), body);
    encryptFileTo(k.current!, join(dir, "plain"), join(dir, "enc"), "p", 0o600);
    const enc = readFileSync(join(dir, "enc"));
    expect(isAtRestEncrypted(enc)).toBe(true);
    expect(decryptAtRest(k, enc, "p", "f").equals(body)).toBe(true);
    decryptFileTo(k, join(dir, "enc"), join(dir, "out"), "p", { label: "f", mode: 0o600 });
    expect(readFileSync(join(dir, "out")).equals(body)).toBe(true);
  });

  it("leaves no output file when the tag fails", () => {
    const k = ring(makeKey("k").path);
    writeFileSync(join(dir, "plain"), SECRET);
    encryptFileTo(k.current!, join(dir, "plain"), join(dir, "enc"), "p", 0o600);
    const enc = readFileSync(join(dir, "enc"));
    enc[AT_REST_HEADER_BYTES] = enc[AT_REST_HEADER_BYTES]! ^ 0xff;
    writeFileSync(join(dir, "enc"), enc);
    const e = errorOf(() =>
      decryptFileTo(k, join(dir, "enc"), join(dir, "out"), "p", { label: "f", mode: 0o600 }),
    );
    expect(e.code).toBe("auth-failed");
    expect(existsSync(join(dir, "out"))).toBe(false);
  });

  it("refuses a truncated streamed file", () => {
    const k = ring(makeKey("k").path);
    writeFileSync(join(dir, "plain"), SECRET);
    encryptFileTo(k.current!, join(dir, "plain"), join(dir, "enc"), "p", 0o600);
    writeFileSync(join(dir, "enc"), readFileSync(join(dir, "enc")).subarray(0, 20));
    const e = errorOf(() =>
      decryptFileTo(k, join(dir, "enc"), join(dir, "out"), "p", { label: "f", mode: 0o600 }),
    );
    expect(e.code).toBe("truncated");
    expect(existsSync(join(dir, "out"))).toBe(false);
  });

  it("decrypts via sibling temp file and refuses to clobber an existing dest", () => {
    const k = ring(makeKey("k").path);
    writeFileSync(join(dir, "plain"), SECRET);
    encryptFileTo(k.current!, join(dir, "plain"), join(dir, "enc"), "p", 0o600);
    writeFileSync(join(dir, "out"), "existing");
    expect(() =>
      decryptFileTo(k, join(dir, "enc"), join(dir, "out"), "p", { label: "f", mode: 0o600 }),
    ).toThrow(/EEXIST/);
    expect(readFileSync(join(dir, "out"), "utf8")).toBe("existing");
  });

  it.skipIf(process.platform === "win32")(
    "refuses symlinks and non-regular files in encryptFileTo and decryptFileTo",
    () => {
      const k = ring(makeKey("k").path);
      writeFileSync(join(dir, "plain"), SECRET);
      symlinkSync(join(dir, "plain"), join(dir, "plain.link"));
      expect(() =>
        encryptFileTo(k.current!, join(dir, "plain.link"), join(dir, "enc"), "p", 0o600),
      ).toThrow();
      expect(existsSync(join(dir, "enc"))).toBe(false);

      const fifo = join(dir, "src.fifo");
      execFileSync("mkfifo", ["-m", "600", fifo]);
      expect(() => encryptFileTo(k.current!, fifo, join(dir, "enc"), "p", 0o600)).toThrow();
      expect(existsSync(join(dir, "enc"))).toBe(false);
      expect(() =>
        decryptFileTo(k, fifo, join(dir, "out"), "p", { label: "fifo", mode: 0o600 }),
      ).toThrow();
      expect(existsSync(join(dir, "out"))).toBe(false);
    },
  );
});

describe.skipIf(process.platform === "win32")("key file checks (POSIX)", () => {
  it("accepts an owner-only key file", () => {
    expect(readAtRestKeyFile(makeKey("k", 0o600).path).id).toMatch(/^[0-9a-f]{16}$/);
    expect(readAtRestKeyFile(makeKey("r", 0o400).path).id).toMatch(/^[0-9a-f]{16}$/);
  });

  it("refuses a group- or world-readable key file", () => {
    for (const mode of [0o640, 0o644, 0o604, 0o620]) {
      const e = errorOf(() => readAtRestKeyFile(makeKey(`k${mode}`, mode).path));
      expect(e.code).toBe("key-config");
      expect(e.message).toMatch(/chmod 600/);
    }
  });

  it("refuses a key file another user owns", () => {
    const { path } = makeKey("k");
    const e = errorOf(() => readAtRestKeyFile(path, { uid: () => 424242 }));
    expect(e.message).toMatch(/another user/);
  });

  it("refuses a directory, a missing file, and a relative path", () => {
    mkdirSync(join(dir, "d"), { mode: 0o700 });
    expect(errorOf(() => readAtRestKeyFile(join(dir, "d"))).message).toMatch(/not a regular/);
    expect(errorOf(() => readAtRestKeyFile(join(dir, "nope"))).message).toMatch(/ENOENT/);
    expect(errorOf(() => loadAtRestKeyring({ BROWX_AT_REST_KEY_FILE: "keys/k" })).message).toMatch(
      /absolute path/,
    );
  });

  it("refuses content that is not a base64 32-byte key", () => {
    for (const body of [
      "hello",
      randomBytes(16).toString("base64"),
      randomBytes(48).toString("base64"),
    ]) {
      const path = join(dir, `bad-${body.length}`);
      writeFileSync(path, body, { mode: 0o600 });
      expect(errorOf(() => readAtRestKeyFile(path)).message).toMatch(/base64 32-byte key/);
    }
  });

  it("refuses a FIFO without opening it, so the read cannot hang", () => {
    const fifo = join(dir, "fifo.key");
    execFileSync("mkfifo", ["-m", "600", fifo]);
    expect(errorOf(() => readAtRestKeyFile(fifo)).message).toMatch(/not a regular file/);
  });

  it("refuses a key file in a directory every user can write, unless it is sticky", () => {
    const open = join(dir, "open");
    mkdirSync(open);
    chmodSync(open, 0o777);
    const path = join(open, "k");
    writeFileSync(path, randomBytes(32).toString("base64"), { mode: 0o600 });
    expect(errorOf(() => readAtRestKeyFile(path)).message).toMatch(
      /directory .* is writable by every user \(mode 0777\)/,
    );
    chmodSync(open, 0o1777);
    expect(readAtRestKeyFile(path).id).toMatch(/^[0-9a-f]{16}$/);
  });

  it("refuses a key file in a non-sticky group-writable dir owned by another user", () => {
    const grp = join(dir, "grp");
    mkdirSync(grp, { mode: 0o770 });
    chmodSync(grp, 0o770);
    const path = join(grp, "k");
    writeFileSync(path, randomBytes(32).toString("base64"), { mode: 0o600 });
    const realGrp = realpathSync(grp);
    const otherUid = (process.getuid?.() ?? 0) + 1;
    // Keep the key file owned by the current user so checkKeyStat passes and
    // checkOneKeyDir actually exercises the dir-owner mismatch branch.
    const stat: NonNullable<KeyFileDeps["statSync"]> = (p) => {
      const st = statSync(p);
      if (p === grp || p === realGrp) {
        return Object.assign(Object.create(Object.getPrototypeOf(st)) as Stats, st, {
          uid: otherUid,
        });
      }
      return st;
    };
    expect(errorOf(() => readAtRestKeyFile(path, { statSync: stat })).message).toMatch(
      /group-writable and owned by another user/,
    );
    chmodSync(grp, 0o1770);
    expect(readAtRestKeyFile(path, { statSync: stat }).id).toMatch(/^[0-9a-f]{16}$/);
  });

  it("refuses a symlinked key file whose real target lives in a world-writable dir", () => {
    const open = join(dir, "open");
    const safe = join(dir, "safe");
    mkdirSync(open);
    chmodSync(open, 0o777);
    mkdirSync(safe, { mode: 0o700 });
    const target = join(open, "k");
    writeFileSync(target, randomBytes(32).toString("base64"), { mode: 0o600 });
    const link = join(safe, "k");
    symlinkSync(target, link);
    expect(errorOf(() => readAtRestKeyFile(link)).message).toMatch(
      /writable by every user \(mode 0777\)/,
    );
  });

  it("refuses a non-canonical 32-byte base64 key with non-zero trailing padding bits", () => {
    const canonical = randomBytes(32).toString("base64");
    const nonCanonical = canonical.slice(0, 42) + "B=";
    const path = join(dir, "noncanon.key");
    writeFileSync(path, `${nonCanonical}\n`, { mode: 0o600 });
    expect(errorOf(() => readAtRestKeyFile(path)).message).toMatch(/base64 32-byte key/);
  });

  it("a bad old key file refuses the whole keyring", () => {
    const good = makeKey("good");
    const loose = makeKey("loose", 0o644);
    expect(
      errorOf(() =>
        loadAtRestKeyring({
          BROWX_AT_REST_KEY_FILE: good.path,
          BROWX_AT_REST_OLD_KEY_FILES: loose.path,
        }),
      ).code,
    ).toBe("key-config");
  });
});

describe("key file checks (Windows)", () => {
  const OWNER_SID = "S-1-5-21-1000-2000-3000-1001";
  const OWNER_ACCOUNT = "HOST\\alice";

  function winAclFor(fileAces: readonly string[], dirAces: readonly string[]): KeyFileDeps {
    return {
      platform: "win32",
      windowsAcl: {
        currentUserSid: OWNER_SID,
        currentUserAccount: OWNER_ACCOUNT,
        execTool: (_file, args) => {
          const target = args[0] ?? "";
          const aces = target === dir || target === realpathSync(dir) ? dirAces : fileAces;
          return `${target} ${aces.join("\n    ")}\n\nSuccessfully processed 1 files; Failed processing 0 files\n`;
        },
      },
    };
  }

  it("accepts a key file with a private NTFS ACL even when POSIX mode bits are wide", () => {
    const { path } = makeKey("k", 0o644);
    const deps = winAclFor(
      [`${OWNER_ACCOUNT}:(F)`, "NT AUTHORITY\\SYSTEM:(F)", "BUILTIN\\Administrators:(F)"],
      [`${OWNER_ACCOUNT}:(OI)(CI)(F)`, "NT AUTHORITY\\SYSTEM:(OI)(CI)(F)"],
    );
    expect(readAtRestKeyFile(path, deps).id).toMatch(/^[0-9a-f]{16}$/);
  });

  it("refuses a key file granting read or write access to another principal on NTFS", () => {
    const { path } = makeKey("k", 0o600);
    const readableByUsers = winAclFor(
      [`${OWNER_ACCOUNT}:(F)`, "BUILTIN\\Users:(R)"],
      [`${OWNER_ACCOUNT}:(OI)(CI)(F)`],
    );
    expect(errorOf(() => readAtRestKeyFile(path, readableByUsers)).message).toMatch(
      /grants access to another principal on NTFS/,
    );

    const writableByEveryone = winAclFor(
      [`${OWNER_ACCOUNT}:(F)`, "Everyone:(M)"],
      [`${OWNER_ACCOUNT}:(OI)(CI)(F)`],
    );
    expect(errorOf(() => readAtRestKeyFile(path, writableByEveryone)).message).toMatch(
      /grants access to another principal on NTFS/,
    );
  });

  it("refuses a key directory granting write access to an untrusted principal on NTFS", () => {
    const { path } = makeKey("k", 0o600);
    const writableDir = winAclFor(
      [`${OWNER_ACCOUNT}:(F)`],
      [`${OWNER_ACCOUNT}:(OI)(CI)(F)`, "BUILTIN\\Users:(OI)(CI)(M)"],
    );
    expect(errorOf(() => readAtRestKeyFile(path, writableDir)).message).toMatch(
      /windows-acl-unsafe-principal/,
    );
  });

  it("fails closed on win32 when whoami.exe or icacls.exe fails", () => {
    const { path } = makeKey("k", 0o600);
    expect(
      errorOf(() =>
        readAtRestKeyFile(path, {
          platform: "win32",
          windowsAcl: {
            execTool: () => {
              throw new Error("ENOENT");
            },
          },
        }),
      ).message,
    ).toMatch(/whoami\.exe failed/);

    expect(
      errorOf(() =>
        readAtRestKeyFile(path, {
          platform: "win32",
          windowsAcl: {
            currentUserSid: OWNER_SID,
            execTool: () => {
              throw new Error("icacls failed");
            },
          },
        }),
      ).message,
    ).toMatch(/icacls\.exe failed/);
  });
});

describe("no key material or contents in errors and logs", () => {
  it("keeps the key and the plaintext out of every failure message and log line", () => {
    const key = makeKey("k");
    const k = ring(key.path);
    const sealed = encryptAtRest(k.current!, Buffer.from(SECRET), "p");
    const keyHex = k.current!.key.toString("hex");
    const messages: string[] = [];
    const log = captureStderr(() => {
      const bad = Buffer.from(sealed);
      bad[bad.length - 1] = bad[bad.length - 1]! ^ 1;
      const attempts: Array<() => unknown> = [
        () => decryptAtRest(k, bad, "p", "slot"),
        () => decryptAtRest(ring(makeKey("other").path), sealed, "p", "slot"),
        () => decryptAtRest(null, sealed, "p", "slot"),
        () => decryptAtRest(k, sealed.subarray(0, 30), "p", "slot"),
        () => openFromDisk(Buffer.from(SECRET), "p", "slot", k),
      ];
      for (const attempt of attempts) {
        try {
          attempt();
        } catch (e) {
          messages.push(String((e as Error).message) + String((e as Error).stack));
        }
      }
      if (process.platform !== "win32") {
        chmodSync(key.path, 0o644);
        try {
          readAtRestKeyFile(key.path);
        } catch (e) {
          messages.push(String((e as Error).message));
        }
      }
    });
    expect(messages.length).toBeGreaterThanOrEqual(4);
    for (const text of [...messages, log]) {
      expect(text).not.toContain(key.b64);
      expect(text).not.toContain(key.b64.slice(0, 16));
      expect(text).not.toContain(keyHex);
      expect(text).not.toContain(keyHex.slice(0, 16));
      expect(text).not.toContain("s3cr3t");
    }
  });
});
