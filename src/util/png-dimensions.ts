// The pixel size of a PNG, read from its header. No decoding, so it answers for
// any PNG, including ones `native-png-crop.ts` does not crop.

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Width and height in pixels, or null when `buf` is not a PNG or is empty. */
export function pngDimensions(buf: Buffer): { width: number; height: number } | null {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(SIGNATURE)) return null;
  if (buf.readUInt32BE(8) !== 13) return null;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width > 0 && width <= 0x7fffffff && height > 0 && height <= 0x7fffffff
    ? { width, height }
    : null;
}
