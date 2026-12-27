// Windows Authenticode signature verifier for desktop helper binaries
// (RFC 0027 Slice HS2).
//
// Runs System32 Windows PowerShell (`Get-AuthenticodeSignature -LiteralPath`)
// with no shell interpolation (target path passed via UTF-8 stdin, zero new
// env vars) and a bounded timeout. Validates Authenticode status (`Valid`),
// embedded signature type (`Authenticode`), exact normalized signer Subject DN
// (trimmed, ASCII case-folded), leaf certificate SHA-256 thumbprint
// (`SHA256.ComputeHash(cert.RawData)` against the pin's thumbprint list for
// cert renewal), required RFC 3161 timestamp, and SHA-256+ algorithms across
// the signer cert, PE PKCS#7 file digest, timestamp cert, and RFC 3161
// timestamp digest (rejecting SHA-1 and MD5). Fails closed on every error and
// never leaks raw host paths in refusal messages.

import { execFileSync } from "node:child_process";
import { timingSafeEqual } from "node:crypto";
import type { HelperPinSigner } from "../../../util/helper-pins-data.js";
import { foldAsciiCase } from "../../../util/win32-fs.js";
import {
  isValidWindowsAclPath,
  resolveWindowsPowerShellPath,
  type ExecWindowsToolFn,
} from "./helper-windows-acl.js";

const DEFAULT_AUTHENTICODE_TIMEOUT_MS = 10_000;
const MIN_AUTHENTICODE_TIMEOUT_MS = 500;
const MAX_AUTHENTICODE_TIMEOUT_MS = 15_000;
const SHA256_THUMBPRINT_RE = /^[0-9a-fA-F]{64}$/;
const SAFE_STATUS_TOKEN_RE = /^[A-Za-z0-9_]{1,40}$/;

/** Strong SHA-256/384/512 algorithm friendly names (after removing hyphens/spaces). */
const STRONG_HASH_NAME_RE =
  /^(?:sha(?:256|384|512)(?:rsa|ecdsa|dsa|withrsaencryption|withecdsa)?|(?:ecdsa|rsa)withsha(?:256|384|512))$/;

/** Canonical OIDs for SHA-256/384/512 digests and RSA/ECDSA signatures. */
const STRONG_HASH_OIDS: ReadonlySet<string> = new Set([
  "2.16.840.1.101.3.4.2.1",
  "2.16.840.1.101.3.4.2.2",
  "2.16.840.1.101.3.4.2.3",
  "1.2.840.113549.1.1.11",
  "1.2.840.113549.1.1.12",
  "1.2.840.113549.1.1.13",
  "1.2.840.10045.4.3.2",
  "1.2.840.10045.4.3.3",
  "1.2.840.10045.4.3.4",
]);

/** PowerShell script that reads the target file path from UTF-8 stdin, inspects
 *  `Get-AuthenticodeSignature` plus the PE PKCS#7 Security Directory digests,
 *  and emits a compact UTF-8 (no BOM) JSON object. */
