/** The role Playwright's role engine knows for a role the browser reported. Chromium's
 *  accessibility tree calls an image `image`, the newer ARIA name. Playwright only
 *  knows `img`, so a locator for `image` matches nothing. */
export function locatorRole(role: string): string {
  return role === "image" ? "img" : role;
}
