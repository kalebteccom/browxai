import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANDROID_PINCH_DEX_PATH_ENV,
  ANDROID_PINCH_HELPER_PIN,
  ANDROID_PINCH_MAX_BYTES,
  NATIVE_PINCH_NEEDS_DRIVER_CODE,
  assertValidPinchPin,
  loadVerifiedPinchDex,
  pinchDigestsEqual,
  resolvePinchHelper,
  verifyPinchDexAgainstPin,
  type AndroidPinchHelperPin,
} from "./pinch-helper-pins.js";

const tempDirs: string[] = [];

function makePrivateDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browx-pinch-pins-"));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("ANDROID_PINCH_HELPER_PIN and assertValidPinchPin", () => {
  it("keeps the release pin null until a signed artifact is published", () => {
    expect(ANDROID_PINCH_HELPER_PIN).toBeNull();
  });

  it("accepts a valid HTTPS pin within the 64 KiB cap", () => {
    const pin: AndroidPinchHelperPin = {
      version: "0.25.0",
      url: "https://github.com/kalebteccom/browxai/releases/download/v0.25.0/browxai-pinch.dex",
      sha256: "a".repeat(64),
      bytes: 4096,
    };
    expect(() => assertValidPinchPin(pin)).not.toThrow();
  });

  it("refuses non-HTTPS URLs, malformed digests, and out-of-range byte caps", () => {
    const valid: AndroidPinchHelperPin = {
      version: "0.25.0",
      url: "https://example.invalid/browxai-pinch.dex",
      sha256: "0".repeat(64),
      bytes: 1024,
    };

    expect(() => assertValidPinchPin({ ...valid, version: "   " })).toThrow(
      /android-pinch-invalid-pin/,
    );
    expect(() =>
      assertValidPinchPin({ ...valid, url: "http://example.invalid/browxai-pinch.dex" }),
    ).toThrow(/android-pinch-invalid-pin/);
    expect(() => assertValidPinchPin({ ...valid, url: "not a url" })).toThrow(
      /android-pinch-invalid-pin/,
    );
    expect(() => assertValidPinchPin({ ...valid, sha256: "A".repeat(64) })).toThrow(
      /android-pinch-invalid-pin/,
    );
    expect(() => assertValidPinchPin({ ...valid, sha256: "deadbeef" })).toThrow(
      /android-pinch-invalid-pin/,
    );
    expect(() => assertValidPinchPin({ ...valid, bytes: 0 })).toThrow(/android-pinch-invalid-pin/);
    expect(() => assertValidPinchPin({ ...valid, bytes: ANDROID_PINCH_MAX_BYTES + 1 })).toThrow(
      /android-pinch-invalid-pin/,
    );
    expect(() => assertValidPinchPin({ ...valid, bytes: 12.5 })).toThrow(
      /android-pinch-invalid-pin/,
    );
  });

  it("compares digests in constant time and rejects malformed hex", () => {
    const hex = "0123456789abcdef".repeat(4);
    expect(pinchDigestsEqual(hex, hex)).toBe(true);
    expect(pinchDigestsEqual(hex, hex.toUpperCase())).toBe(true);
    expect(pinchDigestsEqual(hex, `${hex.slice(0, 63)}0`)).toBe(false);
    expect(pinchDigestsEqual("short", "short")).toBe(false);
    expect(pinchDigestsEqual("z".repeat(64), "z".repeat(64))).toBe(false);
  });
});