export const AUTHENTICODE_VERIFY_PS_SCRIPT = [
  "[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false);",
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false);",
  "$p = [Console]::In.ReadToEnd().Trim();",
  "if (-not $p) { exit 2 };",
  "$sig = Get-AuthenticodeSignature -LiteralPath $p -ErrorAction Stop;",
  "$cert = $sig.SignerCertificate;",
  "$ts = $sig.TimeStamperCertificate;",
  "$status = ''; if ($null -ne $sig.Status) { $status = $sig.Status.ToString() };",
  "$sigType = ''; if ($null -ne $sig.SignatureType) { $sigType = $sig.SignatureType.ToString() };",
  "$subject = $null; $thumb = $null; $hashAlg = $null;",
  "if ($null -ne $cert) {",
  "  $subject = $cert.Subject;",
  "  $sha = [System.Security.Cryptography.SHA256]::Create();",
  "  try { $hashBytes = $sha.ComputeHash($cert.RawData) } finally { $sha.Dispose() };",
  "  $thumb = ([System.BitConverter]::ToString($hashBytes)).Replace('-', '').ToLowerInvariant();",
  "  $hashAlg = $cert.SignatureAlgorithm.Value;",
  "  if (-not $hashAlg) { $hashAlg = $cert.SignatureAlgorithm.FriendlyName }",
  "};",
  "$tsAlg = $null;",
  "if ($null -ne $ts) {",
  "  $tsAlg = $ts.SignatureAlgorithm.Value;",
  "  if (-not $tsAlg) { $tsAlg = $ts.SignatureAlgorithm.FriendlyName }",
  "};",
  "$fileDigestAlg = $null; $tsDigestAlg = $null;",
  "if ($sigType -eq 'Authenticode') {",
  "  try {",
  "    Add-Type -AssemblyName System.Security;",
  "    $fs = [System.IO.File]::OpenRead($p);",
  "    try {",
  "      $br = New-Object System.IO.BinaryReader($fs);",
  "      if ($fs.Length -ge 64 -and $br.ReadUInt16() -eq 0x5A4D) {",
  "        [void]$fs.Seek(60, [System.IO.SeekOrigin]::Begin);",
  "        $pe = [int64]$br.ReadUInt32();",
  "        if ($pe -ge 64 -and ($pe + 26) -le $fs.Length) {",
  "          [void]$fs.Seek($pe, [System.IO.SeekOrigin]::Begin);",
  "          if ($br.ReadUInt32() -eq 0x00004550) {",
  "            $opt = $pe + 24; [void]$fs.Seek($opt, [System.IO.SeekOrigin]::Begin);",
  "            $magic = $br.ReadUInt16();",
  "            $ddRel = -1; if ($magic -eq 0x010B) { $ddRel = 92 } elseif ($magic -eq 0x020B) { $ddRel = 108 };",
  "            if ($ddRel -gt 0 -and ($opt + $ddRel + 44) -le $fs.Length) {",
  "              [void]$fs.Seek($opt + $ddRel, [System.IO.SeekOrigin]::Begin);",
  "              if ($br.ReadUInt32() -ge 5) {",
  "                [void]$fs.Seek($opt + $ddRel + 36, [System.IO.SeekOrigin]::Begin);",
  "                $secOff = [int64]$br.ReadUInt32(); $secSize = [int64]$br.ReadUInt32();",
  "                if ($secOff -gt 0 -and $secSize -ge 8 -and ($secOff + $secSize) -le $fs.Length) {",
  "                  [void]$fs.Seek($secOff, [System.IO.SeekOrigin]::Begin);",
  "                  $dwLen = [int64]$br.ReadUInt32(); [void]$br.ReadUInt16(); $wType = $br.ReadUInt16();",
  "                  if ($wType -eq 2 -and $dwLen -ge 8 -and $dwLen -le $secSize -and $dwLen -le 10485760) {",
  "                    $pkcs7 = $br.ReadBytes([int]($dwLen - 8));",
  "                    $cms = New-Object System.Security.Cryptography.Pkcs.SignedCms;",
  "                    $cms.Decode($pkcs7);",
  "                    if ($cms.SignerInfos.Count -gt 0) {",
  "                      $si = $cms.SignerInfos[0];",
  "                      $fileDigestAlg = $si.DigestAlgorithm.Value;",
  "                      if (-not $fileDigestAlg) { $fileDigestAlg = $si.DigestAlgorithm.FriendlyName };",
  "                      foreach ($attr in $si.UnsignedAttributes) {",
  "                        if (($attr.Oid.Value -eq '1.3.6.1.4.1.311.3.3.1' -or $attr.Oid.Value -eq '1.2.840.113549.1.9.16.2.14') -and $attr.Values.Count -gt 0) {",
  "                          $tsCms = New-Object System.Security.Cryptography.Pkcs.SignedCms;",
  "                          $tsCms.Decode($attr.Values[0].RawData);",
  "                          if ($tsCms.SignerInfos.Count -gt 0) {",
  "                            $tsDigestAlg = $tsCms.SignerInfos[0].DigestAlgorithm.Value;",
  "                            if (-not $tsDigestAlg) { $tsDigestAlg = $tsCms.SignerInfos[0].DigestAlgorithm.FriendlyName };",
  "                            break",
  "                          }",
  "                        }",
  "                      };",
  "                      if (-not $tsDigestAlg -and $si.CounterSignerInfos.Count -gt 0) {",
  "                        $tsDigestAlg = $si.CounterSignerInfos[0].DigestAlgorithm.Value;",
  "                        if (-not $tsDigestAlg) { $tsDigestAlg = $si.CounterSignerInfos[0].DigestAlgorithm.FriendlyName }",
  "                      }",
  "                    }",
  "                  }",
  "                }",
  "              }",
  "            }",
  "          }",
  "        }",
  "      }",
  "    } finally { $fs.Dispose() }",
  "  } catch { }",
  "};",
  "[ordered]@{",
  "  status = $status;",
  "  signatureType = $sigType;",
  "  subject = $subject;",
  "  thumbprintSha256 = $thumb;",
  "  hashAlgorithm = $hashAlg;",
  "  fileDigestAlgorithm = $fileDigestAlg;",
  "  hasTimestamp = ($null -ne $ts);",
  "  timestampHashAlgorithm = $tsAlg;",
  "  timestampDigestAlgorithm = $tsDigestAlg",
  "} | ConvertTo-Json -Compress",
].join(" ");

