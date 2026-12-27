// Which cookies a browser sends to a URL (RFC 6265 domain, path and secure
// rules). Playwright's own URL filter has no path boundary and matches a
// host-only cookie from subdomains, which is too wide to delete by.

export interface MatchableCookie {
  domain?: string;
  path?: string;
  secure?: boolean;
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname === "[::1]" ||
    /^127(\.\d+){3}$/.test(hostname)
  );
}

/** A leading dot marks a domain cookie, anything else is host-only. A cookie
 *  with no domain or path is read as the URL's host and "/". With
 *  `loopbackIsSecure`, a secure cookie also goes to plain-http loopback. */
export function cookieSentTo(
  cookie: MatchableCookie,
  url: URL,
  opts: { loopbackIsSecure?: boolean } = {},
): boolean {
  const domain = cookie.domain ?? url.hostname;
  const hostMatches = domain.startsWith(".")
    ? url.hostname === domain.slice(1) || url.hostname.endsWith(domain)
    : url.hostname === domain;
  const path = cookie.path ?? "/";
  const pathMatches =
    url.pathname === path || url.pathname.startsWith(path.endsWith("/") ? path : `${path}/`);
  const secureChannel =
    url.protocol === "https:" || (!!opts.loopbackIsSecure && isLoopback(url.hostname));
  return hostMatches && pathMatches && (!cookie.secure || secureChannel);
}
