// Which cookies a browser sends to a URL (RFC 6265 domain, path and secure
// rules). Playwright's own URL filter has no path boundary and matches a
// host-only cookie from subdomains, which is too wide to delete by.

import { trimTrailingDots } from "./trailing-dots.js";

export interface MatchableCookie {
  domain?: string;
  path?: string;
  secure?: boolean;
}

function isLoopback(hostname: string): boolean {
  const h = trimTrailingDots(hostname.toLowerCase());
  return (
    h === "localhost" || h.endsWith(".localhost") || h === "[::1]" || /^127(\.\d+){3}$/.test(h)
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
  const hostname = url.hostname.toLowerCase();
  const domain = (cookie.domain ?? hostname).toLowerCase();
  if (!trimTrailingDots(domain)) return false;
  const hostMatches = domain.startsWith(".")
    ? hostname === domain.slice(1) || hostname.endsWith(domain)
    : hostname === domain;
  const path = cookie.path ?? "/";
  const pathMatches =
    url.pathname === path || url.pathname.startsWith(path.endsWith("/") ? path : `${path}/`);
  const secureChannel =
    url.protocol === "https:" ||
    url.protocol === "wss:" ||
    (!!opts.loopbackIsSecure && isLoopback(hostname));
  return hostMatches && pathMatches && (!cookie.secure || secureChannel);
}
