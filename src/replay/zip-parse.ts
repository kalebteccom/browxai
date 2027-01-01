// Shared zero-dependency ZIP central-directory parser and JSON safety helpers
// for both the Node archive reader (`./artifact.ts`) and the browser player
// reader (`./player/artifact-open.ts`). Keeping both readers on one parser
// prevents parser differentials and enforces identical security caps.

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const MAX_EOCD_SCAN = 65557;
const ZIP_FLAG_ENCRYPTED = 0x0001;

export const ZIP_METHOD_STORE = 0;
export const ZIP_METHOD_DEFLATE = 8;
export const ZIP_FLAG_UTF8 = 0x0800;
export const SCREENSHOT_FILE_RE = /^(0|[1-9]\d*)\.webp$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const CRC_TABLE = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
}

/** Update an IEEE 802.3 CRC-32 accumulator. Start with `0xffffffff`. */
export function crc32Update(crc: number, data: Uint8Array): number {
  let c = crc >>> 0;
  for (let i = 0; i < data.byteLength; i++) {
    c = (CRC_TABLE[(c ^ (data[i] ?? 0)) & 0xff] ?? 0) ^ (c >>> 8);
  }
  return c >>> 0;
}

/** Finalize an IEEE 802.3 CRC-32 accumulator into an unsigned 32-bit integer. */
export function crc32Finish(crc: number): number {
  return (crc ^ 0xffffffff) >>> 0;
}

/** Standard IEEE 802.3 CRC-32 (unsigned 32-bit integer). */
export function crc32(data: Uint8Array): number {
  return crc32Finish(crc32Update(0xffffffff, data));
}

export interface ParsedZipEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  size: number;
  bodyOffset: number;
}

/** JSON reviver that strips `__proto__` keys at every nesting depth. */
export function stripProtoReviver(key: string, value: unknown): unknown {
  return key === "__proto__" ? undefined : value;
}

/** Reject empty names, NUL bytes, backslashes, absolute/drive paths, and `.`/`..` segments. */
export function isSafeZipEntryName(name: string): boolean {
  if (name.length === 0 || name.includes("\0") || name.includes("\\") || name.startsWith("/")) {
    return false;
  }
  if (/^[A-Za-z]:/.test(name)) return false;
  return !name.split("/").some((segment) => segment === "." || segment === "..");
}

/** Parse a JSON string as a non-null plain object (not an array), stripping `__proto__`. */
export function parseJsonObject(
  text: string,
  makeError: (message: string) => Error,
  label: string,
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text, stripProtoReviver);
  } catch {
    throw makeError(`corrupt ${label}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw makeError(`corrupt ${label}`);
  }
  return parsed as Record<string, unknown>;
}

function findEocd(bytes: Uint8Array, dv: DataView, makeError: (message: string) => Error): number {
  const floor = Math.max(0, bytes.byteLength - MAX_EOCD_SCAN);
  for (let i = bytes.byteLength - 22; i >= floor; i--) {
    if (
      dv.getUint32(i, true) === EOCD_SIGNATURE &&
      i + 22 + dv.getUint16(i + 20, true) === bytes.byteLength
    ) {
      return i;
    }
  }
  throw makeError("not a zip: no end-of-central-directory found");
}

/** Validate and parse a single-disk, unencrypted store/deflate ZIP central directory. */
export function parseZipCentralDirectory(
  bytes: Uint8Array,
  makeError: (message: string) => Error,
): Map<string, ParsedZipEntry> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEocd(bytes, dv, makeError);
  const diskNum = dv.getUint16(eocd + 4, true);
  const cdDisk = dv.getUint16(eocd + 6, true);
  const diskEntries = dv.getUint16(eocd + 8, true);
  const count = dv.getUint16(eocd + 10, true);
  if (diskNum !== 0 || cdDisk !== 0 || diskEntries !== count) {
    throw makeError("multi-disk zip archives are not supported");
  }
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (cdOffset > eocd || cdSize > eocd - cdOffset) {
    throw makeError("corrupt zip central directory bounds");
  }
  const cdEnd = cdOffset + cdSize;
  const entries = new Map<string, ParsedZipEntry>();
  const spans: Array<{ start: number; end: number; name: string }> = [];
  const decoder = new TextDecoder();
  let p = cdOffset;

  for (let i = 0; i < count; i++) {
    if (p + 46 > cdEnd || dv.getUint32(p, true) !== CENTRAL_SIGNATURE) {
      throw makeError("corrupt zip central directory");
    }
    if ((dv.getUint16(p + 8, true) & ZIP_FLAG_ENCRYPTED) !== 0) {
      throw makeError("encrypted zip entries are not supported");
    }
    const method = dv.getUint16(p + 10, true);
    if (method !== ZIP_METHOD_STORE && method !== ZIP_METHOD_DEFLATE) {
      throw makeError(`unsupported zip compression method ${method}`);
    }
    const crc = dv.getUint32(p + 16, true);
    const compressedSize = dv.getUint32(p + 20, true);
    const size = dv.getUint32(p + 24, true);
    if (method === ZIP_METHOD_STORE && compressedSize !== size) {
      throw makeError("corrupt stored zip entry size mismatch");
    }
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const nextP = p + 46 + nameLen + extraLen + commentLen;
    if (p + 46 + nameLen > cdEnd || nextP > cdEnd) {
      throw makeError("truncated zip central directory entry");
    }
    const name = decoder.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    if (!isSafeZipEntryName(name)) {
      throw makeError(`unsafe zip entry name "${name}"`);
    }
    if (entries.has(name)) {
      throw makeError(`duplicate zip entry "${name}"`);
    }
    if (localOffset + 30 > cdOffset || dv.getUint32(localOffset, true) !== LOCAL_SIGNATURE) {
      throw makeError(`corrupt local zip header for "${name}"`);
    }
    if ((dv.getUint16(localOffset + 6, true) & ZIP_FLAG_ENCRYPTED) !== 0) {
      throw makeError("encrypted zip entries are not supported");
    }
    if (dv.getUint16(localOffset + 8, true) !== method) {
      throw makeError(`corrupt local zip header for "${name}"`);
    }
    const localNameLen = dv.getUint16(localOffset + 26, true);
    const localExtraLen = dv.getUint16(localOffset + 28, true);
    const bodyOffset = localOffset + 30 + localNameLen + localExtraLen;
    if (bodyOffset > cdOffset || bodyOffset + compressedSize > cdOffset) {
      throw makeError(`truncated zip payload for "${name}"`);
    }
    const localName = decoder.decode(
      bytes.subarray(localOffset + 30, localOffset + 30 + localNameLen),
    );
    if (localName !== name) {
      throw makeError(`corrupt local zip header for "${name}"`);
    }
    entries.set(name, { name, method, crc, compressedSize, size, bodyOffset });
    spans.push({ start: localOffset, end: bodyOffset + compressedSize, name });
    p = nextP;
  }
  if (p !== cdEnd) {
    throw makeError("corrupt zip central directory");
  }
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1];
    const curr = spans[i];
    if (prev && curr && curr.start < prev.end) {
      throw makeError(`overlapping zip entry "${curr.name}"`);
    }
  }
  return entries;
}
