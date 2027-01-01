// Attestation documents for the provenance tests, built in the shape the npm
// registry serves (an `attestations` array of Sigstore bundles whose DSSE
// payload is an in-toto statement). Digests are fake and signed with an
// ephemeral fixture key pair (P-256 by default, P-384 optional) so tests can
// exercise both the identity pin and cryptographic DSSE signature verification.
// Test code only.

import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { VersionInfo } from "../runtime-npm.js";
import { dssePae, SLSA_PROVENANCE_V1, TRUSTED_PUBLISHER } from "../runtime-provenance.js";

/** The registry these fixtures stand in for. */
export const FAKE_REGISTRY = "https://registry.example.test";

/** A stable, fake `dist.integrity` for a version. */
export function fakeIntegrity(version: string): string {
  return `sha512-${createHash("sha512").update(`browxai@${version}`).digest("base64")}`;
}

export function attestationsUrl(version: string): string {
  return `${FAKE_REGISTRY}/-/npm/v1/attestations/browxai@${version}`;
}

export function tarballUrl(version: string): string {
  return `${FAKE_REGISTRY}/browxai/-/browxai-${version}.tgz`;
}

// A minimal DER writer: enough for a certificate whose only extension is a
// subject alternative name, which is what the pin reads.
function derLength(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}
function oid(dotted: string): Buffer {
  const [a, b, ...rest] = dotted.split(".").map(Number);
  const out = [40 * a! + b!];
  for (const n of rest) {
    const part = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) part.unshift((v & 0x7f) | 0x80);
    out.push(...part);
  }
  return tlv(0x06, Buffer.from(out));
}
const seq = (...parts: Buffer[]): Buffer => tlv(0x30, ...parts);

export type FixtureCurve = "P-256" | "P-384";

const fixtureKeys: Partial<Record<FixtureCurve, ReturnType<typeof generateKeyPairSync>>> = {};

function keyForCurve(curve: FixtureCurve): ReturnType<typeof generateKeyPairSync> {
  let kp = fixtureKeys[curve];
  if (!kp) {
    kp = generateKeyPairSync("ec", { namedCurve: curve });
    fixtureKeys[curve] = kp;
  }
  return kp;
}

export interface FakeCertificateOptions {
  readonly curve?: FixtureCurve;
  /** UTCTime string (`YYMMDDHHMMSSZ`), default `260101000000Z`. */
  readonly notBefore?: string;
  /** UTCTime string (`YYMMDDHHMMSSZ`), default `360101000000Z`. */
  readonly notAfter?: string;
}

/** A DER certificate whose subject alternative name is the URI `uri`. */
export function fakeCertificate(uri: string, opts: FakeCertificateOptions = {}): Buffer {
  return certificateFor(tlv(0x86, Buffer.from(uri)), seq(), opts);
}

const FIXTURE_NAME = seq(tlv(0x31, seq(oid("2.5.4.3"), tlv(0x0c, Buffer.from("fixture")))));

/** A self-signed TLS certificate for 127.0.0.1 and its key, both PEM, made in
 *  memory for a loopback HTTPS server. */
export function loopbackTls(): { cert: string; key: string } {
  const der = certificateFor(tlv(0x87, Buffer.from([127, 0, 0, 1])), FIXTURE_NAME);
  const body = der.toString("base64").match(/.{1,64}/g)!;
  return {
    cert: ["-----BEGIN CERTIFICATE-----", ...body, "-----END CERTIFICATE-----", ""].join("\n"),
    key: keyForCurve("P-256").privateKey.export({ type: "pkcs8", format: "pem" }) as string,
  };
}

/** A certificate signed by the fixture key, with one subject alternative name. */
function certificateFor(
  altName: Buffer,
  subject: Buffer,
  opts: FakeCertificateOptions = {},
): Buffer {
  const curve = opts.curve ?? "P-256";
  const key = keyForCurve(curve);
  const sigAlg =
    curve === "P-384" ? seq(oid("1.2.840.10045.4.3.3")) : seq(oid("1.2.840.10045.4.3.2"));
  const hashAlg = curve === "P-384" ? "sha384" : "sha256";
  const san = seq(oid("2.5.29.17"), tlv(0x01, Buffer.from([0xff])), tlv(0x04, seq(altName)));
  const tbs = seq(
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, Buffer.from([1])),
    sigAlg,
    FIXTURE_NAME,
    seq(
      tlv(0x17, Buffer.from(opts.notBefore ?? "260101000000Z")),
      tlv(0x17, Buffer.from(opts.notAfter ?? "360101000000Z")),
    ),
    subject,
    key.publicKey.export({ type: "spki", format: "der" }),
    tlv(0xa3, seq(san)),
  );
  const signature = sign(hashAlg, tbs, key.privateKey);
  return seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
}

/** What a fixture attestation says. Every field defaults to a genuine release of
 *  `version`; override one to build a mismatch. */
