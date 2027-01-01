// A synchronous SHA-256 for the replay player. `crypto.subtle` is asynchronous
// and absent on a `file://` page in a browser that does not treat it as a
// secure context, and the panel document has to be built in one synchronous
// step because its Content-Security-Policy names the hash of each inline
// script. Used for those hashes and for the fingerprint that identifies a
// first-party panel. Inputs are a few hundred KiB at most, so a plain
// implementation is enough.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const IV = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

export interface IncrementalSha256 {
  update(chunk: Uint8Array): void;
  digest(): Uint8Array;
  hex(): string;
}

function sha256Compress(state: Uint32Array, w: Uint32Array, view: DataView, offset: number): void {
  for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
  for (let i = 16; i < 64; i++) {
    const a = w[i - 15] ?? 0;
    const b = w[i - 2] ?? 0;
    const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
    const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
    w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
  }
  let a = state[0] ?? 0;
  let b = state[1] ?? 0;
  let c = state[2] ?? 0;
  let d = state[3] ?? 0;
  let e = state[4] ?? 0;
  let f = state[5] ?? 0;
  let g = state[6] ?? 0;
  let hh = state[7] ?? 0;
  for (let i = 0; i < 64; i++) {
    const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
    const ch = (e & f) ^ (~e & g);
    const t1 = (hh + s1 + ch + (K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
    const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const t2 = (s0 + maj) >>> 0;
    hh = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }
  state[0] = ((state[0] ?? 0) + a) >>> 0;
  state[1] = ((state[1] ?? 0) + b) >>> 0;
  state[2] = ((state[2] ?? 0) + c) >>> 0;
  state[3] = ((state[3] ?? 0) + d) >>> 0;
  state[4] = ((state[4] ?? 0) + e) >>> 0;
  state[5] = ((state[5] ?? 0) + f) >>> 0;
  state[6] = ((state[6] ?? 0) + g) >>> 0;
  state[7] = ((state[7] ?? 0) + hh) >>> 0;
}

/** Pure-TS incremental FIPS 180-4 SHA-256 (zero buffering beyond one 64-byte block). */
export function createSha256(): IncrementalSha256 {
  const h = new Uint32Array(IV);
  const block = new Uint8Array(64);
  const blockView = new DataView(block.buffer);
  const w = new Uint32Array(64);
  let blockLen = 0;
  let totalBytes = 0;

  return {
    update(chunk: Uint8Array): void {
      if (chunk.byteLength === 0) return;
      totalBytes += chunk.byteLength;
      let offset = 0;
      if (blockLen > 0) {
        const take = Math.min(64 - blockLen, chunk.byteLength);
        block.set(chunk.subarray(0, take), blockLen);
        blockLen += take;
        offset += take;
        if (blockLen === 64) {
          sha256Compress(h, w, blockView, 0);
          blockLen = 0;
        }
      }
      if (offset + 64 <= chunk.byteLength) {
        const view = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        while (offset + 64 <= chunk.byteLength) {
          sha256Compress(h, w, view, offset);
          offset += 64;
        }
      }
      if (offset < chunk.byteLength) {
        block.set(chunk.subarray(offset), 0);
        blockLen = chunk.byteLength - offset;
      }
    },
    digest(): Uint8Array {
      const state = new Uint32Array(h);
      const tailLen = blockLen < 56 ? 64 : 128;
      const tail = new Uint8Array(tailLen);
      tail.set(block.subarray(0, blockLen), 0);
      tail[blockLen] = 0x80;
      const tailView = new DataView(tail.buffer);
      tailView.setUint32(tailLen - 8, Math.floor(totalBytes / 0x20000000) >>> 0, false);
      tailView.setUint32(tailLen - 4, (totalBytes << 3) >>> 0, false);
      for (let off = 0; off < tailLen; off += 64) {
        sha256Compress(state, w, tailView, off);
      }
      const out = new Uint8Array(32);
      const outView = new DataView(out.buffer);
      for (let i = 0; i < 8; i++) outView.setUint32(i * 4, state[i] ?? 0, false);
      return out;
    },
    hex(): string {
      return toHex(this.digest());
    },
  };
}

export function sha256Bytes(data: Uint8Array): Uint8Array {
  const hasher = createSha256();
  hasher.update(data);
  return hasher.digest();
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The SHA-256 of the UTF-8 text, base64 encoded: the form a CSP `'sha256-...'`
 *  source takes. */
export function sha256Base64(text: string): string {
  return toBase64(sha256Bytes(new TextEncoder().encode(text)));
}

export function sha256Hex(text: string): string {
  return toHex(sha256Bytes(new TextEncoder().encode(text)));
}
