// Shared binary fixtures for `test/scripts/render-helper-pins-snippet.test.ts`.

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDirs: string[] = [];

export function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browx-helper-pins-snippet-"));
  tempDirs.push(dir);
  return dir;
}

export function cleanupTempDirs(): void {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
}

export function makeFakeElf(label: string): Buffer {
  return Buffer.concat([
    Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]),
    Buffer.from(label, "utf8"),
  ]);
}

export interface FakePeOptions {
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
export function makeFakePe(opts: FakePeOptions = {}): Buffer {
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

  const buf = Buffer.alloc(payloadOffset + labelBytes.length + certBytes.length, 0);

  // DOS header
  buf[0] = 0x4d;
  buf[1] = 0x5a;
  buf.writeUInt32LE(peOffset, 0x3c);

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

  labelBytes.copy(buf, payloadOffset);

  // DataDirectory[4] (IMAGE_DIRECTORY_ENTRY_SECURITY / Certificate Table)
  const certOffset = certOffsetOverride ?? (signed ? payloadOffset + labelBytes.length : 0);
  const certSize = certSizeOverride ?? (signed ? certBytes.length : 0);
  buf.writeUInt32LE(certOffset, optOffset + 144);
  buf.writeUInt32LE(certSize, optOffset + 148);

  if (signed) certBytes.copy(buf, payloadOffset + labelBytes.length);
  return buf;
}

export function makeFakeZip(label = "unsigned-archive"): Buffer {
  return Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from(label, "utf8")]);
}

export function sha256Of(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export interface SignedWinFixture {
  readonly signedWinPath: string;
  readonly unsignedSha: string;
  readonly baseArgs: readonly string[];
}

export function makeSignedWinFixture(
  label: string,
  baseUrl: string,
  signedFilename = "browxai-desktop-helper-win32-x64.exe",
): SignedWinFixture {
  const dir = makeTempDir();
  const unsignedSha = sha256Of(makeFakePe({ label, signed: false }));
  const signedWinPath = join(dir, signedFilename);
  writeFileSync(signedWinPath, makeFakePe({ label, signed: true }));
  const baseArgs = [
    "--version",
    "0.2.0",
    "--base-url",
    baseUrl,
    "--win32-x64-signed",
    signedWinPath,
    "--win32-x64-unsigned-sha256",
    unsignedSha,
  ];
  return { signedWinPath, unsignedSha, baseArgs };
}
