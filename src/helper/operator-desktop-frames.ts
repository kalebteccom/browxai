// Wire rules for RFC 0025 Slice P6 operator-channel desktop frames:
//   - `desktop-lists` (app -> daemon): live replacement of the app's verified
//     file-derived Permanent Allow and Permaban lists without a daemon restart.
//   - `desktop-open-notice` (daemon -> app): notification of every open or
//     launch via a saved Permanent Allow (rows R4 and R5), so the app records
//     last-used timestamps and shows the passive notice on high-reach opens.
//
// Pure wire-shape validation only (stays below src/engine per depcruise).
// Platform identity parsing, canonicalization, and built-in Permaban checks
// run in `src/engine/adapters/desktop/desktop-live-lists.ts`.

import { OPERATOR_PROTOCOL_VERSION } from "./operator-protocol.js";

/** Maximum entries allowed per list in a `desktop-lists` frame (RFC 0025 section 3.2). */
export const MAX_DESKTOP_LIST_ENTRIES = 256;

/** Maximum UTF-16 length of one app identity on the wire (RFC 0025 section 3.2). */
export const MAX_DESKTOP_ID_CHARS = 1_024;

/** How a saved-allow open was permitted: R4 normal file allow vs R5 high-reach file allow. */
export type DesktopOpenNoticeVia = "always-allow" | "always-allow-high-reach";

export interface OperatorDesktopListsFrame {
  alwaysAllow: string[];
  permaban: string[];
}

export interface OperatorDesktopOpenNotice {
  app: string;
  via: DesktopOpenNoticeVia;
}

export type DesktopListsCheck =
  { ok: true; lists: OperatorDesktopListsFrame } | { ok: false; code: "invalid-desktop-lists" };

export type DesktopOpenNoticeCheck =
  | { ok: true; notice: OperatorDesktopOpenNotice }
  | { ok: false; code: "invalid-desktop-open-notice" };

export type DesktopListsApplyResult = { ok: true } | { ok: false; code: string };

export type OperatorDesktopListsHandler = (
  lists: OperatorDesktopListsFrame,
) => DesktopListsApplyResult;

const LISTS_KEYS = new Set(["v", "type", "alwaysAllow", "permaban"]);
const NOTICE_KEYS = new Set(["v", "type", "app", "via"]);

/** True when `value` contains any ASCII control character (0x00-0x1f or 0x7f). */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isValidWireIdentity(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  if (raw.length === 0 || raw.length > MAX_DESKTOP_ID_CHARS) return false;
  if (raw.trim() !== raw) return false;
  return !hasControlChar(raw);
}

function checkIdentityArray(raw: unknown): string[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_DESKTOP_LIST_ENTRIES) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!isValidWireIdentity(item)) return null;
    if (seen.has(item)) return null;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function hasOnlyAllowedKeys(frame: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const key of Object.keys(frame)) {
    if (!allowed.has(key)) return false;
  }
  return true;
}

/** Strictly validate an inbound `desktop-lists` frame at the wire layer.
 *  Rejects unknown fields, wrong version/type, non-arrays, counts above 256,
 *  overlong/blank/padded/control-char entries, and exact duplicates within a
 *  list. Platform identity parsing and built-in Permaban enforcement run in
 *  `validateDesktopListsUpdate` before any live set is updated. */
export function checkDesktopListsFrame(frame: Record<string, unknown>): DesktopListsCheck {
  if (!hasOnlyAllowedKeys(frame, LISTS_KEYS)) {
    return { ok: false, code: "invalid-desktop-lists" };
  }
  if (frame.v !== undefined && frame.v !== OPERATOR_PROTOCOL_VERSION) {
    return { ok: false, code: "invalid-desktop-lists" };
  }
  if (frame.type !== "desktop-lists") {
    return { ok: false, code: "invalid-desktop-lists" };
  }
  const alwaysAllow = checkIdentityArray(frame.alwaysAllow);
  const permaban = checkIdentityArray(frame.permaban);
  if (alwaysAllow === null || permaban === null) {
    return { ok: false, code: "invalid-desktop-lists" };
  }
  return { ok: true, lists: { alwaysAllow, permaban } };
}

/** Strictly validate a `desktop-open-notice` frame at the wire layer.
 *  Rejects unknown fields, wrong version/type, invalid `app` strings (empty,
 *  overlong, padded, or control characters), and unknown `via` values. */
export function checkDesktopOpenNoticeFrame(
  frame: Record<string, unknown>,
): DesktopOpenNoticeCheck {
  if (!hasOnlyAllowedKeys(frame, NOTICE_KEYS)) {
    return { ok: false, code: "invalid-desktop-open-notice" };
  }
  if (frame.v !== undefined && frame.v !== OPERATOR_PROTOCOL_VERSION) {
    return { ok: false, code: "invalid-desktop-open-notice" };
  }
  if (frame.type !== "desktop-open-notice") {
    return { ok: false, code: "invalid-desktop-open-notice" };
  }
  if (!isValidWireIdentity(frame.app)) {
    return { ok: false, code: "invalid-desktop-open-notice" };
  }
  if (frame.via !== "always-allow" && frame.via !== "always-allow-high-reach") {
    return { ok: false, code: "invalid-desktop-open-notice" };
  }
  return { ok: true, notice: { app: frame.app, via: frame.via } };
}

/** Build a validated outbound `desktop-open-notice` frame, or return null if
 *  any field fails validation so a malformed notice never crosses the socket. */
export function desktopOpenNoticeFrame(
  notice: OperatorDesktopOpenNotice,
): Record<string, unknown> | null {
  const frame: Record<string, unknown> = {
    v: OPERATOR_PROTOCOL_VERSION,
    type: "desktop-open-notice",
    app: notice.app,
    via: notice.via,
  };
  const check = checkDesktopOpenNoticeFrame(frame);
  return check.ok ? frame : null;
}

/** Validate and dispatch an inbound `desktop-lists` frame to `handler`, sending
 *  an `error` frame back on wire or domain rejection. */
export function handleInboundDesktopLists(
  frame: Record<string, unknown>,
  handler: OperatorDesktopListsHandler | null,
  send: (frame: Record<string, unknown>) => void,
  warn: (message: string, meta: Record<string, unknown>) => void,
): void {
  const check = checkDesktopListsFrame(frame);
  if (!check.ok) {
    warn("operator channel rejected malformed desktop-lists frame", { code: check.code });
    send({ type: "error", code: check.code });
    return;
  }
  if (!handler) return;
  const result = handler(check.lists);
  if (!result.ok) {
    warn("operator channel rejected desktop-lists update", { code: result.code });
    send({ type: "error", code: result.code });
  }
}
