/** Drop trailing dots. A loop: the `/\.+$/` regex is quadratic on a long run of
 *  dots, and hostnames come from page-controlled URLs. */
export function trimTrailingDots(name: string): string {
  let end = name.length;
  // cap: name.length, end only decreases
  while (end > 0 && name[end - 1] === ".") end--;
  return name.slice(0, end);
}
