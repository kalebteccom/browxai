// `browxai runtime`: the provenance pin (RFC 0015, section 4). `npm audit
// signatures` checks the Sigstore signature on a version's attestations, but it
// compares the build's source to nothing: a version built in another
// repository, with valid provenance of its own, passes it. This pin reads the
// version's SLSA provenance from the same HTTPS registry and requires that it
// names this project's release workflow at the version's own tag:
//   - one SLSA provenance v1 attestation, an in-toto v1 statement;
//   - a subject `pkg:npm/browxai@V` whose sha512 is the tarball's `dist.integrity`;
//   - `buildDefinition.externalParameters.workflow` naming the repository, the
//     release workflow and `refs/tags/vV`;
//   - a signing certificate whose identity (its SAN URI) names the same
//     repository, workflow and tag, within its validity window, and whose public
//     key cryptographically verifies a DSSE signature over the PAE payload.
// Trust boundary: Fulcio CA chain verification and Rekor SET/inclusion proof
// verification remain `npm audit signatures`'s responsibility. This module
// verifies HTTPS origin match, DSSE signature over PAE against the leaf
// certificate, certificate validity window (rejecting future Rekor
// `integratedTime` beyond clock skew), and repo/workflow/tag identity claims.
// A version with no attestation, an invalid signature, or a predicate this code
// doesn't know, fails.

import { constants, verify, X509Certificate, type KeyObject } from "node:crypto";
import type { Registry, VersionInfo } from "./runtime-npm.js";

/** The trusted publisher: the one repository and workflow a release comes from. */
export const TRUSTED_PUBLISHER = {
  repository: "https://github.com/kalebteccom/browxai",
  workflow: ".github/workflows/release.yml",
} as const;

export const SLSA_PROVENANCE_V1 = "https://slsa.dev/provenance/v1";
const IN_TOTO_STATEMENT_V1 = "https://in-toto.io/Statement/v1";
const IN_TOTO_PAYLOAD = "application/vnd.in-toto+json";
const GITHUB_WORKFLOW_BUILD =
  "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1";
const MAX_DSSE_SIGNATURES = 16;
const MAX_FUTURE_TLOG_SKEW_MS = 5 * 60_000;

export interface ProvenanceResult {
  ok: boolean;
  detail: string;
  /** The attestation couldn't be read, so a later run may pass. Never set on a
   *  mismatch: a mismatch holds the version for good. */
  transient?: boolean;
}

export interface CheckProvenanceOptions {
  /** Explicit reference time for certificate validity checks. When omitted,
   *  uses the bundle's Rekor `integratedTime` when present, else `new Date()`. */
  readonly now?: Date;
}

/** The workflow fields and certificate identity a release of `version` carries. */
export function expectedPublisher(version: string): {
  repository: string;
  path: string;
  ref: string;
  identity: string;
} {
  const ref = `refs/tags/v${version}`;
  const { repository, workflow } = TRUSTED_PUBLISHER;
  return { repository, path: workflow, ref, identity: `${repository}/${workflow}@${ref}` };
}

/** The URIs in a DER certificate's subject alternative name. */
export function certificateUris(der: Buffer): string[] {
  const san = new X509Certificate(der).subjectAltName ?? "";
  return san
    .split(/,\s*/)
    .filter((entry) => entry.startsWith("URI:"))
    .map((entry) => entry.slice("URI:".length));
}

