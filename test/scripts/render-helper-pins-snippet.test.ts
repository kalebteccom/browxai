import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildHelperPinModel,
  HELPER_ASSET_NAMES,
  renderHelperPinsSnippet,
  renderReleasePinSection,
  runCli,
} from "../../scripts/render-helper-pins-snippet.mjs";
import { assertValidPin, HELPER_PINS } from "../../src/engine/adapters/desktop/helper-pins.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "scripts", "render-helper-pins-snippet.mjs");
const BASE_URL = "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.1.0";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browx-helper-pins-snippet-"));
  tempDirs.push(dir);
  return dir;
}

function makeFakeElf(label: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
    Buffer.from(label, "utf8"),
  ]);
}

function makeFakePe(machine = 0x8664, label = "win32-helper"): Buffer {
  const buf = Buffer.alloc(0x80 + label.length, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(0x60, 0x3c); // e_lfanew
  buf[0x60] = 0x50; // 'P'
  buf[0x61] = 0x45; // 'E'
  buf[0x62] = 0x00;
  buf[0x63] = 0x00;
  buf.writeUInt16LE(machine, 0x64);
  buf.write(label, 0x80, "utf8");
  return buf;
}

function makeFakeZip(label = "unsigned-archive"): Buffer {
  return Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(label, "utf8")]);
}

