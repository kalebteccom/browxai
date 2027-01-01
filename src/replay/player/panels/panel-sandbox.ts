// The document a third-party panel runs in (RFC 0007 phase 4). Pure string
// building with no DOM access, so the Content-Security-Policy, the frame
// attributes and the document layout are asserted in unit tests.
//
// The manifest scan in `../../panel-manifest.ts` only matches the plain
// spellings of a network call, so the boundary is built from these layers:
//   1. The frame is sandboxed with `allow-scripts` and nothing else. Without
//      `allow-same-origin` it gets an opaque origin, so it cannot read the
//      player, its storage or the artifact. Without the navigation and popup
//      tokens it cannot open a window or move the top page.
//   2. The document carries a Content-Security-Policy. `script-src` and
//      `style-src` list the SHA-256 hash of each inline script and style the
//      player wrote, and nothing else: no nonce, so there is no value on the
//      page for a panel to copy onto a script it injects, and no
//      `unsafe-eval`, so `eval`, `new Function` and string timers throw.
//      `connect-src 'none'` stops fetch, XHR, WebSocket, EventSource and
//      `sendBeacon`. `default-src 'none'` blocks every other load. Hash
//      sources have one weakness a nonce does not: CSP3 lets a script with a
//      matching `integrity` load from any URL, and the request leaves before
//      the check fails. A panel can read its own hashes from the policy, so
//      Trusted Types for scripts (`require-trusted-types-for 'script'`,
//      `trusted-types 'none'`) shuts the string sinks, and layer 4 shuts the
//      rest.
//   3. The player page forbids the frame from navigating anywhere but
//      `about:`, see `PLAYER_PAGE_POLICY`, so a navigation of the frame to a
//      remote, `data:` or `blob:` URL is refused and no request reaches the
//      host. The browser can still look up and connect to the host name.
//   4. The hardening and runtime scripts (`./panel-harden.ts` and `./panel-runtime.ts`) remove the network
//      constructors and the beacon, refuses link, frame and embed elements
//      (checked on the node a call returned), removes every way to set
//      `integrity` or a script `src`, and shuts the string-to-markup sinks,
//      all before the panel script runs. If any step throws, the frame stops
//      and the panel script does not run.
//   5. The player asks the reviewer before it mounts any panel that is not
//      first-party (`./panel-consent.ts`). No event reaches a frame before then.
//
// What these layers do not cover, and the docs say so too: three channels
// leave a page with no user action and no CSP directive governing them.
//   - WebRTC. An `RTCPeerConnection` makes ICE and STUN requests to any host a
//     script names. The runtime deletes the constructors, and a script that
//     reaches an unhardened constructor, for example from a new realm, is
//     not stopped by the policy.
//   - Connection hints. A `<link rel="preconnect">` or `rel="dns-prefetch">`
//     starts a DNS lookup or a TCP connection to a host the script names.
//     The runtime refuses to create the element and removes one added through
//     markup, after insertion, so a hint may already have started.
//   - Frame navigation attempts. `location.href = 'http://<data>.host/'` is
//     refused by the player page's `frame-src`, so no request, path or body
//     reaches the host, but the browser does the DNS lookup and opens a TCP
//     connection to the host name first. A panel can leak a few bytes per
//     attempt in the name. `location` is unforgeable and `navigate-to` is not
//     supported, so nothing in the frame or the policy closes this.
// The runtime hardening slows a hostile panel and does not stop one. Layers 1
// to 3 refuse the requests that go through fetch, navigation and the other
// directives, though not the host name lookup that comes first, and layer 5 is what protects the reviewer from a panel they did
// not choose. A panel that runs can still read every event type it declared.

import type { CaptureTier } from "../../schema.js";
import { PANEL_CAPTURE_TIERS, type PanelManifest } from "../../panel-manifest.js";
import { sha256Base64 } from "../../sha256.js";
import { hardenPanelFrame } from "./panel-harden.js";
import { panelRuntime } from "./panel-runtime.js";

