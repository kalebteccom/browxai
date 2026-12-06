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
}

/** The approval the operator sees. `app` and `category` are trusted facts; the
 *  summary is listed as untrusted on the wire. No `grantable`: a person answers
 *  every call. */
export function desktopAppPrompt(tool: string, ask: DesktopAppAsk): OperatorPrompt {
  return {
    kind: "approval",
    scope: "native_desktop_app",
    tool,
    summary: `${tool} "${ask.identity}" on this desktop (${ask.why})`,
    app: ask.identity,
    ...(ask.category ? { category: ask.category } : {}),
  };
}