function sha256Of(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("render-helper-pins-snippet", () => {
  it("keeps win32-x64 null in src/util/helper-pins-data.ts until an actual signed release is published", () => {
    expect(HELPER_PINS["win32-x64"]).toBeNull();
  });

  it("renders deterministic HELPER_PINS and Windows off-CI signing guidance for unsigned CI builds", () => {
    const dir = makeTempDir();
    const x64Buf = makeFakeElf("linux-x64-bin");
    const arm64Buf = makeFakeElf("linux-arm64-bin");
    const winExeBuf = makeFakePe(0x8664, "unsigned-win32-x64-exe");
    const winZipBuf = makeFakeZip("unsigned-win32-x64-zip");

    const x64Path = join(dir, HELPER_ASSET_NAMES.linuxX64);
    const arm64Path = join(dir, HELPER_ASSET_NAMES.linuxArm64);
    const winExePath = join(dir, HELPER_ASSET_NAMES.win32X64Unsigned);
    const winZipPath = join(dir, HELPER_ASSET_NAMES.win32X64UnsignedArchive);
    writeFileSync(x64Path, x64Buf);
    writeFileSync(arm64Path, arm64Buf);
    writeFileSync(winExePath, winExeBuf);
    writeFileSync(winZipPath, winZipBuf);

    const modelA = buildHelperPinModel({
      version: "0.1.0",
      baseUrl: `${BASE_URL}/`,
      linuxX64: x64Path,
      linuxArm64: arm64Path,
      win32X64Unsigned: winExePath,
      win32X64UnsignedArchive: winZipPath,
    });
    const modelB = buildHelperPinModel({
      version: "0.1.0",
      baseUrl: BASE_URL,
      linuxX64: x64Path,
      linuxArm64: arm64Path,
      win32X64Unsigned: winExePath,
      win32X64UnsignedArchive: winZipPath,
    });

    expect(modelA).toEqual(modelB);
    expect(modelA.pins["linux-x64"]).toEqual({
      version: "0.1.0",
      url: `${BASE_URL}/${HELPER_ASSET_NAMES.linuxX64}`,
      sha256: sha256Of(x64Buf),
      bytes: x64Buf.length,
    });
    expect(modelA.pins["linux-arm64"]).toEqual({
      version: "0.1.0",
      url: `${BASE_URL}/${HELPER_ASSET_NAMES.linuxArm64}`,
      sha256: sha256Of(arm64Buf),
      bytes: arm64Buf.length,
    });
    expect(modelA.pins["win32-x64"]).toBeNull();
    expect(modelA.unsignedWin32X64).toEqual({
      filename: HELPER_ASSET_NAMES.win32X64Unsigned,
      url: `${BASE_URL}/${HELPER_ASSET_NAMES.win32X64Unsigned}`,
      sha256: sha256Of(winExeBuf),
      bytes: winExeBuf.length,
      archive: {
        filename: HELPER_ASSET_NAMES.win32X64UnsignedArchive,
        url: `${BASE_URL}/${HELPER_ASSET_NAMES.win32X64UnsignedArchive}`,
        sha256: sha256Of(winZipBuf),
        bytes: winZipBuf.length,
      },
    });

    assertValidPin(modelA.pins["linux-x64"]!);
    assertValidPin(modelA.pins["linux-arm64"]!);

    const snippet = renderHelperPinsSnippet(modelA);
    expect(snippet).toBe(renderHelperPinsSnippet(modelB));
    expect(snippet).toContain('"win32-x64": null, // keep null until Authenticode-signed');

    const section = renderReleasePinSection(modelA);
    expect(section).toContain("`src/util/helper-pins-data.ts`:");
    expect(section).toContain(sha256Of(winExeBuf));
    expect(section).toContain(sha256Of(winZipBuf));
    expect(section).toContain("--win32-x64-signed path/to/browxai-desktop-helper-win32-x64.exe");
    expect(section).toContain('sha256: "<signed-exe-sha256>"');
    expect(section).not.toContain(
      `"win32-x64": {\n    version: "0.1.0",\n    url: "${BASE_URL}/${HELPER_ASSET_NAMES.win32X64Signed}",\n    sha256: "${sha256Of(winExeBuf)}"`,
    );
  });

  it("renders a valid signed win32-x64 HELPER_PINS entry for operator post-signing updates", () => {
    const dir = makeTempDir();
    const x64Buf = makeFakeElf("linux-x64-bin");
    const arm64Buf = makeFakeElf("linux-arm64-bin");
    const signedWinBuf = makeFakePe(0x8664, "authenticode-signed-win32-x64-exe");

    const x64Path = join(dir, HELPER_ASSET_NAMES.linuxX64);
    const arm64Path = join(dir, HELPER_ASSET_NAMES.linuxArm64);
    const signedWinPath = join(dir, HELPER_ASSET_NAMES.win32X64Signed);
    writeFileSync(x64Path, x64Buf);
    writeFileSync(arm64Path, arm64Buf);
    writeFileSync(signedWinPath, signedWinBuf);

    const out = execFileSync(
      process.execPath,
      [
        SCRIPT,
        "--version",
        "0.2.0",
        "--base-url",
        "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.2.0",
        "--linux-x64",
        x64Path,
        "--linux-arm64",
        arm64Path,
        "--win32-x64-signed",
        signedWinPath,
        "--format",
        "json",
      ],
      { encoding: "utf8" },
    );

    const parsed = JSON.parse(out) as ReturnType<typeof buildHelperPinModel>;
    expect(parsed.unsignedWin32X64).toBeNull();
    expect(parsed.pins["win32-x64"]).toEqual({
      version: "0.2.0",
      url: "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.2.0/browxai-desktop-helper-win32-x64.exe",
      sha256: sha256Of(signedWinBuf),
      bytes: signedWinBuf.length,
    });
    assertValidPin(parsed.pins["win32-x64"]!);

    const tsOut = runCli([
      "--version",
      "0.2.0",
      "--base-url",
      "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.2.0",
      "--win32-x64-signed",
      signedWinPath,
    ]);
    expect(tsOut).toContain('"linux-x64": null,');
    expect(tsOut).toContain('"linux-arm64": null,');
    expect(tsOut).toContain(`sha256: "${sha256Of(signedWinBuf)}",`);
    expect(tsOut).toContain(`bytes: ${signedWinBuf.length},`);
  });

  it("fails closed on invalid version, non-HTTPS or injected URL, symlinks, bad headers, and conflicting flags", () => {
    const dir = makeTempDir();
    const elfPath = join(dir, "helper-linux");
    const pePath = join(dir, "helper-win.exe");
    const x86PePath = join(dir, "helper-x86.exe");
    const zipPath = join(dir, "helper-win.zip");
    const badPath = join(dir, "bad.bin");
    const emptyPath = join(dir, "empty.bin");

    writeFileSync(elfPath, makeFakeElf("ok"));
    writeFileSync(pePath, makeFakePe(0x8664, "ok"));
    writeFileSync(x86PePath, makeFakePe(0x014c, "x86"));
    writeFileSync(zipPath, makeFakeZip("ok"));
    writeFileSync(badPath, Buffer.from("not-a-valid-binary", "utf8"));
    writeFileSync(emptyPath, Buffer.alloc(0));

    expect(() =>
      buildHelperPinModel({ version: "v0.1.0", baseUrl: BASE_URL, linuxX64: elfPath }),
    ).toThrow(/invalid --version/);

    expect(() =>
      buildHelperPinModel({
        version: "0.1.0",
        baseUrl: "http://example.invalid/helpers-v0.1.0",
        linuxX64: elfPath,
      }),
    ).toThrow(/must use https:/);

    expect(() =>
      buildHelperPinModel({
        version: "0.1.0",
        baseUrl: `${BASE_URL}\n//injected`,
        linuxX64: elfPath,
      }),
    ).toThrow(/whitespace, quotes, or backslashes/);

    expect(() =>
      buildHelperPinModel({
        version: "0.1.0",
        baseUrl: BASE_URL,
        win32X64Unsigned: pePath,
        win32X64Signed: pePath,
      }),
    ).toThrow(/cannot pass both/);

    expect(() =>
      buildHelperPinModel({
        version: "0.1.0",
        baseUrl: BASE_URL,
        win32X64UnsignedArchive: zipPath,
      }),
    ).toThrow(/requires --win32-x64-unsigned/);

    expect(() =>
      buildHelperPinModel({ version: "0.1.0", baseUrl: BASE_URL, linuxX64: badPath }),
    ).toThrow(/ELF magic/);

    expect(() =>
      buildHelperPinModel({ version: "0.1.0", baseUrl: BASE_URL, win32X64Unsigned: badPath }),
    ).toThrow(/PE MZ signature/);

    expect(() =>
      buildHelperPinModel({ version: "0.1.0", baseUrl: BASE_URL, win32X64Unsigned: x86PePath }),
    ).toThrow(/AMD64 PE machine type/);

    expect(() =>
      buildHelperPinModel({
        version: "0.1.0",
        baseUrl: BASE_URL,
        win32X64Unsigned: pePath,
        win32X64UnsignedArchive: badPath,
      }),
    ).toThrow(/ZIP local-header magic/);

    expect(() =>
      buildHelperPinModel({ version: "0.1.0", baseUrl: BASE_URL, linuxX64: emptyPath }),
    ).toThrow(/empty/);

    if (process.platform !== "win32") {
      const linkPath = join(dir, "link-helper");
      symlinkSync(elfPath, linkPath);
      expect(() =>
        buildHelperPinModel({ version: "0.1.0", baseUrl: BASE_URL, linuxX64: linkPath }),
      ).toThrow(/regular non-symlink file/);
    }
  });
});