/** Envelope version on every message between the player and a panel frame. */
export const PANEL_CHANNEL = 1;

/** The only sandbox token a panel frame gets. */
export const PANEL_SANDBOX = "allow-scripts";

/** A CSP hash source for one inline element, from the exact text it holds. */
export function hashSource(text: string): string {
  return `'sha256-${sha256Base64(text)}'`;
}

/** The Content-Security-Policy of a panel document. `scriptHashes` and
 *  `styleHashes` are hash sources from `hashSource`: the only inline code and
 *  styles the document may run. Every other directive that takes a source list
 *  is `'none'` or `data:`. */
export function panelCsp(scriptHashes: readonly string[], styleHashes: readonly string[]): string {
  const valid = (list: readonly string[]): boolean =>
    list.length > 0 && list.every((h) => /^'sha256-[A-Za-z0-9+/]{43}='$/.test(h));
  if (!valid(scriptHashes) || (styleHashes.length > 0 && !valid(styleHashes))) {
    throw new Error("panel sandbox: a policy hash is not a sha256 source");
  }
  return [
    "default-src 'none'",
    `script-src ${scriptHashes.join(" ")}`,
    styleHashes.length > 0 ? `style-src ${styleHashes.join(" ")}` : "style-src 'none'",
    "img-src data:",
    "font-src data:",
    "media-src data:",
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "worker-src 'none'",
    "manifest-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    // Trusted Types for scripts: with no policy allowed, a string assigned to
    // script.src, innerHTML, insertAdjacentHTML or document.write throws, which
    // closes the routes a hash source needs to authorize an external script.
    // Chromium enforces it. An engine that does not leaves the runtime's own
    // sink guards as the only line.
    "require-trusted-types-for 'script'",
    "trusted-types 'none'",
    // CSP3 `webrtc`: block ICE and STUN from the frame. Not enforced everywhere,
    // so the runtime also removes the constructors.
    "webrtc 'block'",
  ].join("; ");
}

/** The policy of the player page. The frames in it inherit it, and that is what
 *  keeps a recorded page from fetching: rrweb rebuilds the page with its own
 *  remote image, font, media and stylesheet URLs in the document, and
 *  `default-src 'none'` with only `data:` and `blob:` sources refuses each of
 *  them. `'unsafe-inline'` lets the player's own inline script and style run,
 *  and the styles of the rebuilt page. The rrweb frame has no `allow-scripts`,
 *  so no script of the recorded page runs. A panel document adds its own hash
 *  policy, and a script there has to pass both.
 *
 *  A frame navigation is checked against the
 *  embedding page's `frame-src`, so this refuses a panel assigning `location`
 *  to a remote, `data:` or `blob:` URL, which would give it a document
 *  without the panel policy. The refusal is of the request. The browser can
 *  still resolve the host name and open a connection before it refuses. `about:` covers `about:srcdoc`, which the panel
 *  frame and the DOM replay frame both use. */
export const PLAYER_PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline' data:",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "frame-src about:",
  "form-action 'none'",
  "base-uri about:",
].join("; ");

const HARDEN_SOURCE = hardenPanelFrame.toString();
const RUNTIME_SOURCE = panelRuntime.toString();

/** Script text goes into a `<script>` element, so a sequence that changes how
 *  the HTML parser reads it is neutralised. Both replacements are no-ops for
 *  the JavaScript that follows: `\/` and `\!` are identity escapes in a string,
 *  a template or a regular expression. */
function inertForScript(source: string): string {
  return source.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
}

function inertForStyle(source: string): string {
  return source.replace(/<\/style/gi, "<\\/style").replace(/<!--/g, "<\\!--");
}

function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Matches the player's dark theme and adapts to light mode via CSS custom
 *  properties, so a panel with no style of its own looks like the built-in
 *  tabs. The panel style comes after it and wins. */