export interface ProvenanceShape {
  version: string;
  integrity?: string;
  statementType?: string;
  predicateType?: string;
  subjectName?: string;
  buildType?: string;
  repository?: string;
  path?: string;
  ref?: string;
  /** The certificate's SAN URI. `null` leaves the certificate out. */
  identity?: string | null;
  /** Put the certificate in `x509CertificateChain`, as bundle v0.2 does. */
  chain?: boolean;
  payloadType?: string;
  /** Signing key curve for the fixture cert and DSSE signature (`P-256` or `P-384`). */
  curve?: FixtureCurve;
  /** Override certificate validity window (`YYMMDDHHMMSSZ`). */
  notBefore?: string;
  notAfter?: string;
  /** Override DSSE `signatures` entries (e.g. `[]` or tampered `[{ sig: "ZmFrZQ==", keyid: "" }]`). */
  signatures?: unknown[];
  /** Optional Rekor transparency log entries (`verificationMaterial.tlogEntries`). */
  tlogEntries?: unknown[];
}

/** One SLSA provenance attestation entry, as the registry lists it. */
export function slsaAttestation(shape: ProvenanceShape): Record<string, unknown> {
  const v = shape.version;
  const ref = shape.ref ?? `refs/tags/v${v}`;
  const repository = shape.repository ?? TRUSTED_PUBLISHER.repository;
  const path = shape.path ?? TRUSTED_PUBLISHER.workflow;
  const integrity = shape.integrity ?? fakeIntegrity(v);
  const curve = shape.curve ?? "P-256";
  const statement = {
    _type: shape.statementType ?? "https://in-toto.io/Statement/v1",
    subject: [
      {
        name: shape.subjectName ?? `pkg:npm/browxai@${v}`,
        digest: {
          sha512: Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex"),
        },
      },
    ],
    predicateType: shape.predicateType ?? SLSA_PROVENANCE_V1,
    predicate: {
      buildDefinition: {
        buildType:
          shape.buildType ??
          "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1",
        externalParameters: { workflow: { ref, repository, path } },
        internalParameters: { github: { event_name: "push" } },
        resolvedDependencies: [
          { uri: `git+${repository}@${ref}`, digest: { gitCommit: "0".repeat(40) } },
        ],
      },
      runDetails: { builder: { id: "https://github.com/actions/runner/github-hosted" } },
    },
  };
  const identity = shape.identity === undefined ? `${repository}/${path}@${ref}` : shape.identity;
  const rawBytes =
    identity === null
      ? undefined
      : fakeCertificate(identity, {
          curve,
          ...(shape.notBefore ? { notBefore: shape.notBefore } : {}),
          ...(shape.notAfter ? { notAfter: shape.notAfter } : {}),
        }).toString("base64");
  const verificationMaterial: Record<string, unknown> = {
    tlogEntries: shape.tlogEntries ?? [],
  };
  if (rawBytes && shape.chain)
    verificationMaterial.x509CertificateChain = { certificates: [{ rawBytes }] };
  else if (rawBytes) verificationMaterial.certificate = { rawBytes };
  const payloadType = shape.payloadType ?? "application/vnd.in-toto+json";
  const payloadBytes = Buffer.from(JSON.stringify(statement));
  const hashAlg = curve === "P-384" ? "sha384" : "sha256";
  const signatures = shape.signatures ?? [
    {
      sig: sign(
        hashAlg,
        dssePae(payloadType, payloadBytes),
        keyForCurve(curve).privateKey,
      ).toString("base64"),
      keyid: "",
    },
  ];
  return {
    predicateType: statement.predicateType,
    bundle: {
      mediaType: "application/vnd.dev.sigstore.bundle.v0.3+json",
      verificationMaterial,
      dsseEnvelope: {
        payload: payloadBytes.toString("base64"),
        payloadType,
        signatures,
      },
    },
  };
}

/** The npm publish attestation that sits beside the provenance one. */
function publishAttestation(version: string): Record<string, unknown> {
  return {
    predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
    bundle: {
      mediaType: "application/vnd.dev.sigstore.bundle+json;version=0.2",
      verificationMaterial: { publicKey: { hint: "fake" }, tlogEntries: [] },
      dsseEnvelope: {
        payload: Buffer.from(
          JSON.stringify({
            _type: "https://in-toto.io/Statement/v0.1",
            predicateType: "https://github.com/npm/attestation/tree/main/specs/publish/v0.1",
            predicate: { name: "browxai", version, registry: FAKE_REGISTRY },
          }),
        ).toString("base64"),
        payloadType: "application/vnd.in-toto+json",
        signatures: [{ sig: "ZmFrZQ==", keyid: "fake" }],
      },
    },
  };
}

/** The attestations document for a version: the publish attestation and the
 *  provenance attestation `shape` describes. */
export function attestationsDoc(shape: ProvenanceShape): { attestations: unknown[] } {
  return { attestations: [publishAttestation(shape.version), slsaAttestation(shape)] };
}

/** What the registry says about a genuine release of `version`, attestation included. */
export function releasedInfo(version: string, publishedAt?: string): VersionInfo {
  return {
    version,
    ...(publishedAt ? { publishedAt } : {}),
    integrity: fakeIntegrity(version),
    tarball: tarballUrl(version),
    attestationsUrl: attestationsUrl(version),
    provenanceType: SLSA_PROVENANCE_V1,
  };
}
