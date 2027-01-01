// The player panel manifest (RFC 0007 phase 4). This module defines and
// validates the manifest. `./panel-loader.ts` turns manifest text into validated
// panels, and `./player/panels/sandbox-panel.ts` runs one in a sandboxed frame.
//
// A manifest describes a panel the offline player would inline into its single
// HTML file: who the panel is, which event types and capture tier it reads, which
// player extension points it uses, and its script and style as embedded text.
//
// The constraints encoded here come from the player's own properties:
//   - the player opens from disk with no server and no account, so a panel gets
//     no network access. Remote URLs, protocol-relative references and the
//     browser's network and filesystem entry points are refused in the content.
//   - a panel reads only the masked event log the player already holds. There is
//     no field to ask for secrets, files or capabilities, and an unknown key is
//     an error, so a manifest cannot declare one.
//   - content is embedded. There is no `src`, `href` or path field to point at.
//
// The content scan is a declaration check. It refuses the plain spellings of a
// network or filesystem call, and an obfuscated call can get past it. The
// boundary that holds at runtime is the sandboxed frame and its
// Content-Security-Policy, built in `./player/panels/panel-sandbox.ts`.

import { z } from "zod";
import type { CaptureTier, ReplayEventType } from "./schema.js";

/** Bump only for a breaking manifest change. A reader refuses any other value,
 *  so an old player never half-loads a panel written for a newer contract. */
export const PANEL_MANIFEST_VERSION = 1;

/** Ordered lowest to highest. Each tier is a superset of the one before it. */
export const PANEL_CAPTURE_TIERS = [
  "actions",
  "replay",
  "reexecutable",
] as const satisfies readonly CaptureTier[];

/** What a panel may ask of the player, derived from the built-in panels:
 *  - `list`: rows rendered into the panel's own container from `api.events`.
 *  - `details`: a pane showing the selected row in full.
 *  - `playhead-marker`: a mark on the row at the playhead, driven by `api.onSeek`.
 *  - `seek-on-select`: a row carrying `data-t` moves the playhead when clicked. */
export const PANEL_EXTENSION_POINTS = [
  "list",
  "details",
  "playhead-marker",
  "seek-on-select",
] as const;

/** Ids the player uses or has planned for its own panels. A panel with one of
 *  these ids would collide with a built-in tab and its CSS class. */
export const RESERVED_PANEL_IDS: ReadonlySet<string> = new Set([
  "network",
  "console",
  "ws",
  "coverage",
  "element",
]);

/** Size caps, in characters for text fields and UTF-8 bytes for content.
 *  - id 32: it becomes a CSS class and a data attribute.
 *  - title 40: it is a tab label next to the built-in tabs.
 *  - description 280: one or two sentences for a tooltip or a listing.
 *  - author 80: a name or an organisation, one line, shown in the confirmation.
 *  - 32 event types of 64 characters: the log defines about 25 types today.
 *  - script 256 KiB and style 64 KiB: the player inlines every panel into one
 *    HTML file and parses them all when the file opens. A panel near the cap is
 *    carrying a bundled framework, and several of them would multiply the size
 *    of every artifact a reviewer opens. */
export const PANEL_MANIFEST_LIMITS = {
  idMax: 32,
  titleMax: 40,
  versionMax: 32,
  descriptionMax: 280,
  authorMax: 80,
  eventTypesMax: 32,
  eventTypeMax: 64,
  scriptBytes: 256 * 1024,
  styleBytes: 64 * 1024,
} as const;

const ID_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;
const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9-]*\/[a-z0-9-]+$/;

/** Event types the log records only from the `replay` tier up. Every other type,
 *  including a plugin's own, is recorded from `actions`. */
const REPLAY_TIER_TYPES: ReadonlySet<string> = new Set<string>([
  "dom/rrweb",
  "net/request",
  "net/response",
  "net/failed",
  "ws/open",
  "ws/frame",
  "ws/close",
] satisfies ReplayEventType[]);

interface ContentRule {
  readonly pattern: RegExp;
  readonly what: string;
}

const OFFLINE = "the player runs offline and a panel gets no network access";

/** XML namespace names, which identify a vocabulary and are never fetched. A
 *  panel that draws SVG passes the first one to `createElementNS`. */
const NAMESPACE_URI = String.raw`www\.w3\.org\/(?:2000\/svg|1999\/xhtml|1999\/xlink|1998\/Math\/MathML)["'\x60]`;

