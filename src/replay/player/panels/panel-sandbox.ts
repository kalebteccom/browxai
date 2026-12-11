// The document a third-party panel runs in (RFC 0007 phase 4). Pure string
// building with no DOM access, so the Content-Security-Policy, the frame
// attributes and the document layout are asserted in unit tests.
//
// The boundary has three layers, and none of them trusts the manifest scan in
// `../../panel-manifest.ts`, which only matches the plain spellings of a network
// call:
//   1. The frame is sandboxed with `allow-scripts` and nothing else. Without
//      `allow-same-origin` it gets an opaque origin, so it cannot read the
//      player, its storage or the artifact. Without the navigation and popup
//      tokens it cannot open a window or move the top page.
//   2. The document carries a Content-Security-Policy that allows exactly two
//      things, the runtime and the panel script, each by nonce, plus the panel
//      stylesheet by nonce and `data:` images and fonts. `connect-src 'none'`
//      stops fetch, XHR, WebSocket, EventSource and `sendBeacon`. No
//      `unsafe-eval` means `eval`, `new Function` and string timers throw.
//      `default-src 'none'` blocks every other load: scripts, frames, objects,
//      workers, media and remote images.
//   3. The player page forbids the frame from navigating anywhere but
//      `about:`, see `PLAYER_FRAME_POLICY`, so a panel cannot load a URL by
//      assigning `location`.
//
// Known limit, said plainly in the docs: CSP does not cover every way a page can
// leak, for example a `<link rel=prefetch>` or `<a ping>` the user then
// triggers. The panel never gets a secret to leak, because it reads only the
// event log the player already masked, but the claim is "no network access
// from the frame", and a browser bug in CSP or sandbox would weaken it.

import type { CaptureTier } from "../../schema.js";
import { PANEL_CAPTURE_TIERS, type PanelManifest } from "../../panel-manifest.js";
import { panelRuntime } from "./panel-runtime.js";

/** Envelope version on every message between the player and a panel frame. */
export const PANEL_CHANNEL = 1;

/** The only sandbox token a panel frame gets. */
export const PANEL_SANDBOX = "allow-scripts";

/** A nonce is 128 random bits, base64url encoded. */
const NONCE_PATTERN = /^[A-Za-z0-9_-]{22,}$/;

export function isValidNonce(nonce: string): boolean {
  return NONCE_PATTERN.test(nonce);
}

/** A fresh nonce. `fill` is `crypto.getRandomValues` in the player, and a stub
 *  in a test. */
export function makeNonce(fill: (bytes: Uint8Array) => Uint8Array): string {
  const bytes = fill(new Uint8Array(16));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The Content-Security-Policy of a panel document. Every directive that takes
 *  a source list is either `'none'`, a nonce, or `data:`. */
export function panelCsp(nonce: string): string {
  if (!isValidNonce(nonce)) throw new Error("panel sandbox: the nonce is not 128 random bits");
  const n = `'nonce-${nonce}'`;
  return [
    "default-src 'none'",
    `script-src ${n}`,
    `style-src ${n}`,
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
  ].join("; ");
}

/** Added to the player page. A frame navigation is checked against the
 *  embedding page's `frame-src`, so this is what stops a panel assigning
 *  `location` to a remote or `data:` URL, which would give it a document
 *  without the panel policy. `about:` covers `about:srcdoc`, which the panel
 *  frame and the DOM replay frame both use. Nothing else is restricted. */
export const PLAYER_FRAME_POLICY = "frame-src about:; form-action 'none'";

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

/** Matches the player's dark theme, so a panel with no style of its own looks
 *  like the built-in tabs. The panel style comes after it and wins. */
const BASE_STYLE = `
:root { color-scheme: dark; }
html, body { margin: 0; height: 100%; }
body { background: #151a1f; color: #e6edf3; font: 13px/1.45 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
#root { min-height: 100%; }
`;

export interface PanelDocumentInput {
  readonly manifest: PanelManifest;
  readonly nonce: string;
}

/** The whole document, as the `srcdoc` of the sandboxed frame. The policy meta
 *  is the first element, ahead of every script and style, so it is in force for
 *  all of them. */
export function buildPanelDocument({ manifest, nonce }: PanelDocumentInput): string {
  const csp = panelCsp(nonce);
  const points = new Set<string>(manifest.extensionPoints);
  const config = {
    channel: PANEL_CHANNEL,
    seek: points.has("seek-on-select"),
    marker: points.has("playhead-marker"),
  };
  const runtime = `(${RUNTIME_SOURCE})(${JSON.stringify(config)});`;
  const style = manifest.entry.style === undefined ? "" : inertForStyle(manifest.entry.style);
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    `<title>${escapeText(manifest.title)}</title>`,
    `<style nonce="${nonce}">${BASE_STYLE}</style>`,
    `<style nonce="${nonce}">${style}</style>`,
    "</head>",
    "<body>",
    '<div id="root"></div>',
    `<script nonce="${nonce}">${inertForScript(runtime)}</script>`,
    `<script nonce="${nonce}">${inertForScript(manifest.entry.script)}</script>`,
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
