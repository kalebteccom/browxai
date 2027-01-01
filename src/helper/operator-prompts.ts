// The operator-channel descriptions of the two `ask-human` prompts that are an
// approve or deny: a page's permission request and a page's `new Notification`.
// Shared by the session wire-up and the extension rebuild, which both install
// the same handlers. The origin and the title come from the page, so the wire
// frame lists `summary` as untrusted.

import { isHiddenControl } from "./abort-reason.js";
import type { OperatorPrompt } from "./operator-channel.js";

/** Covers a full 253-char DNS FQDN plus scheme, port, and IPv6 brackets. */
const MAX_ORIGIN_CHARS = 300;
const MAX_PERMISSION_CHARS = 100;
const MAX_TITLE_CHARS = 200;

function stripControls(text: string): string {
  return Array.from(text, (ch) => (isHiddenControl(ch.codePointAt(0) ?? 0) ? " " : ch))
    .join("")
    .replace(/ +/g, " ")
    .trim();
}

function capEnd(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

/** Keep the suffix (registrable domain and port) when an origin exceeds `max`. */
function capStart(text: string, max: number): string {
  if (text.length <= max) return text;
  let start = text.length - Math.max(0, max - 1);
  if (start < text.length) {
    const first = text.charCodeAt(start);
    if (first >= 0xdc00 && first <= 0xdfff) start += 1;
  }
  return `…${text.slice(start)}`;
}

export function permissionPrompt(permission: string, origin?: string): OperatorPrompt {
  const cleanOrigin = origin ? stripControls(origin) : "";
  const shownOrigin = cleanOrigin ? `${capStart(cleanOrigin, MAX_ORIGIN_CHARS)} ` : "the page ";
  return {
    kind: "approval",
    scope: "permission",
    tool: "permission_request",
    summary: `grant ${shownOrigin}the ${capEnd(stripControls(permission), MAX_PERMISSION_CHARS)} permission`,
  };
}

export function notificationPrompt(n: { title: string; origin?: string }): OperatorPrompt {
  const cleanOrigin = n.origin ? stripControls(n.origin) : "";
  const shownOrigin = cleanOrigin ? capStart(cleanOrigin, MAX_ORIGIN_CHARS) : "the page";
  const cleanTitle = stripControls(n.title);
  return {
    kind: "approval",
    scope: "notification",
    tool: "notification_construct",
    // Origin first, title capped: the title is the page's, and a long one must not
    // push the origin past the length cut on the wire.
    summary: `from ${shownOrigin}, show a notification titled ${JSON.stringify(capEnd(cleanTitle, MAX_TITLE_CHARS))}`,
  };
}
