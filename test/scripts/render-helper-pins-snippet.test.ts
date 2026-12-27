import { execFileSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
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
import {
  cleanupTempDirs,
  makeFakeElf,
  makeFakePe,
  makeFakeZip,
  makeSignedWinFixture,
  makeTempDir,
  sha256Of,
} from "./_helper-pins-fixtures.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = join(ROOT, "scripts", "render-helper-pins-snippet.mjs");
const BASE_URL = "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.1.0";
const SIGNER_SUBJECT = "CN=Kalebtec Inc., O=Kalebtec Inc., L=San Francisco, S=California, C=US";
const THUMB_PRIMARY = "a".repeat(64);
const THUMB_RENEWAL = "0123456789abcdef".repeat(4);

afterEach(cleanupTempDirs);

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

    const common = {
      version: "0.1.0",
      linuxX64: x64Path,
      linuxArm64: arm64Path,
      win32X64Unsigned: winExePath,
      win32X64UnsignedArchive: winZipPath,
    };
    const modelA = buildHelperPinModel({ ...common, baseUrl: `${BASE_URL}/` });
    const modelB = buildHelperPinModel({ ...common, baseUrl: BASE_URL });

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
    expect(section).toContain("--win-signer-subject");
    expect(section).toContain("--win-signer-thumbprint");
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

    const v02Url = "https://github.com/kalebteccom/browxai/releases/download/helpers-v0.2.0";
    const buildSigned = (
      win32X64Signed: string,
      extra: Partial<Parameters<typeof buildHelperPinModel>[0]> = {},
    ) =>
      buildHelperPinModel({
        version: "0.2.0",
        baseUrl: BASE_URL,
        win32X64Signed,
        ...extra,
      });

    expect(() =>
      buildSigned(unsignedWinPath, { baseUrl: v02Url, win32X64UnsignedSha256: "a".repeat(64) }),
    ).toThrow(/no Authenticode certificate table/);

    const pe32Path = join(dir, "pe32.exe");
    writeFileSync(pe32Path, makeFakePe({ optMagic: 0x010b, signed: true }));
    expect(() => buildSigned(pe32Path, { win32X64UnsignedSha256: unsignedSha })).toThrow(
      /PE32\+ optional header magic/,
    );

    const fewDirsPath = join(dir, "few-dirs.exe");
    writeFileSync(fewDirsPath, makeFakePe({ numRvaAndSizes: 4, signed: true }));
    expect(() => buildSigned(fewDirsPath, { win32X64UnsignedSha256: unsignedSha })).toThrow(
      /NumberOfRvaAndSizes/,
    );

    const oobCertPath = join(dir, "oob-cert.exe");
    writeFileSync(oobCertPath, makeFakePe({ signed: true, certSizeOverride: 999_999 }));
    expect(() => buildSigned(oobCertPath, { win32X64UnsignedSha256: unsignedSha })).toThrow(
      /exceeds file length/,
    );

    const out = execFileSync(
      process.execPath,
      [
        SCRIPT,
        "--version",
        "0.2.0",
        "--base-url",
        v02Url,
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
      url: `${v02Url}/browxai-desktop-helper-win32-x64.exe`,
      sha256: signedSha,
      bytes: signedWinBuf.length,
    });
    assertValidPin(parsed.pins["win32-x64"]!);

    const tsOut = runCli([
      "--version",
      "0.2.0",
      "--base-url",
      v02Url,
      "--win32-x64-signed",
      signedWinPath,
      "--win32-x64-unsigned",
      unsignedWinPath,
    ]);
    expect(tsOut).toContain('"linux-x64": null,');
    expect(tsOut).toContain('"linux-arm64": null,');
    expect(tsOut).toContain(`sha256: "${signedSha}",`);
    expect(tsOut).toContain(`bytes: ${signedWinBuf.length},`);

    expect(() => buildSigned(signedWinPath, { win32X64UnsignedSha256: signedSha })).toThrow(
      /matches the unsigned CI build digest/,
    );
    expect(() => buildSigned(signedWinPath, { win32X64Unsigned: signedWinPath })).toThrow(
      /matches the unsigned CI build digest/,
    );
    expect(() => buildSigned(signedWinPath)).toThrow(
      /requires --win32-x64-unsigned-sha256 or --win32-x64-unsigned/,
    );
  });

  it("renders RFC 0027 HS2 signer blocks with repeatable thumbprints, default requireTimestamp=true, and safe escaping", () => {
    const { baseArgs } = makeSignedWinFixture("win32-x64-hs2", BASE_URL);
    const jsonOut = execFileSync(
      process.execPath,
      [
        SCRIPT,
        ...baseArgs,
        "--win-signer-subject",
        SIGNER_SUBJECT,
        "--win-signer-thumbprint",
        THUMB_PRIMARY.toUpperCase(),
        "--win-signer-thumbprint",
        THUMB_RENEWAL,
        "--format",
        "json",
      ],
      { encoding: "utf8" },
    );
    const parsed = JSON.parse(jsonOut) as ReturnType<typeof buildHelperPinModel>;
    expect(parsed.pins["win32-x64"]?.signer).toEqual({
      subject: SIGNER_SUBJECT,
      thumbprints: [THUMB_PRIMARY, THUMB_RENEWAL],
      requireTimestamp: true,
    });
    assertValidPin(parsed.pins["win32-x64"]!);

    const tsOut = renderHelperPinsSnippet(parsed);
    expect(tsOut).toContain(
      [
        "    signer: {",
        `      subject: ${JSON.stringify(SIGNER_SUBJECT)},`,
        "      thumbprints: [",
        `        "${THUMB_PRIMARY}",`,
        `        "${THUMB_RENEWAL}",`,
        "      ],",
        "      requireTimestamp: true,",
        "    },",
      ].join("\n"),
    );

    const quotedSubject = 'CN="Kalebtec \\"Lab\\"", O=Kalebtec, C=US';
    const tsFalse = runCli([
      ...baseArgs,
      "--win-signer-subject",
      quotedSubject,
      "--win-signer-thumbprint",
      THUMB_PRIMARY,
      "--win-require-timestamp",
      "false",
    ]);
    expect(tsFalse).toContain(`subject: ${JSON.stringify(quotedSubject)},`);
    expect(tsFalse).toContain("requireTimestamp: false,");
  });

  it("fails closed on invalid, partial, duplicate, or malformed --win-signer-* inputs", () => {
    const { signedWinPath, unsignedSha, baseArgs } = makeSignedWinFixture(
      "win32-x64-refuse",
      BASE_URL,
    );
    const withSigner = (...extra: string[]) =>
      runCli([
        ...baseArgs,
        "--win-signer-subject",
        SIGNER_SUBJECT,
        "--win-signer-thumbprint",
        THUMB_PRIMARY,
        ...extra,
      ]);

    expect(() =>
      runCli([
        "--version",
        "0.2.0",
        "--base-url",
        BASE_URL,
        "--win-signer-subject",
        SIGNER_SUBJECT,
        "--win-signer-thumbprint",
        THUMB_PRIMARY,
      ]),
    ).toThrow(/require --win32-x64-signed/);
    expect(() => runCli([...baseArgs, "--win-signer-thumbprint", THUMB_PRIMARY])).toThrow(
      /--win-signer-thumbprint requires --win-signer-subject/,
    );
    expect(() => runCli([...baseArgs, "--win-signer-subject", SIGNER_SUBJECT])).toThrow(
      /--win-signer-subject requires at least one --win-signer-thumbprint/,
    );
    expect(() => runCli([...baseArgs, "--win-require-timestamp", "true"])).toThrow(
      /--win-require-timestamp requires --win-signer-subject/,
    );

    const badSubjects = [
      "",
      "   ",
      "CN=Bad\nName",
      "CN=Bad\rName",
      "CN=Bad\tName",
      "CN=Bad\x00",
      "CN=Bad\x7f",
    ];
    for (const badSubject of badSubjects) {
      expect(() =>
        runCli([
          ...baseArgs,
          "--win-signer-subject",
          badSubject,
          "--win-signer-thumbprint",
          THUMB_PRIMARY,
        ]),
      ).toThrow(/invalid --win-signer-subject/);
    }

    const badThumbprints = [
      "",
      "a".repeat(40),
      "a".repeat(63),
      "a".repeat(65),
      "z".repeat(64),
      `0x${"a".repeat(62)}`,
      ` ${THUMB_PRIMARY}`,
      `${"aa:".repeat(31)}aa`,
    ];
    for (const badTp of badThumbprints) {
      expect(() =>
        runCli([
          ...baseArgs,
          "--win-signer-subject",
          SIGNER_SUBJECT,
          "--win-signer-thumbprint",
          badTp,
        ]),
      ).toThrow(/invalid --win-signer-thumbprint/);
    }

    expect(() => withSigner("--win-signer-thumbprint", THUMB_PRIMARY)).toThrow(
      /duplicate --win-signer-thumbprint/,
    );
    expect(() => withSigner("--win-signer-thumbprint", THUMB_PRIMARY.toUpperCase())).toThrow(
      /duplicate --win-signer-thumbprint/,
    );

    for (const badBool of ["1", "0", "yes", "no", "TRUE", "False", ""]) {
      expect(() => withSigner("--win-require-timestamp", badBool)).toThrow(
        /invalid --win-require-timestamp/,
      );
    }
    expect(() => withSigner("--win-signer-subject", SIGNER_SUBJECT)).toThrow(
      /may only be specified once/,
    );

    const model = buildHelperPinModel({
      version: "0.2.0",
      baseUrl: BASE_URL,
      win32X64Signed: signedWinPath,
      win32X64UnsignedSha256: unsignedSha,
      winSignerSubject: SIGNER_SUBJECT,
      winSignerThumbprints: [THUMB_PRIMARY],
    });
    expect(() =>
      renderHelperPinsSnippet({
        ...model,
        pins: {
          ...model.pins,
          "win32-x64": {
            ...model.pins["win32-x64"]!,
            signer: {
              subject: SIGNER_SUBJECT,
              thumbprints: [THUMB_PRIMARY.toUpperCase()],
              requireTimestamp: true,
            },
          },
        },
      }),
    ).toThrow(/64 lowercase hex chars/);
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

    const buildV01 = (overrides: Partial<Parameters<typeof buildHelperPinModel>[0]>) =>
      buildHelperPinModel({ version: "0.1.0", baseUrl: BASE_URL, ...overrides });

    expect(() => buildV01({ version: "v0.1.0", linuxX64: elfPath })).toThrow(/invalid --version/);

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
      expect(() => buildV01({ baseUrl: badUrl, linuxX64: elfPath }), badUrl).toThrow(/--base-url/);
    }

    expect(() => buildV01({ win32X64UnsignedSha256: "a".repeat(64) })).toThrow(
      /requires --win32-x64-signed/,
    );
    expect(() => buildV01({ win32X64UnsignedArchive: zipPath })).toThrow(
      /requires --win32-x64-unsigned/,
    );
    expect(() => buildV01({ linuxX64: badPath })).toThrow(/ELF magic/);
    expect(() => buildV01({ win32X64Unsigned: badPath })).toThrow(/PE MZ signature/);
    expect(() => buildV01({ win32X64Unsigned: x86PePath })).toThrow(/AMD64 PE machine type/);
    expect(() => buildV01({ win32X64Unsigned: pePath, win32X64UnsignedArchive: badPath })).toThrow(
      /ZIP local-header magic/,
    );
    expect(() => buildV01({ linuxX64: emptyPath })).toThrow(/empty/);

    if (process.platform !== "win32") {
      const linkPath = join(dir, "link-helper");
      symlinkSync(elfPath, linkPath);
      expect(() => buildV01({ linuxX64: linkPath })).toThrow(/regular non-symlink file/);
    }

    const validUnsignedModel = buildV01({
      win32X64Unsigned: pePath,
      win32X64UnsignedArchive: zipPath,
    });
    expect(() => renderReleasePinSection({ ...validUnsignedModel, version: "v0.1.0" })).toThrow(
      /invalid --version/,
    );
    expect(() =>
      renderReleasePinSection({ ...validUnsignedModel, baseUrl: "https://evil.example/a" }),
    ).toThrow(/--base-url/);
    const u = validUnsignedModel.unsignedWin32X64!;
    for (const badUnsigned of [
      { ...u, filename: "bad;rm -rf /" },
      { ...u, filename: "../evil.exe" },
      { ...u, sha256: "A".repeat(64) },
      { ...u, bytes: 0 },
      { ...u, archive: { ...u.archive!, filename: "bad\nname.zip" } },
      { ...u, archive: { ...u.archive!, sha256: "not-hex" } },
      { ...u, archive: { ...u.archive!, bytes: -1 } },
    ]) {
      expect(() =>
        renderReleasePinSection({ ...validUnsignedModel, unsignedWin32X64: badUnsigned }),
      ).toThrow(/invalid unsignedWin32X64/);
    }
  });
});
