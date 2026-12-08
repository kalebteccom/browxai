// The operator prompt for every `native_desktop_app` hold: a session open on an
// app and a `desktop_app_launch` inside a session. One builder, so the two
// prompts carry the same fields and the app that answers them can decide owner
// authentication from the request alone: a `category` means a high-reach app.

import type { OperatorPrompt } from "../helper/operator-channel.js";

/** What a desktop-app prompt is about. `identity` is the allowlist form the
 *  engine resolved, and `category` comes from browxai's built-in high-reach
 *  table, so both are trusted. Absent `category` means the app is not on it. */
export interface DesktopAppAsk {
  identity: string;
  why: string;
  category?: string;
  /** True when the prompt may offer "Always allow" (RFC 0025 section 3.6). */
  rememberable?: boolean;
  /** High-reach expiry length in days when offering "Always allow" (after P8). */
  expiryDays?: number;
  /** True when the desktop session turns on web page reading for this app. */
  axTree?: boolean;
  /** True when background Accessibility input is enabled for this session. */
  backgroundAx?: boolean;
}

/** The approval the operator sees. `app`, `category` and `rememberable` are
 *  trusted facts; the summary is listed as untrusted on the wire. No
 *  `grantable`: `approve_actions` never answers `native_desktop_app`. */
export function desktopAppPrompt(tool: string, ask: DesktopAppAsk): OperatorPrompt {
  return {
    kind: "approval",
    scope: "native_desktop_app",
    tool,
    summary: `${tool} "${ask.identity}" on this desktop (${ask.why})`,
    app: ask.identity,
    ...(ask.category ? { category: ask.category } : {}),
    ...(ask.rememberable === true ? { rememberable: true } : {}),
    ...(ask.rememberable === true && ask.expiryDays !== undefined
      ? { expiryDays: ask.expiryDays }
      : {}),
    ...(ask.axTree === true ? { axTree: true } : {}),
    ...(ask.backgroundAx === true ? { backgroundAx: true } : {}),
  };
}
