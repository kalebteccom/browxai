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

interface FakePeOptions {
  machine?: number;
  optMagic?: number;
  numRvaAndSizes?: number;
  label?: string;
  signed?: boolean;
  certOffsetOverride?: number;
  certSizeOverride?: number;
}

/**
 * Build a minimal valid PE32+ image fixture with optional Authenticode
 * Certificate Table (`DataDirectory[4]` at `peOffset + 24 + 144`).
 */
function makeFakePe(opts: FakePeOptions = {}): Buffer {
  const {
    machine = 0x8664,
    optMagic = 0x020b,
    numRvaAndSizes = 16,
    label = "win32-helper",
    signed = false,
    certOffsetOverride,
    certSizeOverride,
  } = opts;

  const peOffset = 0x60;
  const sizeOfOptionalHeader = 240; // Standard PE32+ optional header with 16 data directories
  const optOffset = peOffset + 24;
  const payloadOffset = optOffset + sizeOfOptionalHeader;
  const labelBytes = Buffer.from(label, "utf8");
  const certBytes = signed
    ? Buffer.from("FAKE-PKCS7-AUTHENTICODE-SIGNATURE-BLOCK", "utf8")
    : Buffer.alloc(0);

  const totalSize = payloadOffset + labelBytes.length + certBytes.length;
  const buf = Buffer.alloc(totalSize, 0);

  // DOS header
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(peOffset, 0x3c); // e_lfanew

  // PE\0\0 signature + COFF header
  buf[peOffset] = 0x50;
  buf[peOffset + 1] = 0x45;
  buf[peOffset + 2] = 0x00;
  buf[peOffset + 3] = 0x00;
  buf.writeUInt16LE(machine, peOffset + 4);
  buf.writeUInt16LE(sizeOfOptionalHeader, peOffset + 20);

  // PE32+ Optional Header
  buf.writeUInt16LE(optMagic, optOffset);
  buf.writeUInt32LE(numRvaAndSizes, optOffset + 108);

  // Payload
  labelBytes.copy(buf, payloadOffset);

  // DataDirectory[4] (IMAGE_DIRECTORY_ENTRY_SECURITY / Certificate Table)
  const certOffset = certOffsetOverride ?? (signed ? payloadOffset + labelBytes.length : 0);
  const certSize = certSizeOverride ?? (signed ? certBytes.length : 0);
  buf.writeUInt32LE(certOffset, optOffset + 144);
  buf.writeUInt32LE(certSize, optOffset + 148);

  if (signed) {
    certBytes.copy(buf, payloadOffset + labelBytes.length);
  }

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
    const winExeBuf = makeFakePe({ label: "unsigned-win32-x64-exe", signed: false });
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
      sha256: sha256Of(winExeBuf),
      bytes: winExeBuf.length,
      archive: {
        filename: HELPER_ASSET_NAMES.win32X64UnsignedArchive,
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
    expect(section).toContain(`--win32-x64-unsigned-sha256 "${sha256Of(winExeBuf)}"`);
    expect(section).toContain('sha256: "<signed-exe-sha256>"');
    expect(section).not.toContain(
      `"win32-x64": {\n    version: "0.1.0",\n    url: "${BASE_URL}/${HELPER_ASSET_NAMES.win32X64Signed}",\n    sha256: "${sha256Of(winExeBuf)}"`,
    );
  });

  it("accepts a signed PE32+ with valid Authenticode certificate table and rejects unsigned or matching-digest binaries", () => {
    const dir = makeTempDir();
    const x64Buf = makeFakeElf("linux-x64-bin");
    const arm64Buf = makeFakeElf("linux-arm64-bin");
    const unsignedWinBuf = makeFakePe({ label: "win32-x64-exe", signed: false });
    const signedWinBuf = makeFakePe({ label: "win32-x64-exe", signed: true });
    const unsignedSha = sha256Of(unsignedWinBuf);
    const signedSha = sha256Of(signedWinBuf);

    const x64Path = join(dir, HELPER_ASSET_NAMES.linuxX64);
    const arm64Path = join(dir, HELPER_ASSET_NAMES.linuxArm64);
    const unsignedWinPath = join(dir, HELPER_ASSET_NAMES.win32X64Unsigned);
    const signedWinPath = join(dir, HELPER_ASSET_NAMES.win32X64Signed);
    writeFileSync(x64Path, x64Buf);
    writeFileSync(arm64Path, arm64Buf);
    writeFileSync(unsignedWinPath, unsignedWinBuf);
    writeFileSync(signedWinPath, signedWinBuf);

    // (a) Unsigned PE is rejected by --win32-x64-signed
    expect(() =>
      buildHelperPinModel({
        version: "0.2.0",
        baseUrl: "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.2.0",
        win32X64Signed: unsignedWinPath,
        win32X64UnsignedSha256: "a".repeat(64),
      }),
    ).toThrow(/no Authenticode certificate table/);

    // Invalid PE32+ headers / truncated cert table are also rejected
    const pe32Path = join(dir, "pe32.exe");
    writeFileSync(pe32Path, makeFakePe({ optMagic: 0x010b, signed: true }));
    expect(() =>
      buildHelperPinModel({
        version: "0.2.0",
        baseUrl: BASE_URL,
        win32X64Signed: pe32Path,
        win32X64UnsignedSha256: unsignedSha,
      }),
    ).toThrow(/PE32\+ optional header magic/);

    const fewDirsPath = join(dir, "few-dirs.exe");
    writeFileSync(fewDirsPath, makeFakePe({ numRvaAndSizes: 4, signed: true }));
    expect(() =>
      buildHelperPinModel({
        version: "0.2.0",
        baseUrl: BASE_URL,
        win32X64Signed: fewDirsPath,
        win32X64UnsignedSha256: unsignedSha,
      }),
    ).toThrow(/NumberOfRvaAndSizes/);

    const oobCertPath = join(dir, "oob-cert.exe");
    writeFileSync(oobCertPath, makeFakePe({ signed: true, certSizeOverride: 999_999 }));
    expect(() =>
      buildHelperPinModel({
        version: "0.2.0",
        baseUrl: BASE_URL,
        win32X64Signed: oobCertPath,
        win32X64UnsignedSha256: unsignedSha,
      }),
    ).toThrow(/exceeds file length/);

    // (b) Signed PE with valid non-zero certificate table + differing unsigned digest is accepted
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
        "--win32-x64-unsigned-sha256",
        unsignedSha,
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
      sha256: signedSha,
      bytes: signedWinBuf.length,
    });
    assertValidPin(parsed.pins["win32-x64"]!);

    // Also accepted when passing --win32-x64-unsigned file alongside --win32-x64-signed
    const tsOut = runCli([
      "--version",
      "0.2.0",
      "--base-url",
      "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.2.0",
      "--win32-x64-signed",
      signedWinPath,
      "--win32-x64-unsigned",
      unsignedWinPath,
    ]);
    expect(tsOut).toContain('"linux-x64": null,');
    expect(tsOut).toContain('"linux-arm64": null,');
    expect(tsOut).toContain(`sha256: "${signedSha}",`);
    expect(tsOut).toContain(`bytes: ${signedWinBuf.length},`);

    // (c) Signed PE whose SHA-256 equals the unsigned digest is rejected (via sha256 flag and via file)
    expect(() =>
      buildHelperPinModel({
        version: "0.2.0",
        baseUrl: BASE_URL,
        win32X64Signed: signedWinPath,
        win32X64UnsignedSha256: signedSha,
      }),
    ).toThrow(/matches the unsigned CI build digest/);

    expect(() =>
      buildHelperPinModel({
        version: "0.2.0",
        baseUrl: BASE_URL,
        win32X64Signed: signedWinPath,
        win32X64Unsigned: signedWinPath,
      }),
    ).toThrow(/matches the unsigned CI build digest/);

    // Signed PE without unsigned digest/file comparison is rejected
    expect(() =>
      buildHelperPinModel({
        version: "0.2.0",
        baseUrl: BASE_URL,
        win32X64Signed: signedWinPath,
      }),
    ).toThrow(/requires --win32-x64-unsigned-sha256 or --win32-x64-unsigned/);
  });

  it("pins --base-url strictly to https://github.com/kalebteccom/browxai/releases/download/ and fails closed on bad inputs", () => {
    const dir = makeTempDir();
    const elfPath = join(dir, "helper-linux");
    const pePath = join(dir, "helper-win.exe");
    const x86PePath = join(dir, "helper-x86.exe");
    const zipPath = join(dir, "helper-win.zip");
    const badPath = join(dir, "bad.bin");
    const emptyPath = join(dir, "empty.bin");

    writeFileSync(elfPath, makeFakeElf("ok"));
    writeFileSync(pePath, makeFakePe({ machine: 0x8664, label: "ok" }));
    writeFileSync(x86PePath, makeFakePe({ machine: 0x014c, label: "x86" }));
    writeFileSync(zipPath, makeFakeZip("ok"));
    writeFileSync(badPath, Buffer.from("not-a-valid-binary", "utf8"));
    writeFileSync(emptyPath, Buffer.alloc(0));

    expect(() =>
      buildHelperPinModel({ version: "v0.1.0", baseUrl: BASE_URL, linuxX64: elfPath }),
    ).toThrow(/invalid --version/);

    // Reject non-HTTPS, other hosts, other org/repo, missing trailing slash/tag, traversal, query/hash
    for (const badUrl of [
      "http://github.com/kalebteccom/browxai/releases/download/helpers-v0.1.0",
      "https://evil.example/kalebteccom/browxai/releases/download/helpers-v0.1.0",
      "https://github.com.evil.example/kalebteccom/browxai/releases/download/helpers-v0.1.0",
      "https://github.com/otherorg/browxai/releases/download/helpers-v0.1.0",
      "https://github.com/kalebteccom/otherrepo/releases/download/helpers-v0.1.0",
      "https://github.com/kalebteccom/browxai/releases/download",
      "https://github.com/kalebteccom/browxai/releases/download/",
      "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.1.0/extra",
      "https://github.com/kalebteccom/browxai/releases/download/../other/helpers-v0.1.0",
      "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.1.0?foo=bar",
      "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.1.0#frag",
      "https://user@github.com/kalebteccom/browxai/releases/download/helpers-v0.1.0",
      `${BASE_URL}\n//injected`,
    ]) {
      expect(
        () => buildHelperPinModel({ version: "0.1.0", baseUrl: badUrl, linuxX64: elfPath }),
        badUrl,
      ).toThrow(/--base-url/);
    }

    expect(() =>
      buildHelperPinModel({
        version: "0.1.0",
        baseUrl: BASE_URL,
        win32X64UnsignedSha256: "a".repeat(64),
      }),
    ).toThrow(/requires --win32-x64-signed/);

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
