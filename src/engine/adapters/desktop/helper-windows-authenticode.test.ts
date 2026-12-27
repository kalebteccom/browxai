// RFC 0027 Slice HS2 unit tests: pin schema `signer` validation, Windows
// Authenticode signature evaluator and verifier, fail-fast path checks,
// weak SHA-1 rejection, multi-thumbprint cert renewal, and install/spawn wiring.

import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import { connectWindowsHelper } from "./connect-windows.js";
import { defaultDesktop, fakeHelper } from "./__fixtures__/fake-helper.js";
import { installDesktopHelper } from "./helper-installer.js";
import { helperPaths, type HelperLayoutContext } from "./helper-layout.js";
import {
  assertValidPin,
  HELPER_PINS,
  type DesktopHelperTarget,
  type HelperPin,
  type HelperPinSigner,
} from "./helper-pins.js";
import type { WindowsAclDeps } from "./helper-windows-acl.js";
import {
  AUTHENTICODE_VERIFY_PS_SCRIPT,
  evaluateAuthenticodeResult,
  isStrongAuthenticodeHashAlgorithm,
  normalizeAuthenticodeSubject,
  parseAuthenticodeJson,
  verifyWindowsHelperAuthenticode,
  type AuthenticodeSignatureInfo,
} from "./helper-windows-authenticode.js";

const SUBJECT = "CN=Kalebtec Inc., O=Kalebtec Inc., L=San Francisco, S=California, C=US";
const THUMB_OLD = "a".repeat(64);
const THUMB_NEW = "0123456789abcdef".repeat(4);
const THUMB_OTHER = "f".repeat(64);
const TEST_WIN_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const DEFAULT_SIGNER: HelperPinSigner = { subject: SUBJECT, thumbprints: [THUMB_OLD] };

const safeWindowsAcl: WindowsAclDeps = {
  currentUserSid: TEST_WIN_SID,
  execTool: (_file, args) =>
    `${args[0]!} NT AUTHORITY\\SYSTEM:(OI)(CI)(F)\r\n    BUILTIN\\Administrators:(OI)(CI)(F)\r\n    ${TEST_WIN_SID}:(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`,
};

const temps: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "browxai-win-auth-"));
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  temps.push(dir);
  return dir;
};
afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

const validInfo = (
  overrides: Partial<AuthenticodeSignatureInfo> = {},
): AuthenticodeSignatureInfo => ({
  status: "Valid",
  signatureType: "Authenticode",
  subject: SUBJECT,
  thumbprintSha256: THUMB_OLD,
  hashAlgorithm: "1.2.840.113549.1.1.11",
  fileDigestAlgorithm: "2.16.840.1.101.3.4.2.1",
  hasTimestamp: true,
  timestampHashAlgorithm: "1.2.840.113549.1.1.11",
  timestampDigestAlgorithm: "2.16.840.1.101.3.4.2.1",
  ...overrides,
});

const makePin = (body: Buffer, overrides: Partial<HelperPin> = {}): HelperPin => ({
  version: "0.2.0",
  url: "https://example.invalid/browxai-desktop-helper-win32-x64.exe",
  sha256: createHash("sha256").update(body).digest("hex"),
  bytes: body.length,
  ...overrides,
});

const pinTable = (
  pin: HelperPin | null,
): Readonly<Record<DesktopHelperTarget, HelperPin | null>> => ({
  "linux-x64": null,
  "linux-arm64": null,
  "win32-x64": pin,
});

const responseOf = (payload: Buffer): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(payload));
        c.close();
      },
    }),
    { status: 200 },
  );