export type WindowsAuthenticodeRefusalCode =
  | "windows-authenticode-invalid-path"
  | "windows-authenticode-failed"
  | "windows-authenticode-parse-failed"
  | "windows-authenticode-status"
  | "windows-authenticode-subject-mismatch"
  | "windows-authenticode-thumbprint-mismatch"
  | "windows-authenticode-missing-timestamp"
  | "windows-authenticode-weak-hash";

export interface AuthenticodeSignatureInfo {
  readonly status: string;
  readonly signatureType: string | null;
  readonly subject: string | null;
  readonly thumbprintSha256: string | null;
  readonly hashAlgorithm: string | null;
  readonly fileDigestAlgorithm: string | null;
  readonly hasTimestamp: boolean;
  readonly timestampHashAlgorithm: string | null;
  readonly timestampDigestAlgorithm: string | null;
}

export type WindowsAuthenticodeCheckResult =
  | { readonly ok: true; readonly info: AuthenticodeSignatureInfo }
  | {
      readonly ok: false;
      readonly code: WindowsAuthenticodeRefusalCode;
      readonly reason: string;
      readonly targetLabel: string;
    };

export interface WindowsAuthenticodeDeps {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly execTool?: ExecWindowsToolFn;
  readonly timeoutMs?: number;
}

const clampTimeout = (ms: number | undefined): number =>
  ms === undefined || !Number.isFinite(ms)
    ? DEFAULT_AUTHENTICODE_TIMEOUT_MS
    : Math.min(MAX_AUTHENTICODE_TIMEOUT_MS, Math.max(MIN_AUTHENTICODE_TIMEOUT_MS, Math.trunc(ms)));

