// Encryption at rest for saved logins: `auth_save` slots, `dump_storage_state`
// files and profile snapshots.
//
// It applies when the operator names a key file in BROWX_AT_REST_KEY_FILE.
// With no key file named, these files are written and read exactly as before.
// This is not a feature flag: the operator supplying a key is the whole switch.
//
// Format (version 1), one envelope per file:
//
//   "BROWXENC" | version (1 byte) | key id (8 bytes) | nonce (12 bytes) | ciphertext | tag (16 bytes)
//
// AES-256-GCM with a random nonce per file. The header and a purpose string
// are the additional authenticated data, so a changed header, a truncated
// file, or a file moved to another purpose fails the tag check. The key id is
// a SHA-256 prefix of the key, never the key. A file without the magic prefix
// is an older plaintext file. It stays readable while no current key is
// configured; with one, it is refused, because anyone who can write the
// workspace could plant one. `browxai at-rest seal` encrypts existing ones.
//
// Rotation: point BROWX_AT_REST_KEY_FILE at the new key and list the old key
// files in BROWX_AT_REST_OLD_KEY_FILES. Writes use the current key; reads pick
// the key by the id in the header. Old keys alone (no current key) decrypt
// existing files and write new ones in plaintext.
//
// Nothing here prints key bytes or file contents. Errors name the file path,
// the key file path, and the key id.

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  type CipherGCM,
  type DecipherGCM,
} from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  linkSync,
  openSync,
  readSync,
  rmSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  AT_REST_KEY_FILE_ENV,
  AT_REST_OLD_KEY_FILES_ENV,
  AtRestError,
  KEY_ID_BYTES,
  loadAtRestKeyring,
  type AtRestKey,
  type AtRestKeyring,
} from "./at-rest-keys.js";

export {
  AT_REST_KEY_FILE_ENV,
  AT_REST_OLD_KEY_FILES_ENV,
  AtRestError,
  atRestKeyFileList,
  atRestKeyFilePaths,
  loadAtRestKeyring,
  readAtRestKeyFile,
  type AtRestErrorCode,
  type AtRestKey,
  type AtRestKeyring,
  type KeyFileDeps,
} from "./at-rest-keys.js";

const MAGIC = Buffer.from("BROWXENC", "latin1");
const FORMAT_VERSION = 1;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const ID_AT = MAGIC.length + 1;
const NONCE_AT = ID_AT + KEY_ID_BYTES;
/** Bytes before the ciphertext. */
export const AT_REST_HEADER_BYTES = NONCE_AT + NONCE_BYTES;
/** Bytes an envelope adds to its plaintext. */
export const AT_REST_OVERHEAD_BYTES = AT_REST_HEADER_BYTES + TAG_BYTES;
const CHUNK = 1 << 20;
const NONBLOCK = typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
const NOFOLLOW = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    /* preserve original error */
  }
}

function removeQuietly(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    /* best-effort cleanup */
  }
}

function headerFor(keyId: string, nonce: Buffer): Buffer {
  return Buffer.concat([MAGIC, Buffer.from([FORMAT_VERSION]), Buffer.from(keyId, "hex"), nonce]);
}

function aadFor(head: Buffer, purpose: string): Buffer {
  return Buffer.concat([head, Buffer.from(`\0browx-at-rest\0${purpose}`, "utf8")]);
}

/** True when `data` starts with the envelope's magic prefix. */
export function isAtRestEncrypted(data: Uint8Array): boolean {
  return data.length >= MAGIC.length && MAGIC.equals(data.subarray(0, MAGIC.length));
}

/** The key id in an envelope's header, or null when `data` is not one. */
export function envelopeKeyId(data: Uint8Array): string | null {
  if (!isAtRestEncrypted(data) || data.length < AT_REST_HEADER_BYTES) return null;
  return Buffer.from(data.subarray(ID_AT, NONCE_AT)).toString("hex");
}

const truncated = (label: string): AtRestError =>
  new AtRestError("truncated", `${label} is encrypted but truncated, so it was not read`);

const tampered = (label: string): AtRestError =>
  new AtRestError(
    "auth-failed",
    `${label} failed its integrity check: it changed after it was written, or it was written for another purpose. It was not read`,
  );

interface Header {
  readonly head: Buffer;
  readonly key: AtRestKey;
  readonly nonce: Buffer;
}