describe("helper-windows-authenticode (RFC 0027 HS2)", () => {
  it("keeps HELPER_PINS['win32-x64'] null and validates pin.signer in assertValidPin", () => {
    expect(HELPER_PINS["win32-x64"]).toBeNull();
    const base = makePin(Buffer.from("helper"));

    expect(() => assertValidPin({ ...base, signer: DEFAULT_SIGNER })).not.toThrow();
    expect(() =>
      assertValidPin({
        ...base,
        signer: {
          subject: SUBJECT,
          thumbprints: [THUMB_OLD.toUpperCase(), THUMB_NEW],
          requireTimestamp: false,
        },
      }),
    ).not.toThrow();

    const invalidSigners: readonly HelperPinSigner[] = [
      { subject: "", thumbprints: [THUMB_OLD] },
      { subject: "   ", thumbprints: [THUMB_OLD] },
      { subject: "CN=Bad\nName", thumbprints: [THUMB_OLD] },
      { subject: SUBJECT, thumbprints: [] },
      { subject: SUBJECT, thumbprints: ["a".repeat(40)] }, // SHA-1 length rejected
      { subject: SUBJECT, thumbprints: ["z".repeat(64)] }, // non-hex rejected
      { subject: SUBJECT, thumbprints: [` ${THUMB_OLD} `] }, // whitespace rejected
      { subject: SUBJECT, thumbprints: [THUMB_OLD, "bad"] },
    ];
    for (const signer of invalidSigners) {
      expect(() => assertValidPin({ ...base, signer })).toThrow(/^desktop-helper-invalid-pin: /);
    }
    expect(() =>
      assertValidPin({
        ...base,
        signer: {
          subject: SUBJECT,
          thumbprints: [THUMB_OLD],
          requireTimestamp: "yes" as unknown as boolean,
        },
      }),
    ).toThrow(/^desktop-helper-invalid-pin: /);
  });

  it("evaluates valid signatures, multi-thumbprint cert renewal, case-normalized subjects, and requireTimestamp=false", () => {
    expect(evaluateAuthenticodeResult(validInfo(), DEFAULT_SIGNER)).toEqual({
      ok: true,
      info: validInfo(),
    });

    // Trimmed ASCII case-insensitive subject DN match, uppercase hex thumbprint, and ECDSA OID/friendly names.
    const normalized = validInfo({
      subject: `  ${SUBJECT.toLowerCase()}  `,
      thumbprintSha256: THUMB_NEW.toUpperCase(),
      hashAlgorithm: "1.2.840.10045.4.3.2",
      fileDigestAlgorithm: "2.16.840.1.101.3.4.2.1",
      timestampHashAlgorithm: "ecdsa-with-SHA256",
      timestampDigestAlgorithm: "2.16.840.1.101.3.4.2.2",
    });
    expect(
      evaluateAuthenticodeResult(normalized, {
        subject: SUBJECT,
        thumbprints: [THUMB_OLD, THUMB_NEW],
      }).ok,
    ).toBe(true);
    expect(normalizeAuthenticodeSubject("  CN=Test, O=Org  ")).toBe("cn=test, o=org");

    // requireTimestamp: false allows untimestamped binary with null timestamp algorithms.
    const noTs = validInfo({
      hasTimestamp: false,
      timestampHashAlgorithm: null,
      timestampDigestAlgorithm: null,
    });
    expect(
      evaluateAuthenticodeResult(noTs, { ...DEFAULT_SIGNER, requireTimestamp: false }).ok,
    ).toBe(true);

    for (const alg of [
      "sha256",
      "SHA-256",
      "sha256RSA",
      "sha384RSA",
      "sha512ECDSA",
      "ecdsa-with-SHA256",
      "ecdsa-with-SHA384",
      "rsa-with-SHA256",
      "1.2.840.10045.4.3.2",
      "2.16.840.1.101.3.4.2.1",
    ]) {
      expect(isStrongAuthenticodeHashAlgorithm(alg)).toBe(true);
    }
    for (const weak of [
      null,
      "",
      "sha1",
      "SHA-1",
      "sha1RSA",
      "ecdsa-with-SHA1",
      "md5RSA",
      "1.3.14.3.2.26",
      "unknown",
    ]) {
      expect(isStrongAuthenticodeHashAlgorithm(weak)).toBe(false);
    }
  });

  it("refuses every invalid Authenticode condition with the exact refusal code and never leaks host paths", () => {
    const hostPath = "C:\\Users\\alice\\.browxai-helpers\\bin\\browxai-desktop-helper.exe";

    for (const badStatus of [
      "NotSigned",
      "HashMismatch",
      "NotTrusted",
      "UnknownError",
      "Incompatible",
    ]) {
      const res = evaluateAuthenticodeResult(validInfo({ status: badStatus }), DEFAULT_SIGNER);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("windows-authenticode-status");
    }
    for (const badType of [null, "", "Catalog", "None"]) {
      const res = evaluateAuthenticodeResult(validInfo({ signatureType: badType }), DEFAULT_SIGNER);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("windows-authenticode-status");
    }

    for (const badSubject of [null, "", "CN=Kalebtec Inc.", "CN=Evil Inc., O=Evil Inc., C=US"]) {
      const res = evaluateAuthenticodeResult(validInfo({ subject: badSubject }), DEFAULT_SIGNER);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("windows-authenticode-subject-mismatch");
    }

    for (const badThumb of [null, "", THUMB_OTHER, "a".repeat(40)]) {
      const res = evaluateAuthenticodeResult(
        validInfo({ thumbprintSha256: badThumb }),
        DEFAULT_SIGNER,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("windows-authenticode-thumbprint-mismatch");
    }

    const missingTsDefault = evaluateAuthenticodeResult(
      validInfo({
        hasTimestamp: false,
        timestampHashAlgorithm: null,
        timestampDigestAlgorithm: null,
      }),
      DEFAULT_SIGNER,
    );
    expect(missingTsDefault.ok).toBe(false);
    if (!missingTsDefault.ok)
      expect(missingTsDefault.code).toBe("windows-authenticode-missing-timestamp");

    const missingTsExplicit = evaluateAuthenticodeResult(
      validInfo({
        hasTimestamp: false,
        timestampHashAlgorithm: null,
        timestampDigestAlgorithm: null,
      }),
      { ...DEFAULT_SIGNER, requireTimestamp: true },
    );
    expect(missingTsExplicit.ok).toBe(false);
    if (!missingTsExplicit.ok)
      expect(missingTsExplicit.code).toBe("windows-authenticode-missing-timestamp");

    for (const weakInfo of [
      validInfo({ hashAlgorithm: "sha1" }),
      validInfo({ hashAlgorithm: "sha1RSA" }),
      validInfo({ hashAlgorithm: "md5RSA" }),
      validInfo({ hashAlgorithm: null }),
      validInfo({ fileDigestAlgorithm: "1.3.14.3.2.26" }), // SHA-1 file digest with SHA-256 cert
      validInfo({ fileDigestAlgorithm: null }),
      validInfo({ timestampHashAlgorithm: "sha1" }),
      validInfo({ timestampHashAlgorithm: "sha1RSA" }),
      validInfo({ timestampHashAlgorithm: null }),
      validInfo({ timestampDigestAlgorithm: "1.3.14.3.2.26" }), // SHA-1 timestamp digest with SHA-256 cert
      validInfo({ timestampDigestAlgorithm: null }),
    ]) {
      const res = evaluateAuthenticodeResult(weakInfo, DEFAULT_SIGNER);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("windows-authenticode-weak-hash");
    }

    // Even with requireTimestamp: false, an explicit SHA-1 timestamp cert or digest must fail closed.
    for (const weakOpt of [
      validInfo({ hasTimestamp: true, timestampHashAlgorithm: "sha1RSA" }),
      validInfo({ hasTimestamp: true, timestampDigestAlgorithm: "1.3.14.3.2.26" }),
    ]) {
      const res = evaluateAuthenticodeResult(weakOpt, {
        ...DEFAULT_SIGNER,
        requireTimestamp: false,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("windows-authenticode-weak-hash");
    }

    // Failed PowerShell invocation and unparseable JSON fail closed without leaking paths.
    const psErr = verifyWindowsHelperAuthenticode(hostPath, DEFAULT_SIGNER, {
      execTool: () => {
        throw new Error(`ETIMEDOUT on ${hostPath}`);
      },
    });
    expect(psErr.ok).toBe(false);
    if (!psErr.ok) {
      expect(psErr.code).toBe("windows-authenticode-failed");
      expect(psErr.reason).not.toContain("alice");
      expect(psErr.reason).not.toContain("C:\\Users");
    }

    for (const badOut of [
      "",
      "not-json",
      "[]",
      "{}",
      '{"status":"Valid"}',
      '{"status":1,"hasTimestamp":true}',
    ]) {
      expect(parseAuthenticodeJson(badOut)).toBeUndefined();
      const res = verifyWindowsHelperAuthenticode(hostPath, DEFAULT_SIGNER, {
        execTool: () => badOut,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("windows-authenticode-parse-failed");
        expect(res.reason).not.toContain("alice");
      }
    }
  });

  it("fails fast on invalid paths before spawning PowerShell and passes target via UTF-8 stdin", () => {
    let calls = 0;
    for (const badPath of [
      "",
      "/reset",
      "C:\\Users\\alice\\*.exe",
      "C:\\bad\x00.exe",
      "\\\\srv\\share\\h.exe",
      "C:\\a\\b.exe:ads",
    ]) {
      const res = verifyWindowsHelperAuthenticode(badPath, DEFAULT_SIGNER, {
        execTool: () => {
          calls += 1;
          return JSON.stringify(validInfo());
        },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("windows-authenticode-invalid-path");
        expect(res.reason).not.toContain("alice");
      }
    }
    expect(calls).toBe(0);

    expect(AUTHENTICODE_VERIFY_PS_SCRIPT).toContain("New-Object System.Text.UTF8Encoding($false)");
    expect(AUTHENTICODE_VERIFY_PS_SCRIPT).toContain("-ErrorAction Stop");
    expect(AUTHENTICODE_VERIFY_PS_SCRIPT).toContain("ComputeHash($cert.RawData)");
    expect(AUTHENTICODE_VERIFY_PS_SCRIPT).not.toContain("GetCertHash(");
    expect(AUTHENTICODE_VERIFY_PS_SCRIPT).toContain("System.Security.Cryptography.Pkcs.SignedCms");
    expect(AUTHENTICODE_VERIFY_PS_SCRIPT).not.toContain("BROWX_");

    const file = "C:\\Users\\alice\\.browxai-helpers\\bin\\browxai-desktop-helper.exe";
    let seenTool = "";
    let seenArgs: readonly string[] = [];
    let seenOpts:
      { encoding: string; timeout: number; windowsHide: boolean; input?: string } | undefined;
    const ok = verifyWindowsHelperAuthenticode(file, DEFAULT_SIGNER, {
      env: { SystemRoot: "D:\\Windows" },
      timeoutMs: 99_999,
      execTool: (tool, args, opts) => {
        seenTool = tool;
        seenArgs = args;
        seenOpts = opts;
        return JSON.stringify(validInfo());
      },
    });
    expect(ok.ok).toBe(true);
    expect(seenTool).toBe("D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    expect(seenArgs).toEqual([
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      AUTHENTICODE_VERIFY_PS_SCRIPT,
    ]);
    expect(seenOpts).toEqual({ encoding: "utf8", timeout: 15_000, windowsHide: true, input: file });

    // Unsafe SystemRoot falls back to C:\Windows.
    let fallbackTool = "";
    verifyWindowsHelperAuthenticode(file, DEFAULT_SIGNER, {
      env: { SystemRoot: "C:\\Windows\\..\\evil" },
      execTool: (tool) => {
        fallbackTool = tool;
        return JSON.stringify(validInfo());
      },
    });
    expect(fallbackTool).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  });

  it("verifies Authenticode before atomic rename in installDesktopHelper on win32 when pin.signer is set", async () => {
    const home = makeTempDir();
    const payload = Buffer.from("signed-windows-helper-bytes");
    const pin = makePin(payload, { signer: DEFAULT_SIGNER });
    const ctx: HelperLayoutContext = {
      env: { BROWX_WORKSPACE: join(home, ".browxai") },
      home,
      platform: "win32",
      uid: undefined,
      windowsAcl: safeWindowsAcl,
    };

    // Refusal aborts install before atomic rename, leaving no binary in bin/.
    let verifiedPath = "";
    await expect(
      installDesktopHelper({
        ctx,
        arch: "x64",
        pins: pinTable(pin),
        fetcher: () => Promise.resolve(responseOf(payload)),
        windowsAuthenticode: {
          execTool: (_tool, _args, opts) => {
            verifiedPath = opts.input ?? "";
            return JSON.stringify(validInfo({ status: "NotSigned" }));
          },
        },
      }),
    ).rejects.toThrow(/^desktop-helper-signature-invalid: .*windows-authenticode-status/);
    expect(verifiedPath).toContain("helper.exe");
    expect(existsSync(helperPaths(join(home, ".browxai-helpers"), "win32").binary)).toBe(false);

    // Passing Authenticode completes atomic install.
    const installed = await installDesktopHelper({
      ctx,
      arch: "x64",
      pins: pinTable(pin),
      fetcher: () => Promise.resolve(responseOf(payload)),
      windowsAuthenticode: {
        execTool: () => JSON.stringify(validInfo()),
      },
    });
    expect(existsSync(installed.path)).toBe(true);
  });

  it("verifies staged binary Authenticode before spawn in connectWindowsHelper on win32 when pin.signer is set", async () => {
    const dir = makeTempDir();
    const helperDir = join(dir, ".browxai-helpers");
    const paths = helperPaths(helperDir, "win32");
    mkdirSync(paths.bin, { recursive: true });
    const payload = Buffer.from("signed-staged-windows-helper");
    writeFileSync(paths.binary, payload);
    const pin = makePin(payload, { signer: DEFAULT_SIGNER });
    const ctx: HelperLayoutContext = {
      env: { BROWX_DESKTOP_HELPER_DIR: helperDir, USERNAME: "Alice" },
      home: dir,
      platform: "win32",
      uid: undefined,
      windowsAcl: safeWindowsAcl,
    };

    // Failed Authenticode refuses before spawn and cleans up staged copy.
    let spawnCalled = false;
    let stagedChecked = "";
    await expect(
      connectWindowsHelper({
        ctx,
        arch: "x64",
        pins: pinTable(pin),
        nonce: "deadbeef1234",
        windowsAuthenticode: {
          execTool: (_tool, _args, opts) => {
            stagedChecked = opts.input ?? "";
            return JSON.stringify(validInfo({ thumbprintSha256: THUMB_OTHER }));
          },
        },
        spawn: () => {
          spawnCalled = true;
          throw new Error("spawn must not run after Authenticode failure");
        },
      }),
    ).rejects.toThrow(
      /^desktop-helper-signature-invalid: .*windows-authenticode-thumbprint-mismatch/,
    );
    expect(spawnCalled).toBe(false);
    expect(stagedChecked).not.toBe("");
    expect(stagedChecked).not.toBe(paths.binary);
    expect(existsSync(stagedChecked)).toBe(false);

    // Passing Authenticode spawns the exact verified staged copy.
    const desk = defaultDesktop();
    desk.hello.platform = "windows";
    const { transport } = fakeHelper(desk);
    let spawnedBinary = "";
    const fakeChild = Object.assign(new EventEmitter(), {
      killed: false,
      exitCode: null,
      kill: () => true,
    }) as unknown as ChildProcess;

    let verifiedStaged = "";
    const driver = await connectWindowsHelper({
      ctx,
      arch: "x64",
      pins: pinTable(pin),
      nonce: "deadbeef5678",
      windowsAuthenticode: {
        execTool: (_tool, _args, opts) => {
          verifiedStaged = opts.input ?? "";
          return JSON.stringify(validInfo());
        },
      },
      spawn: (binary) => {
        spawnedBinary = binary;
        return fakeChild;
      },
      connectPipe: async () => transport,
    });
    try {
      expect(verifiedStaged).toBe(spawnedBinary);
      expect(spawnedBinary).not.toBe(paths.binary);
    } finally {
      await driver.close();
    }
  });
});