const BASE_STYLE = `
:root {
  color-scheme: light dark;
  --bg: #0d1013;
  --panel: #151a1f;
  --raised: #1f262e;
  --hover: #1b2229;
  --current: #162230;
  --selected: #1d2e42;
  --press: #24364a;
  --line: #28323c;
  --line-soft: #1c232a;
  --line-control: #687788;
  --ink: #e6edf3;
  --fg: var(--ink);
  --dim: #9aa7b4;
  --ok: #3fb950;
  --pass: var(--ok);
  --warn: #e3b341;
  --fail: #ff8278;
  --accent: #6cb6ff;
  --font-sans: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, monospace;
  --text: 13px;
  --text-small: 12px;
}
@media (prefers-color-scheme: light) {
  :root {
    color-scheme: light;
    --bg: #f6f8fa;
    --panel: #ffffff;
    --raised: #eef1f4;
    --hover: #e6ebf0;
    --current: #e2eefc;
    --selected: #d0e3fa;
    --press: #bcd6f5;
    --line: #d0d7de;
    --line-soft: #e4e9ee;
    --line-control: #6f7a85;
    --ink: #1f2328;
    --dim: #4a535c;
    --ok: #1a7f37;
    --warn: #7d4e00;
    --fail: #a40e26;
    --accent: #0550ae;
  }
}
html, body { margin: 0; height: 100%; }
body { background: var(--panel); color: var(--fg); font: var(--text)/1.45 var(--font-sans); }
#root { min-height: 100%; }
`;

export interface PanelDocumentInput {
  readonly manifest: PanelManifest;
}

/** What the HTML parser makes of script and style text: CR and CRLF become LF
 *  and NUL becomes U+FFFD. The hash has to be of the text the parser yields, so
 *  the text is put in that form before it is hashed and written. */
function parsed(text: string): string {
  return text.replace(/\r\n?/g, "\n").split("\u0000").join("\ufffd");
}

/** The whole document, as the `srcdoc` of the sandboxed frame. The policy meta
 *  is the first element, ahead of every script and style, so it is in force for
 *  all of them. Each inline script and style is allowed by the hash of its own
 *  text, so no value on the page lets a script add another one. */
export function buildPanelDocument({ manifest }: PanelDocumentInput): string {
  const points = new Set<string>(manifest.extensionPoints);
  const config = {
    channel: PANEL_CHANNEL,
    seek: points.has("seek-on-select"),
    marker: points.has("playhead-marker"),
  };
  const runtime = parsed(
    inertForScript(
      `if ((${HARDEN_SOURCE})(${PANEL_CHANNEL})) {\n(${RUNTIME_SOURCE})(${JSON.stringify(config)});\n}`,
    ),
  );
  const script = parsed(inertForScript(manifest.entry.script));
  const base = parsed(BASE_STYLE);
  const style =
    manifest.entry.style === undefined ? "" : parsed(inertForStyle(manifest.entry.style));
  const csp = panelCsp(
    [hashSource(runtime), hashSource(script)],
    [hashSource(base), ...(style === "" ? [] : [hashSource(style)])],
  );
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<title>${escapeText(manifest.title)}</title>`,
    `<style>${base}</style>`,
    ...(style === "" ? [] : [`<style>${style}</style>`]),
    "</head>",
    "<body>",
    '<div id="root"></div>',
    `<script>${runtime}</script>`,
    `<script>${script}</script>`,
    "</body>",
    "</html>",
  ].join("\n");
}

/** True when an artifact captured at `tier` carries what a panel with `minTier`
 *  reads. Tiers are ordered and each holds everything below it. */
export function tierSatisfies(
  tier: CaptureTier | undefined,
  minTier: PanelManifest["data"]["minTier"],
): boolean {
  // The host does not always know the tier. A panel then mounts and renders its
  // own empty state, which is what it does for any type the log lacks.
  if (tier === undefined) return true;
  return PANEL_CAPTURE_TIERS.indexOf(tier) >= PANEL_CAPTURE_TIERS.indexOf(minTier);
}
