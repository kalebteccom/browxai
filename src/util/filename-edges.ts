const EDGE = /[._\s]/;

/** Strip `.`, `_` and whitespace from both ends. Loops, because an anchored
 *  `[._\s]+$` regex is quadratic on a long inner run, and the name comes from a
 *  page-controlled URL or download. */
export function trimFilenameEdges(name: string): string {
  let start = 0;
  let end = name.length;
  // cap: name.length, start and end only move towards each other
  while (start < end && EDGE.test(name.charAt(start))) start++;
  while (end > start && EDGE.test(name.charAt(end - 1))) end--;
  return name.slice(start, end);
}
