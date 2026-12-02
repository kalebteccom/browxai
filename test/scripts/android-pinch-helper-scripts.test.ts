// Static and POSIX script unit tests for RFC 0018 S3 helper build/pin scripts
// (`helpers/android/pinch/{build.sh,fetch-d8.sh,print-pin.sh}`).
// Never performs network calls and never bundles a compiled .dex into npm.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANDROID_PINCH_HELPER_PIN,
  ANDROID_PINCH_MAX_BYTES,
  assertValidPinchPin,
} from "../../src/engine/adapters/android-app/pinch-helper-pins.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HELPER_DIR = join(ROOT, "helpers", "android", "pinch");
const BUILD_SH = join(HELPER_DIR, "build.sh");
const FETCH_D8_SH = join(HELPER_DIR, "fetch-d8.sh");
const PRINT_PIN_SH = join(HELPER_DIR, "print-pin.sh");

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browx-pinch-scripts-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("RFC 0018 S3 distribution posture", () => {
  it("keeps ANDROID_PINCH_HELPER_PIN null and excludes helpers/ from npm package files", () => {
    expect(ANDROID_PINCH_HELPER_PIN).toBeNull();
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      files?: string[];
    };
    expect(Array.isArray(pkg.files)).toBe(true);
    expect(pkg.files!.some((entry) => entry.includes("helpers") || entry.endsWith(".dex"))).toBe(
      false,
    );
  });

  it("pins exact HTTPS URL, 64-hex SHA-256, byte size, no redirects, and bounded timeouts in fetch-d8.sh", () => {
    const src = readFileSync(FETCH_D8_SH, "utf8");
    expect(src).toMatch(
      /^R8_URL="https:\/\/dl\.google\.com\/dl\/android\/maven2\/com\/android\/tools\/r8\/[0-9.]+\/r8-[0-9.]+\.jar"$/m,
    );
    expect(src).toMatch(/^R8_SHA256="[0-9a-f]{64}"$/m);
    expect(src).toMatch(/^R8_BYTES="[1-9][0-9]+"$/m);
    expect(src).toContain("--max-redirs 0");
    expect(src).toContain("--connect-timeout");
    expect(src).toContain("--max-time");
    expect(src).not.toMatch(/\bcurl\b[^\n]*(?:-fsSL|\s-L\b|--location\b)/);
    expect(src).not.toMatch(/latest/i);
  });
});

describe.skipIf(process.platform === "win32")("helpers/android/pinch shell scripts", () => {
  it("all three scripts pass bash -n syntax validation", () => {
    for (const script of [BUILD_SH, FETCH_D8_SH, PRINT_PIN_SH]) {
      execFileSync("bash", ["-n", script], { stdio: "pipe" });
    }
  });

  it("print-pin.sh emits a valid AndroidPinchHelperPin snippet and rejects invalid inputs", () => {
    const dir = makeTempDir();
    const dexPath = join(dir, "browxai-pinch.dex");
    const payload = Buffer.concat([
      Buffer.from("dex\n035\0", "ascii"),
      Buffer.from("unit-test-dex"),
    ]);
    writeFileSync(dexPath, payload);
    chmodSync(dexPath, 0o444);

    const expectedSha = createHash("sha256").update(payload).digest("hex");
    const url =
      "https://github.com/kalebteccom/browxai/releases/download/v0.25.0/browxai-pinch.dex";
    const out = execFileSync(
      "bash",
      [PRINT_PIN_SH, "--dex", dexPath, "--version", "0.25.0", "--url", url],
      { encoding: "utf8" },
    );

    const versionMatch = /version:\s*"([^"]+)"/.exec(out);
    const urlMatch = /url:\s*"([^"]+)"/.exec(out);
    const shaMatch = /sha256:\s*"([0-9a-f]{64})"/.exec(out);
    const bytesMatch = /bytes:\s*(\d+)/.exec(out);

    expect(versionMatch?.[1], out).toBe("0.25.0");
    expect(urlMatch?.[1], out).toBe(url);
    expect(shaMatch?.[1], out).toBe(expectedSha);
    expect(Number(bytesMatch?.[1]), out).toBe(payload.length);

    expect(() =>
      assertValidPinchPin({
        version: versionMatch![1]!,
        url: urlMatch![1]!,
        sha256: shaMatch![1]!,
        bytes: Number(bytesMatch![1]!),
      }),
    ).not.toThrow();

    // Non-HTTPS URL and newline-injected URL rejected.
    expect(() =>
      execFileSync(
        "bash",
        [
          PRINT_PIN_SH,
          "--dex",
          dexPath,
          "--version",
          "0.25.0",
          "--url",
          "http://example.invalid/p.dex",
        ],
        { stdio: "pipe" },
      ),
    ).toThrow();
    expect(() =>
      execFileSync(
        "bash",
        [PRINT_PIN_SH, "--dex", dexPath, "--version", "0.25.0", "--url", `${url}\n//injected`],
        { stdio: "pipe" },
      ),
    ).toThrow();

    // Symlink DEX rejected.
    const linkDex = join(dir, "link.dex");
    symlinkSync(dexPath, linkDex);
    expect(() =>
      execFileSync("bash", [PRINT_PIN_SH, "--dex", linkDex, "--version", "0.25.0", "--url", url], {
        stdio: "pipe",
      }),
    ).toThrow();

    // Non-DEX magic rejected.
    const notDex = join(dir, "not.dex");
    writeFileSync(notDex, Buffer.from("not-a-dex-file", "utf8"));
    expect(() =>
      execFileSync("bash", [PRINT_PIN_SH, "--dex", notDex, "--version", "0.25.0", "--url", url], {
        stdio: "pipe",
      }),
    ).toThrow();

    // Oversized DEX (> 64 KiB) rejected.
    const bigDex = join(dir, "big.dex");
    writeFileSync(
      bigDex,
      Buffer.concat([
        Buffer.from("dex\n035\0", "ascii"),
        Buffer.alloc(ANDROID_PINCH_MAX_BYTES, 0x41),
      ]),
    );
    expect(() =>
      execFileSync("bash", [PRINT_PIN_SH, "--dex", bigDex, "--version", "0.25.0", "--url", url], {
        stdio: "pipe",
      }),
    ).toThrow();
  });

  it("fetch-d8.sh --check-only fails closed on missing, symlinked, or tampered cached JAR without network", () => {
    const dir = makeTempDir();
    const missing = join(dir, "missing.jar");
    expect(() =>
      execFileSync("bash", [FETCH_D8_SH, "--check-only", "--out", missing], { stdio: "pipe" }),
    ).toThrow();

    const tampered = join(dir, "tampered.jar");
    writeFileSync(tampered, Buffer.from("not-the-real-r8-jar", "utf8"));
    expect(() =>
      execFileSync("bash", [FETCH_D8_SH, "--check-only", "--out", tampered], { stdio: "pipe" }),
    ).toThrow();

    const link = join(dir, "link.jar");
    symlinkSync(tampered, link);
    expect(() =>
      execFileSync("bash", [FETCH_D8_SH, "--check-only", "--out", link], { stdio: "pipe" }),
    ).toThrow();
  });
});
