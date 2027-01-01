// Bounded streaming reader for HTTP `Response` text bodies.
//
// Pure leaf module under `src/util/` (zero imports): enforces a hard byte cap
// from `Content-Length` (when present and valid) and while streaming chunks,
// cancelling the response body before throwing on overflow so callers never
// buffer unbounded responses in memory.

/** Read a `Response` body as UTF-8 text, aborting if it exceeds `maxBytes`. */
export async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const rawLen = res.headers?.get("content-length");
  if (rawLen !== null && rawLen !== undefined && rawLen.trim() !== "") {
    const contentLength = Number(rawLen);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel().catch(() => undefined);
      throw new Error(`response exceeded ${maxBytes} bytes`);
    }
  }
  const reader = res.body?.getReader();
  if (!reader) {
    const text = "text" in res ? await res.text() : "";
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`response exceeded ${maxBytes} bytes`);
    }
    return text;
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    // cap: enforced by total > maxBytes below
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`response exceeded ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    throw err;
  }
}
