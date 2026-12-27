// Cut an `events.jsonl` byte stream at a line boundary so it stays within a
// byte limit, counting what was left out.

export interface EventCapResult {
  droppedEvents: number;
  /** `t` of the first event left out. */
  at?: number;
}

const NEWLINE = 10;

function firstTime(line: Buffer): number {
  try {
    const t = (JSON.parse(line.toString("utf8")) as { t?: unknown }).t;
    return typeof t === "number" ? t : 0;
  } catch {
    return 0;
  }
}

function countLines(chunk: Buffer): number {
  let n = 0;
  for (let i = chunk.indexOf(NEWLINE); i >= 0; i = chunk.indexOf(NEWLINE, i + 1)) n++;
  return n;
}

/** Yields whole lines of `input` up to `maxBytes`. `result` is filled as the
 *  stream is consumed and is final once it ends. */
export async function* capEventLines(
  input: AsyncIterable<Buffer> | Iterable<Buffer>,
  maxBytes: number,
  result: EventCapResult,
): AsyncGenerator<Buffer> {
  let total = 0;
  let partial: Buffer[] = [];

  /** `lines` is one or more whole lines; returns the part that still fits. */
  const take = (lines: Buffer): Buffer => {
    let fit = lines.byteLength;
    if (result.droppedEvents > 0) fit = 0;
    else if (total + fit > maxBytes) {
      const room = maxBytes - total;
      fit = room > 0 ? lines.lastIndexOf(NEWLINE, room - 1) + 1 : 0;
    }
    if (fit < lines.byteLength) {
      const rest = lines.subarray(fit);
      const end = rest.indexOf(NEWLINE);
      result.at ??= firstTime(end < 0 ? rest : rest.subarray(0, end));
      result.droppedEvents += Math.max(1, countLines(rest));
    }
    total += fit;
    return lines.subarray(0, fit);
  };

  for await (const chunk of input) {
    const end = chunk.lastIndexOf(NEWLINE) + 1;
    if (end === 0) {
      partial.push(chunk);
      continue;
    }
    const lines = take(Buffer.concat([...partial, chunk.subarray(0, end)]));
    partial = end < chunk.byteLength ? [chunk.subarray(end)] : [];
    if (lines.byteLength > 0) yield lines;
  }
  if (partial.length > 0) {
    const last = take(Buffer.concat(partial));
    if (last.byteLength > 0) yield last;
  }
}