function parseHeader(head: Buffer, keyring: AtRestKeyring | null, label: string): Header {
  if (head.length < AT_REST_HEADER_BYTES) throw truncated(label);
  const version = head[MAGIC.length];
  if (version !== FORMAT_VERSION)
    throw new AtRestError(
      "unsupported-version",
      `${label} uses at-rest format version ${version}, which this browxai cannot read. Upgrade browxai`,
    );
  if (!keyring)
    throw new AtRestError(
      "key-missing",
      `${label} is encrypted at rest and no key is configured. Set ${AT_REST_KEY_FILE_ENV} to the key file it was written with`,
    );
  const id = head.subarray(ID_AT, NONCE_AT).toString("hex");
  const key = keyring.byId.get(id);
  if (!key)
    throw new AtRestError(
      "unknown-key",
      `${label} was encrypted with key ${id}, which is not configured. Name its key file in ${AT_REST_KEY_FILE_ENV} or ${AT_REST_OLD_KEY_FILES_ENV}`,
    );
  return {
    head: head.subarray(0, AT_REST_HEADER_BYTES),
    key,
    nonce: head.subarray(NONCE_AT, AT_REST_HEADER_BYTES),
  };
}

function decipherFor(h: Header, purpose: string, tag: Buffer): DecipherGCM {
  const d = createDecipheriv("aes-256-gcm", h.key.key, h.nonce, { authTagLength: TAG_BYTES });
  d.setAAD(aadFor(h.head, purpose));
  d.setAuthTag(tag);
  return d;
}

function cipherFor(key: AtRestKey, purpose: string): { head: Buffer; c: CipherGCM } {
  const nonce = randomBytes(NONCE_BYTES);
  const head = headerFor(key.id, nonce);
  const c = createCipheriv("aes-256-gcm", key.key, nonce, { authTagLength: TAG_BYTES });
  c.setAAD(aadFor(head, purpose));
  return { head, c };
}

/** Seal `plaintext` with `key`. `purpose` must match on decryption. */
export function encryptAtRest(key: AtRestKey, plaintext: Uint8Array, purpose: string): Buffer {
  const { head, c } = cipherFor(key, purpose);
  return Buffer.concat([head, c.update(plaintext), c.final(), c.getAuthTag()]);
}

/** Open an envelope. Throws `AtRestError` on a missing or unknown key, an
 *  unsupported version, truncation, or a failed tag. `label` names the file in
 *  the message; nothing from the file's body is ever included. */
export function decryptAtRest(
  keyring: AtRestKeyring | null,
  data: Buffer,
  purpose: string,
  label: string,
): Buffer {
  if (!isAtRestEncrypted(data)) throw tampered(label);
  const h = parseHeader(data.subarray(0, AT_REST_HEADER_BYTES), keyring, label);
  if (data.length < AT_REST_OVERHEAD_BYTES) throw truncated(label);
  const d = decipherFor(h, purpose, data.subarray(data.length - TAG_BYTES));
  const body = data.subarray(AT_REST_HEADER_BYTES, data.length - TAG_BYTES);
  try {
    return Buffer.concat([d.update(body), d.final()]);
  } catch {
    throw tampered(label);
  }
}

/** Bytes to write for `plaintext`: sealed with the current key when one is
 *  configured, else the plaintext unchanged. */
export function sealForWrite(
  plaintext: string | Uint8Array,
  purpose: string,
  keyring: AtRestKeyring | null = loadAtRestKeyring(),
): { bytes: Buffer; encrypted: boolean } {
  const bytes =
    typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : Buffer.from(plaintext);
  if (!keyring?.current) return { bytes, encrypted: false };
  return { bytes: encryptAtRest(keyring.current, bytes, purpose), encrypted: true };
}

/** The command that encrypts existing plaintext files with the current key. */
export const AT_REST_SEAL_COMMAND = "browxai at-rest seal";

const SEAL_REMEDY = `Run \`${AT_REST_SEAL_COMMAND}\` once to encrypt the existing plaintext files with the current key`;

/** What to do about a plaintext storage-state file. The seal command covers
 *  `auth_save` slots and profile snapshots only, so it cannot help with one. */
export const STATE_FILE_REMEDY =
  "Write it again with dump_storage_state({ path }), which encrypts it now that a key is set. " +
  "For a file from elsewhere that you trust, pass its contents inline as { cookies, origins } in place of the path";

/** The refusal for a plaintext file read while a current key is configured.
 *  Anyone who can write the workspace could plant a plaintext file, so with a
 *  key configured only envelopes under a configured key are trusted. `remedy`
 *  says what the caller can do about this kind of file. */
export function plaintextRefused(label: string, remedy: string = SEAL_REMEDY): AtRestError {
  return new AtRestError(
    "plaintext-refused",
    `${label} is not encrypted at rest and an at-rest key is configured, so it was not read. ${remedy}`,
  );
}

/** The plaintext of bytes read from disk: decrypted when they are an envelope.
 *  A plaintext file is returned as it is only when no current key is
 *  configured; with one, it is refused (`plaintextRefused`). */