const defaultExecWindowsTool: ExecWindowsToolFn = (file, args, opts) =>
  execFileSync(file, [...args], {
    encoding: "utf8",
    timeout: opts.timeout,
    windowsHide: true,
    stdio: [opts.input !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    ...(opts.input !== undefined ? { input: opts.input } : {}),
  });

const fail = (
  code: WindowsAuthenticodeRefusalCode,
  targetLabel: string,
  reason: string,
): WindowsAuthenticodeCheckResult => ({ ok: false, code, targetLabel, reason });

/** Normalize an X.509 Subject DN for exact comparison: trim outer whitespace
 *  and fold ASCII case while preserving exact RDN order and text. */
export const normalizeAuthenticodeSubject = (subject: string): string =>
  foldAsciiCase(subject.trim());

/** True when `algorithm` names an accepted SHA-256, SHA-384, or SHA-512 OID
 *  or algorithm name (rejecting SHA-1, MD5, empty, or unknown values). */
export function isStrongAuthenticodeHashAlgorithm(algorithm: string | null | undefined): boolean {
  const trimmed = algorithm?.trim();
  if (!trimmed) return false;
  if (STRONG_HASH_OIDS.has(trimmed)) return true;
  return STRONG_HASH_NAME_RE.test(foldAsciiCase(trimmed).replace(/[\s_-]+/g, ""));
}

function readOptionalNullableString(
  record: Record<string, unknown>,
  key: string,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  const val = record[key];
  if (val === undefined || val === null) return { ok: true, value: null };
  return typeof val === "string" ? { ok: true, value: val } : { ok: false };
}

/** Parse JSON emitted by `AUTHENTICODE_VERIFY_PS_SCRIPT`, failing closed on
 *  malformed JSON or unexpected field types. */
export function parseAuthenticodeJson(stdout: string): AuthenticodeSignatureInfo | undefined {
  const trimmed = stdout.trim();
  if (!trimmed) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  const rec = parsed as Record<string, unknown>;
  const status = rec.status;
  if (typeof status !== "string" || status.trim().length === 0) return undefined;
  const hasTimestamp = rec.hasTimestamp;
  if (typeof hasTimestamp !== "boolean") return undefined;

  const signatureType = readOptionalNullableString(rec, "signatureType");
  const subject = readOptionalNullableString(rec, "subject");
  const thumbprintSha256 = readOptionalNullableString(rec, "thumbprintSha256");
  const hashAlgorithm = readOptionalNullableString(rec, "hashAlgorithm");
  const fileDigestAlgorithm = readOptionalNullableString(rec, "fileDigestAlgorithm");
  const timestampHashAlgorithm = readOptionalNullableString(rec, "timestampHashAlgorithm");
  const timestampDigestAlgorithm = readOptionalNullableString(rec, "timestampDigestAlgorithm");
  if (
    !signatureType.ok ||
    !subject.ok ||
    !thumbprintSha256.ok ||
    !hashAlgorithm.ok ||
    !fileDigestAlgorithm.ok ||
    !timestampHashAlgorithm.ok ||
    !timestampDigestAlgorithm.ok
  ) {
    return undefined;
  }
  return {
    status: status.trim(),
    signatureType: signatureType.value,
    subject: subject.value,
    thumbprintSha256: thumbprintSha256.value,
    hashAlgorithm: hashAlgorithm.value,
    fileDigestAlgorithm: fileDigestAlgorithm.value,
    hasTimestamp,
    timestampHashAlgorithm: timestampHashAlgorithm.value,
    timestampDigestAlgorithm: timestampDigestAlgorithm.value,
  };
}

function thumbprintMatchesList(actualHex: string, allowed: readonly string[]): boolean {
  if (!SHA256_THUMBPRINT_RE.test(actualHex)) return false;
  const actualBuf = Buffer.from(actualHex.toLowerCase(), "utf8");
  for (const candidate of allowed) {
    if (typeof candidate !== "string" || !SHA256_THUMBPRINT_RE.test(candidate)) continue;
    const expectedBuf = Buffer.from(candidate.toLowerCase(), "utf8");
    if (actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf)) {
      return true;
    }
  }
  return false;
}

/** Pure policy evaluation of parsed Authenticode signature info against a pin's
 *  `signer` block. Fails closed on any mismatch, missing timestamp, or weak hash. */