/** DSSE v1 Pre-Authentication Encoding over raw decoded payload bytes. */
export function dssePae(payloadType: string, payloadBytes: Buffer): Buffer {
  const typeBytes = Buffer.from(payloadType, "utf8");
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${typeBytes.length} `, "ascii"),
    typeBytes,
    Buffer.from(` ${payloadBytes.length} `, "ascii"),
    payloadBytes,
  ]);
}

type Doc = Record<string, unknown>;

const isDoc = (v: unknown): v is Doc => !!v && typeof v === "object" && !Array.isArray(v);
const field = (v: unknown, ...keys: string[]): unknown =>
  keys.reduce<unknown>((at, k) => (isDoc(at) ? at[k] : undefined), v);

/** The sha512 of `dist.integrity` in hex, the form the statement's subject uses. */
function sha512Hex(integrity: string | undefined): string | undefined {
  const m = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(integrity?.trim() ?? "");
  return m ? Buffer.from(m[1]!, "base64").toString("hex") : undefined;
}

/** The signing certificate of a Sigstore bundle: `certificate` in bundle v0.3,
 *  the first of `x509CertificateChain` before it. */
function bundleCertificate(bundle: unknown): Buffer | undefined {
  const material = field(bundle, "verificationMaterial");
  const raw =
    field(material, "certificate", "rawBytes") ??
    (field(material, "x509CertificateChain", "certificates") as unknown[] | undefined)?.[0];
  const bytes = typeof raw === "string" ? raw : field(raw, "rawBytes");
  return typeof bytes === "string" && bytes ? Buffer.from(bytes, "base64") : undefined;
}

function bundleTlogTimeMs(bundle: unknown): number | undefined {
  const entries = field(bundle, "verificationMaterial", "tlogEntries");
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const raw = field(entries[0], "integratedTime");
  const sec =
    typeof raw === "number"
      ? raw
      : typeof raw === "string" && /^\d+$/.test(raw)
        ? Number(raw)
        : Number.NaN;
  return Number.isFinite(sec) && sec > 0 ? sec * 1000 : undefined;
}

interface DecodedEnvelope {
  readonly statement: Doc;
  readonly payloadType: string;
  readonly payloadBytes: Buffer;
}

function decodeEnvelope(bundle: unknown): DecodedEnvelope | string {
  const envelope = field(bundle, "dsseEnvelope");
  const payloadType = field(envelope, "payloadType");
  if (payloadType !== IN_TOTO_PAYLOAD) return "its provenance bundle has no in-toto payload";
  const payload = field(envelope, "payload");
  if (typeof payload !== "string") return "its provenance bundle has no payload";
  const payloadBytes = Buffer.from(payload, "base64");
  try {
    const statement: unknown = JSON.parse(payloadBytes.toString("utf8"));
    return isDoc(statement)
      ? { statement, payloadType, payloadBytes }
      : "its provenance payload isn't a JSON object";
  } catch {
    return "its provenance payload isn't JSON";
  }
}

/** Why the statement doesn't name `version`'s release, or undefined when it does. */
function statementMismatch(statement: Doc, version: string, digest: string): string | undefined {
  if (statement._type !== IN_TOTO_STATEMENT_V1)
    return `its provenance statement is ${JSON.stringify(statement._type)}, expected ${IN_TOTO_STATEMENT_V1}`;
  if (statement.predicateType !== SLSA_PROVENANCE_V1)
    return `its provenance predicate is ${JSON.stringify(statement.predicateType)}, expected ${SLSA_PROVENANCE_V1}`;
  const name = `pkg:npm/browxai@${version}`;
  const subjects: unknown[] = Array.isArray(statement.subject) ? statement.subject : [];
  const subject = subjects.find((s) => field(s, "name") === name);
  if (!subject) return `its provenance has no subject ${name}`;
  if (field(subject, "digest", "sha512") !== digest)
    return "its provenance subject digest doesn't match the tarball's integrity";
  const build = field(statement, "predicate", "buildDefinition");
  if (field(build, "buildType") !== GITHUB_WORKFLOW_BUILD)
    return `its provenance build type is ${JSON.stringify(field(build, "buildType"))}, expected ${GITHUB_WORKFLOW_BUILD}`;
  const workflow = field(build, "externalParameters", "workflow");
  const want = expectedPublisher(version);
  for (const key of ["repository", "path", "ref"] as const) {
    const got = field(workflow, key);
    if (got !== want[key])
      return `its provenance names workflow.${key} ${JSON.stringify(got)}, expected ${want[key]}`;
  }
  return undefined;
}

function ecAlgorithmsFor(publicKey: KeyObject): readonly string[] {
  const curve = publicKey.asymmetricKeyDetails?.namedCurve;
  if (curve === "secp384r1") return ["sha384", "sha512", "sha256"];
  if (curve === "secp521r1") return ["sha512", "sha384", "sha256"];
  return ["sha256", "sha384", "sha512"];
}

function verifyDsseSignature(publicKey: KeyObject, pae: Buffer, sigBytes: Buffer): boolean {
  const keyType = publicKey.asymmetricKeyType;
  if (keyType === "ed25519" || keyType === "ed448") {
    try {
      return verify(null, pae, publicKey, sigBytes);
    } catch {
      return false;
    }
  }
  if (keyType === "ec") {
    for (const alg of ecAlgorithmsFor(publicKey)) {
      try {
        if (verify(alg, pae, publicKey, sigBytes)) return true;
      } catch {
        /* try next digest */
      }
    }
    return false;
  }
  if (keyType === "rsa" || keyType === "rsa-pss") {
    for (const alg of ["sha256", "sha384", "sha512"] as const) {
      try {
        if (verify(alg, pae, publicKey, sigBytes)) return true;
      } catch {
        /* try next padding/digest */
      }
      if (keyType === "rsa") {
        try {
          if (
            verify(alg, pae, { key: publicKey, padding: constants.RSA_PKCS1_PSS_PADDING }, sigBytes)
          ) {
            return true;
          }
        } catch {
          /* try next digest */
        }
      }
    }
    return false;
  }
  return false;
}

function signatureMismatch(
  bundle: unknown,
  cert: X509Certificate,
  payloadType: string,
  payloadBytes: Buffer,
): string | undefined {
  const signatures = field(bundle, "dsseEnvelope", "signatures");
  if (!Array.isArray(signatures) || signatures.length === 0) {
    return "its provenance bundle has no DSSE signature";
  }
  if (signatures.length > MAX_DSSE_SIGNATURES) {
    return `its provenance bundle has too many DSSE signatures (${signatures.length})`;
  }
  const pae = dssePae(payloadType, payloadBytes);
  for (const entry of signatures) {
    const rawSig = field(entry, "sig");
    if (typeof rawSig !== "string" || !rawSig.trim()) continue;
    const sigBytes = Buffer.from(rawSig.trim(), "base64");
    if (sigBytes.length === 0) continue;
    if (verifyDsseSignature(cert.publicKey, pae, sigBytes)) return undefined;
  }
  return "its provenance DSSE signature failed verification";
}

/** Why the signing certificate or DSSE signature doesn't verify `version`'s
 *  release, or undefined when both pass. */
function certificateAndSignatureMismatch(
  bundle: unknown,
  version: string,
  payloadType: string,
  payloadBytes: Buffer,
  urisOf: (der: Buffer) => string[],
  now?: Date,
): string | undefined {
  const der = bundleCertificate(bundle);
  if (!der) return "its provenance bundle has no signing certificate";
  let cert: X509Certificate;
  let uris: string[];
  try {
    cert = new X509Certificate(der);
    uris = urisOf(der);
  } catch {
    return "its provenance signing certificate can't be read";
  }
  const { identity } = expectedPublisher(version);
  if (!uris.includes(identity)) {
    return `its provenance was signed for ${uris[0] ?? "no workflow"}, expected ${identity}`;
  }
  const validFromMs = Date.parse(cert.validFrom);
  const validToMs = Date.parse(cert.validTo);
  if (!Number.isFinite(validFromMs) || !Number.isFinite(validToMs) || validFromMs > validToMs) {
    return "its provenance signing certificate has an invalid validity window";
  }
  const nowMs = now ? now.getTime() : Date.now();
  const tlogMs = bundleTlogTimeMs(bundle);
  if (tlogMs !== undefined && Number.isFinite(nowMs) && tlogMs > nowMs + MAX_FUTURE_TLOG_SKEW_MS) {
    return "its provenance transparency log timestamp is in the future";
  }
  const checkMs = now ? nowMs : (tlogMs ?? nowMs);
  if (!Number.isFinite(checkMs) || checkMs < validFromMs || checkMs > validToMs) {
    return "its provenance signing certificate is outside its validity window";
  }
  return signatureMismatch(bundle, cert, payloadType, payloadBytes);
}

/**
 * Check the attestations document the registry serves for `info.version`
 * against the trusted publisher. Pure: `urisOf` reads a certificate's SAN URIs.
 */
export function checkProvenance(
  doc: unknown,
  info: Pick<VersionInfo, "version" | "integrity">,
  urisOf: (der: Buffer) => string[] = certificateUris,
  opts?: CheckProvenanceOptions,
): ProvenanceResult {
  const v = info.version;
  const fail = (why: string): ProvenanceResult => ({ ok: false, detail: `${v}: ${why}` });
  const digest = sha512Hex(info.integrity);
  if (!digest)
    return fail("the registry gives no sha512 integrity to check its provenance against");
  const attestations = field(doc, "attestations");
  const slsa = Array.isArray(attestations)
    ? attestations.filter((a) => field(a, "predicateType") === SLSA_PROVENANCE_V1)
    : [];
  if (slsa.length === 0) return fail(`it has no ${SLSA_PROVENANCE_V1} attestation`);
  if (slsa.length > 1) return fail(`it has ${slsa.length} provenance attestations, expected one`);
  const bundle = field(slsa[0], "bundle");
  const decoded = decodeEnvelope(bundle);
  if (typeof decoded === "string") return fail(decoded);
  const why =
    statementMismatch(decoded.statement, v, digest) ??
    certificateAndSignatureMismatch(
      bundle,
      v,
      decoded.payloadType,
      decoded.payloadBytes,
      urisOf,
      opts?.now,
    );
  if (why) return fail(why);
  return {
    ok: true,
    detail: `provenance names ${expectedPublisher(v).identity}`,
  };
}

/** Read `info`'s attestations from the registry and check them. */
export async function pinProvenance(
  info: VersionInfo,
  registry: Pick<Registry, "attestations">,
  opts?: CheckProvenanceOptions,
): Promise<ProvenanceResult> {
  const v = info.version;
  if (!info.attestationsUrl)
    return { ok: false, detail: `${v}: the registry lists no provenance attestation for it` };
  if (info.provenanceType !== undefined && info.provenanceType !== SLSA_PROVENANCE_V1) {
    return {
      ok: false,
      detail: `${v}: the registry lists provenance of type ${JSON.stringify(info.provenanceType)}, expected ${SLSA_PROVENANCE_V1}`,
    };
  }
  const attOrigin = httpsOrigin(info.attestationsUrl);
  if (!attOrigin) {
    return {
      ok: false,
      detail: `${v}: its attestations URL must use https:`,
    };
  }
  if (info.tarball !== undefined) {
    const tarOrigin = httpsOrigin(info.tarball);
    if (!tarOrigin) {
      return {
        ok: false,
        detail: `${v}: its tarball URL must use https:`,
      };
    }
    if (tarOrigin !== attOrigin) {
      return {
        ok: false,
        detail: `${v}: its attestations are on ${attOrigin}, not on the registry that serves its tarball`,
      };
    }
  }
  const read = await registry.attestations(info.attestationsUrl);
  if (!read.ok) return { ok: false, transient: true, detail: `${v}: ${read.message}` };
  return checkProvenance(read.doc, info, certificateUris, opts);
}

function httpsOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}