/** Applied to every text field: title, description, script and style. */
const REFERENCE_RULES: readonly ContentRule[] = [
  {
    pattern: new RegExp(String.raw`\b(?:https?|wss?):\/\/(?!${NAMESPACE_URI})`, "i"),
    what: `holds a remote URL; ${OFFLINE}`,
  },
  {
    pattern: /(?:["'`]|url\(\s*)\/\/[^\s/*]/i,
    what: `holds a protocol-relative reference; ${OFFLINE}`,
  },
];

const SCRIPT_RULES: readonly ContentRule[] = [
  { pattern: /<\/script/i, what: "contains a closing script tag, which ends the inlined script" },
  { pattern: /\bfetch\s*\(/, what: `calls fetch(); ${OFFLINE}` },
  {
    pattern: /\bnew\s+(?:XMLHttpRequest|WebSocket|EventSource|RTCPeerConnection)\b/,
    what: `opens a network connection; ${OFFLINE}`,
  },
  {
    pattern: /\b(?:sendBeacon|importScripts)\s*\(/,
    what: `sends or loads over the network; ${OFFLINE}`,
  },
  {
    pattern: /\bnew\s+(?:Shared)?Worker\b/,
    what: "starts a worker, which loads a separate script",
  },
  {
    pattern: /\bimport\s*\(|^\s*import\b/m,
    what: "imports a module; content must be one embedded script",
  },
  {
    pattern:
      /\b(?:showOpenFilePicker|showSaveFilePicker|showDirectoryPicker|webkitRequestFileSystem|requestFileSystem)\b/,
    what: "reaches the filesystem; a panel reads only the event log the player holds",
  },
];

const STYLE_RULES: readonly ContentRule[] = [
  { pattern: /<\/style/i, what: "contains a closing style tag, which ends the inlined style" },
  { pattern: /@import\b/i, what: "uses @import; content must be one embedded stylesheet" },
  {
    pattern: /url\((?!\s*["']?(?:data:|#))/i,
    what: "references a file through url(); only data: and #fragment URLs are embedded",
  },
];

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Characters that change how text reads without showing: bidirectional
 *  controls and marks (U+061C, U+200E, U+200F, U+202A to U+202E, U+2066 to
 *  U+2069), the line and paragraph separators (U+2028, U+2029) and the byte
 *  order mark (U+FEFF). A title or an author name with one of them can display
 *  as something other than what it is. */
function hasInvisibleControl(text: string): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069) ||
      code === 0x2028 ||
      code === 0x2029 ||
      code === 0xfeff
    ) {
      return true;
    }
  }
  return false;
}

/** No C0/C1 control, DEL or invisible bidirectional control. Multiline fields
 *  may keep LF (0x0A) and HT (0x09). */
function hasControlChar(text: string, allowMultiline = false): boolean {
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (allowMultiline && (code === 0x09 || code === 0x0a)) continue;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return hasInvisibleControl(text);
}

function required(kind: string): { error: (iss: { input?: unknown }) => string } {
  return { error: (iss) => (iss.input === undefined ? "is required" : `must be ${kind}`) };
}

/** A text field checked against the reference rules, plus any extra rules. */
function scanned(base: z.ZodString, extra: readonly ContentRule[] = []): z.ZodString {
  const rules = [...REFERENCE_RULES, ...extra];
  return base.superRefine((text, ctx) => {
    for (const rule of rules) {
      if (rule.pattern.test(text)) ctx.addIssue({ code: "custom", message: rule.what });
    }
  });
}

function byteCapped(cap: number): z.ZodString {
  return z
    .string(required("a string"))
    .min(1, "must not be empty")
    .refine((text) => utf8Bytes(text) <= cap, `exceeds ${cap} bytes of UTF-8`);
}

function unique(items: readonly string[]): boolean {
  return new Set(items).size === items.length;
}

const L = PANEL_MANIFEST_LIMITS;

const dataSchema = z
  .strictObject(
    {
      eventTypes: z
        .array(
          z
            .string(required("a string"))
            .max(L.eventTypeMax, `must be at most ${L.eventTypeMax} characters`)
            .regex(EVENT_TYPE_PATTERN, "must look like `source/name`, for example `net/response`"),
          required("an array of event types"),
        )
        .min(1, "must name at least one event type")
        .max(L.eventTypesMax, `must name at most ${L.eventTypesMax} event types`)
        .refine(unique, "must not repeat an event type"),
      minTier: z.enum(PANEL_CAPTURE_TIERS, required(`one of ${PANEL_CAPTURE_TIERS.join(", ")}`)),
    },
    required("an object"),
  )
  .superRefine((data, ctx) => {
    if (data.minTier !== "actions") return;
    for (const type of data.eventTypes) {
      if (REPLAY_TIER_TYPES.has(type)) {
        ctx.addIssue({
          code: "custom",
          path: ["minTier"],
          message: `is "actions", but ${type} is recorded only from the "replay" tier up`,
        });
      }
    }
  });

const entrySchema = z.strictObject(
  {
    script: scanned(byteCapped(L.scriptBytes), SCRIPT_RULES),
    style: scanned(byteCapped(L.styleBytes), STYLE_RULES).optional(),
  },
  required("an object"),
);

export const panelManifestSchema = z.strictObject(
  {
    manifestVersion: z.literal(PANEL_MANIFEST_VERSION, {
      error: (iss) =>
        iss.input === undefined
          ? "is required"
          : `must be ${PANEL_MANIFEST_VERSION}; this browxai reads panel manifest version ${PANEL_MANIFEST_VERSION} only`,
    }),
    id: z
      .string(required("a string"))
      .regex(ID_PATTERN, "must be 2 to 32 characters of a-z, 0-9 and '-', starting with a letter")
      .refine((id) => !RESERVED_PANEL_IDS.has(id), "is reserved for a built-in panel"),
    title: scanned(
      z
        .string(required("a string"))
        .min(1, "must not be empty")
        .max(L.titleMax, `must be at most ${L.titleMax} characters`)
        .refine(
          (t) => !hasControlChar(t),
          "must be one line with no control or bidirectional characters",
        ),
    ),
    version: z
      .string(required("a string"))
      .max(L.versionMax, `must be at most ${L.versionMax} characters`)
      .regex(VERSION_PATTERN, "must be a semver version such as 1.0.0"),
    description: scanned(
      z
        .string()
        .max(L.descriptionMax, `must be at most ${L.descriptionMax} characters`)
        .refine(
          (d) => !hasControlChar(d, true),
          "must not contain control, bidirectional or invisible characters",
        ),
    ).optional(),
    // Shown to the reviewer in the confirmation before a panel runs. It is the
    // panel's own claim and nothing checks it.
    author: scanned(
      z
        .string(required("a string"))
        .min(1, "must not be empty")
        .max(L.authorMax, `must be at most ${L.authorMax} characters`)
        .refine(
          (a) => !hasControlChar(a),
          "must be one line with no control or bidirectional characters",
        ),
    ).optional(),
    data: dataSchema,
    extensionPoints: z
      .array(
        z.enum(PANEL_EXTENSION_POINTS, required(`one of ${PANEL_EXTENSION_POINTS.join(", ")}`)),
        required("an array"),
      )
      .min(1, "must name at least one extension point")
      .refine(unique, "must not repeat an extension point"),
    entry: entrySchema,
  },
  required("an object"),
);

export type PanelManifest = z.infer<typeof panelManifestSchema>;

export type PanelManifestResult =
  | { readonly ok: true; readonly manifest: PanelManifest }
  | { readonly ok: false; readonly errors: readonly string[] };

function where(path: readonly PropertyKey[]): string {
  let out = "";
  for (const key of path) {
    out += typeof key === "number" ? `[${key}]` : `${out === "" ? "" : "."}${String(key)}`;
  }
  return out === "" ? "manifest" : out;
}

function describeIssue(issue: z.core.$ZodIssue): string {
  if (issue.code === "unrecognized_keys") {
    const keys = issue.keys.map((k) => `"${k}"`).join(", ");
    return `${where(issue.path)}: unknown key ${keys}; only the documented fields are accepted`;
  }
  return `${where(issue.path)}: ${issue.message}`;
}

/** Validate a parsed JSON value as a panel manifest. Never throws. On failure,
 *  `errors` lists one line per problem, each starting with the field path. */
export function parsePanelManifest(input: unknown): PanelManifestResult {
  const result = panelManifestSchema.safeParse(input);
  if (result.success) return { ok: true, manifest: result.data };
  return { ok: false, errors: result.error.issues.map(describeIssue) };
}