export function openFromDisk(
  raw: Buffer,
  purpose: string,
  label: string,
  keyring: AtRestKeyring | null = loadAtRestKeyring(),
  remedy?: string,
): { bytes: Buffer; encrypted: boolean } {
  if (!isAtRestEncrypted(raw)) {
    if (keyring?.current) throw plaintextRefused(label, remedy);
    return { bytes: raw, encrypted: false };
  }
  return { bytes: decryptAtRest(keyring, raw, purpose, label), encrypted: true };
}

function writeAll(fd: number, b: Buffer): void {
  let off = 0;
  // cap: each write advances `off` by at least one byte or throws.
  while (off < b.length) off += writeSync(fd, b, off, b.length - off);
}

function readAt(fd: number, buf: Buffer, pos: number, label: string): void {
  let off = 0;
  // cap: each read advances `off`; a zero read throws.
  while (off < buf.length) {
    const n = readSync(fd, buf, off, buf.length - off, pos + off);
    if (n === 0) throw truncated(label);
    off += n;
  }
}

/** Write an encrypted copy of `src` as the new file `dest` (created
 *  exclusively with `mode`), in fixed-size chunks. */
export function encryptFileTo(
  key: AtRestKey,
  src: string,
  dest: string,
  purpose: string,
  mode: number,
): void {
  const { head, c } = cipherFor(key, purpose);
  const inFd = openSync(src, fsConstants.O_RDONLY | NONBLOCK | NOFOLLOW);
  try {
    if (!fstatSync(inFd).isFile()) {
      throw new AtRestError("auth-failed", `${src} is not a regular file, so it was not encrypted`);
    }
    const outFd = openSync(dest, "wx", mode);
    let wrote = false;
    try {
      writeAll(outFd, head);
      const buf = Buffer.allocUnsafe(CHUNK);
      let n: number;
      // cap: ends at EOF; each read advances the file position.
      while ((n = readSync(inFd, buf, 0, buf.length, null)) > 0)
        writeAll(outFd, c.update(buf.subarray(0, n)));
      writeAll(outFd, c.final());
      writeAll(outFd, c.getAuthTag());
      wrote = true;
    } finally {
      if (wrote) {
        closeSync(outFd);
      } else {
        closeQuietly(outFd);
        removeQuietly(dest);
      }
    }
  } finally {
    closeQuietly(inFd);
  }
}

function decryptBody(
  inFd: number,
  outFd: number,
  h: Header,
  purpose: string,
  { size, label }: { size: number; label: string },
): void {
  const tag = Buffer.alloc(TAG_BYTES);
  readAt(inFd, tag, size - TAG_BYTES, label);
  const d = decipherFor(h, purpose, tag);
  const end = size - TAG_BYTES;
  const buf = Buffer.allocUnsafe(CHUNK);
  // cap: `pos` advances by every read until `end`; a zero read throws.
  for (let pos = AT_REST_HEADER_BYTES; pos < end;) {
    const n = readSync(inFd, buf, 0, Math.min(buf.length, end - pos), pos);
    if (n === 0) throw truncated(label);
    pos += n;
    writeAll(outFd, d.update(buf.subarray(0, n)));
  }
  try {
    writeAll(outFd, d.final());
  } catch {
    throw tampered(label);
  }
}

/** Write the decrypted contents of the envelope `src` as the new file `dest`
 *  (created exclusively with `mode`). On any failure `dest` is removed, so no
 *  unauthenticated plaintext is left behind. */
export function decryptFileTo(
  keyring: AtRestKeyring | null,
  src: string,
  dest: string,
  purpose: string,
  opts: { label: string; mode: number },
): void {
  const inFd = openSync(src, fsConstants.O_RDONLY | NONBLOCK | NOFOLLOW);
  try {
    const st = fstatSync(inFd);
    if (!st.isFile()) {
      throw new AtRestError(
        "auth-failed",
        `${opts.label} is not a regular file, so it was not read`,
      );
    }
    const size = st.size;
    const head = Buffer.alloc(Math.min(size, AT_REST_HEADER_BYTES));
    readAt(inFd, head, 0, opts.label);
    if (!isAtRestEncrypted(head)) throw tampered(opts.label);
    const h = parseHeader(head, keyring, opts.label);
    if (size < AT_REST_OVERHEAD_BYTES) throw truncated(opts.label);

    const tmp = join(dirname(dest), `.browx-dec-${randomBytes(12).toString("hex")}.tmp`);
    const outFd = openSync(tmp, "wx", opts.mode);
    let closed = false;
    try {
      decryptBody(inFd, outFd, h, purpose, { size, label: opts.label });
      closeSync(outFd);
      closed = true;
      // Publish without clobbering `dest`. Both live in `dirname(dest)`, so
      // `linkSync` atomically creates `dest` only if it does not already exist.
      linkSync(tmp, dest);
    } finally {
      if (!closed) closeQuietly(outFd);
      removeQuietly(tmp);
    }
  } finally {
    closeQuietly(inFd);
  }
}