export function evaluateAuthenticodeResult(
  info: AuthenticodeSignatureInfo,
  signer: HelperPinSigner,
  targetLabel = "helper binary",
): WindowsAuthenticodeCheckResult {
  if (info.status !== "Valid") {
    const safeStatus = SAFE_STATUS_TOKEN_RE.test(info.status) ? info.status : "Invalid";
    return fail(
      "windows-authenticode-status",
      targetLabel,
      `Authenticode signature on ${targetLabel} is not valid (status=${safeStatus}, windows-authenticode-status).`,
    );
  }
  if (info.signatureType !== "Authenticode") {
    const rawType = info.signatureType ?? "None";
    const safeType = SAFE_STATUS_TOKEN_RE.test(rawType) ? rawType : "Invalid";
    return fail(
      "windows-authenticode-status",
      targetLabel,
      `Authenticode signature on ${targetLabel} must be embedded Authenticode (signatureType=${safeType}, windows-authenticode-status).`,
    );
  }

  const expectedSubject = signer.subject.trim();
  if (
    !expectedSubject ||
    !info.subject ||
    normalizeAuthenticodeSubject(info.subject) !== normalizeAuthenticodeSubject(expectedSubject)
  ) {
    return fail(
      "windows-authenticode-subject-mismatch",
      targetLabel,
      `Authenticode signer subject on ${targetLabel} does not match the pinned signer (windows-authenticode-subject-mismatch).`,
    );
  }

  if (
    signer.thumbprints.length === 0 ||
    !info.thumbprintSha256 ||
    !thumbprintMatchesList(info.thumbprintSha256, signer.thumbprints)
  ) {
    return fail(
      "windows-authenticode-thumbprint-mismatch",
      targetLabel,
      `Authenticode signer SHA-256 thumbprint on ${targetLabel} does not match any pinned thumbprint (windows-authenticode-thumbprint-mismatch).`,
    );
  }

  const requireTimestamp = signer.requireTimestamp !== false;
  if (requireTimestamp && !info.hasTimestamp) {
    return fail(
      "windows-authenticode-missing-timestamp",
      targetLabel,
      `Authenticode signature on ${targetLabel} is missing a required timestamp (windows-authenticode-missing-timestamp).`,
    );
  }

  if (
    !isStrongAuthenticodeHashAlgorithm(info.hashAlgorithm) ||
    !isStrongAuthenticodeHashAlgorithm(info.fileDigestAlgorithm)
  ) {
    return fail(
      "windows-authenticode-weak-hash",
      targetLabel,
      `Authenticode signature on ${targetLabel} uses a weak or unsupported digest algorithm (windows-authenticode-weak-hash).`,
    );
  }

  const weakTs =
    (info.hasTimestamp &&
      (!isStrongAuthenticodeHashAlgorithm(info.timestampHashAlgorithm) ||
        !isStrongAuthenticodeHashAlgorithm(info.timestampDigestAlgorithm))) ||
    (!info.hasTimestamp &&
      ((info.timestampHashAlgorithm !== null &&
        !isStrongAuthenticodeHashAlgorithm(info.timestampHashAlgorithm)) ||
        (info.timestampDigestAlgorithm !== null &&
          !isStrongAuthenticodeHashAlgorithm(info.timestampDigestAlgorithm))));
  if (weakTs) {
    return fail(
      "windows-authenticode-weak-hash",
      targetLabel,
      `Authenticode timestamp on ${targetLabel} uses a weak or unsupported digest algorithm (windows-authenticode-weak-hash).`,
    );
  }

  return { ok: true, info };
}

/** Verify a Windows helper binary's Authenticode signature via System32
 *  PowerShell `Get-AuthenticodeSignature` against `signer`. Fails fast on
 *  invalid paths before spawning PowerShell and never leaks raw host paths. */
export function verifyWindowsHelperAuthenticode(
  targetPath: string,
  signer: HelperPinSigner,
  deps: WindowsAuthenticodeDeps = {},
  targetLabel = "helper binary",
): WindowsAuthenticodeCheckResult {
  if (!isValidWindowsAclPath(targetPath)) {
    return fail(
      "windows-authenticode-invalid-path",
      targetLabel,
      `${targetLabel} path is invalid for Authenticode inspection (windows-authenticode-invalid-path).`,
    );
  }

  const execTool = deps.execTool ?? defaultExecWindowsTool;
  let stdout: string;
  try {
    stdout = execTool(
      resolveWindowsPowerShellPath(deps.env ?? process.env),
      [
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        AUTHENTICODE_VERIFY_PS_SCRIPT,
      ],
      {
        encoding: "utf8",
        timeout: clampTimeout(deps.timeoutMs),
        windowsHide: true,
        input: targetPath,
      },
    );
  } catch {
    return fail(
      "windows-authenticode-failed",
      targetLabel,
      `could not verify Authenticode signature on ${targetLabel} (windows-authenticode-failed): PowerShell failed or timed out.`,
    );
  }

  const parsed = parseAuthenticodeJson(stdout);
  if (!parsed) {
    return fail(
      "windows-authenticode-parse-failed",
      targetLabel,
      `could not parse Authenticode signature output for ${targetLabel} (windows-authenticode-parse-failed).`,
    );
  }
  return evaluateAuthenticodeResult(parsed, signer, targetLabel);
}