describe("loadVerifiedPinchDex and resolvePinchHelper", () => {
  it("loads and hashes a read-only regular file inside a private parent directory", () => {
    const dir = makePrivateDir();
    const dexPath = join(dir, "pinch.dex");
    const payload = Buffer.from("dex\n035\0fake-pinch-payload", "utf8");
    writeFileSync(dexPath, payload);
    chmodSync(dexPath, 0o400);

    const loaded = loadVerifiedPinchDex(dexPath);
    expect(loaded).toEqual({
      path: dexPath,
      sha256: sha256Hex(payload),
      bytes: payload.length,
    });
  });

  it("refuses relative paths, missing files, directories, empty files, and >64 KiB files", () => {
    const dir = makePrivateDir();

    expect(() => loadVerifiedPinchDex("relative/pinch.dex")).toThrow(/android-pinch-unsafe-path/);
    expect(() => loadVerifiedPinchDex(join(dir, "missing.dex"))).toThrow(
      /android-pinch-unsafe-path/,
    );

    const subDir = join(dir, "subdir");
    mkdirSync(subDir, { mode: 0o700 });
    expect(() => loadVerifiedPinchDex(subDir)).toThrow(/android-pinch-unsafe-path/);

    const emptyFile = join(dir, "empty.dex");
    writeFileSync(emptyFile, Buffer.alloc(0));
    chmodSync(emptyFile, 0o400);
    expect(() => loadVerifiedPinchDex(emptyFile)).toThrow(/android-pinch-unsafe-path/);

    const bigFile = join(dir, "big.dex");
    writeFileSync(bigFile, Buffer.alloc(ANDROID_PINCH_MAX_BYTES + 1, 0x41));
    chmodSync(bigFile, 0o400);
    expect(() => loadVerifiedPinchDex(bigFile)).toThrow(/android-pinch-unsafe-path/);
  });

  it.skipIf(process.platform === "win32")(
    "refuses symlink targets, symlinked parents, group/world-writable files or parents, and uid mismatches",
    () => {
      const dir = makePrivateDir();
      const target = join(dir, "real.dex");
      writeFileSync(target, Buffer.from("dex-payload"));
      chmodSync(target, 0o400);

      // Symlink target rejected via O_NOFOLLOW.
      const linkFile = join(dir, "link.dex");
      symlinkSync(target, linkFile);
      expect(() => loadVerifiedPinchDex(linkFile)).toThrow(/android-pinch-unsafe-path/);

      // Symlinked parent directory rejected before opening target.
      const linkParent = join(dir, "parent-link");
      const realParent = join(dir, "real-parent");
      mkdirSync(realParent, { mode: 0o700 });
      chmodSync(realParent, 0o700);
      const innerFile = join(realParent, "pinch.dex");
      writeFileSync(innerFile, Buffer.from("dex-payload"));
      chmodSync(innerFile, 0o400);
      symlinkSync(realParent, linkParent);
      expect(() => loadVerifiedPinchDex(join(linkParent, "pinch.dex"))).toThrow(
        /android-pinch-unsafe-path/,
      );

      // Group-writable file rejected.
      const writableFile = join(dir, "writable.dex");
      writeFileSync(writableFile, Buffer.from("dex-payload"));
      chmodSync(writableFile, 0o664);
      expect(() => loadVerifiedPinchDex(writableFile)).toThrow(/android-pinch-unsafe-path/);

      // Group-writable parent directory rejected.
      const writableParent = join(dir, "writable-parent");
      mkdirSync(writableParent, { mode: 0o700 });
      chmodSync(writableParent, 0o775);
      const fileInWritableParent = join(writableParent, "pinch.dex");
      writeFileSync(fileInWritableParent, Buffer.from("dex-payload"));
      chmodSync(fileInWritableParent, 0o400);
      expect(() => loadVerifiedPinchDex(fileInWritableParent)).toThrow(/android-pinch-unsafe-path/);

      // Foreign uid rejected (explicit ctx so this stays root-safe in Docker CI).
      const actualUid = process.getuid ? process.getuid() : 1000;
      expect(() => loadVerifiedPinchDex(target, { platform: "linux", uid: actualUid + 1 })).toThrow(
        /android-pinch-unsafe-path/,
      );
    },
  );

  it("verifies a cached DEX file against an explicit release pin", () => {
    const dir = makePrivateDir();
    const dexPath = join(dir, "cached.dex");
    const payload = Buffer.from("dex-release-bytes");
    writeFileSync(dexPath, payload);
    chmodSync(dexPath, 0o400);

    const pin: AndroidPinchHelperPin = {
      version: "0.25.0",
      url: "https://example.invalid/browxai-pinch.dex",
      sha256: sha256Hex(payload),
      bytes: payload.length,
    };
    expect(verifyPinchDexAgainstPin(dexPath, pin).sha256).toBe(pin.sha256);

    expect(() => verifyPinchDexAgainstPin(dexPath, { ...pin, sha256: "f".repeat(64) })).toThrow(
      /android-pinch-digest-mismatch/,
    );
    expect(() => verifyPinchDexAgainstPin(dexPath, { ...pin, bytes: payload.length + 1 })).toThrow(
      /android-pinch-digest-mismatch/,
    );
  });

  it("resolves env override, explicit pin, or refuses with native-pinch-needs-multitouch-driver", () => {
    expect(() => resolvePinchHelper({})).toThrow(NATIVE_PINCH_NEEDS_DRIVER_CODE);

    const pin: AndroidPinchHelperPin = {
      version: "0.25.0",
      url: "https://example.invalid/browxai-pinch.dex",
      sha256: "b".repeat(64),
      bytes: 2048,
    };
    expect(resolvePinchHelper({}, { pin })).toEqual({ kind: "pin", pin });

    const dir = makePrivateDir();
    const dexPath = join(dir, "override.dex");
    const payload = Buffer.from("override-bytes");
    writeFileSync(dexPath, payload);
    chmodSync(dexPath, 0o400);

    const resolved = resolvePinchHelper({ [ANDROID_PINCH_DEX_PATH_ENV]: dexPath }, { pin });
    expect(resolved).toEqual({
      kind: "override",
      dex: { path: dexPath, sha256: sha256Hex(payload), bytes: payload.length },
    });
  });
});
