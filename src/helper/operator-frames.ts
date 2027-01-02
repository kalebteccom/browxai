// Request frames for the operator channel: what each prompt becomes on the wire,
// how it is cut to fit, and how a page prompt is told apart from a repeat of it.
// Pure, so the cuts are unit-testable without a socket.

import { createHash } from "node:crypto";
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";
import type { ConfirmHook } from "../util/capabilities.js";
import {
  OPERATOR_PROTOCOL_VERSION,
  type AnswerRules,
  type HumanKind,
} from "./operator-protocol.js";

/** What a request asks. Strings here are agent- or page-sourced and are listed
 *  as `untrusted` on the wire. */
export type OperatorPrompt =
  | {
      kind: "approval";
      /** The confirm scope or policy name (`navigate_off_allowlist`, `permission`, ...). */
      scope: string;
      tool: string;
      summary: string;
      /** Set when an approve may carry a grant: the confirm scope it would extend. */
      grantable?: ConfirmHook;
      /** The app the prompt is about. For `native_desktop_app` it is the OS's
       *  allowlist form, from the operator's own allowlist. For
       *  `native_device_app` it is the bundle id or package name the engine
       *  resolved, kept only when it has that shape (`deviceAppLabel`), so no
       *  free text reaches it. Either way the frame carries it as its own
       *  field, not as untrusted. */
      app?: string;
      /** The app's built-in high-reach category (`terminal`, `browser`, ...),
       *  from browxai's own table. Trusted like `app`. */
      category?: string;
      /** True when a `native_desktop_app` prompt may offer "Always allow"
       *  (RFC 0025 section 3.6). Only emitted on the wire when true. */
      rememberable?: boolean;
      /** Expiry window in days for a high-reach "Always allow" (after P8). */
      expiryDays?: number;
      /** True when the desktop session enables web page reading for this app
       *  (`BROWX_DESKTOP_AX_TREE_APPS`, RFC 0025 section 5.1). Only emitted when true. */
      axTree?: boolean;
      /** True when background Accessibility input is active (RFC 0025 section 5.1).
       *  Only emitted when true. */
      backgroundAx?: boolean;
    }
  | {
      kind: "human";
      humanKind: HumanKind;
      prompt: string;
      choices?: string[];
      /** `input` only: the answer is a secret, so the app shows a masked field.
       *  The frame carries `secret: true` only when set; absent means false. */
      secret?: boolean;
    };

export interface OperatorAsk {
  session: string;
  /** How long the request may stay unanswered before it is denied. */
  timeoutMs: number;
  /** The session's secret masker, applied to every string that leaves. */
  mask: <T>(value: T) => T;
  prompt: OperatorPrompt;
}

/** Who a request is for. A page can raise `page` prompts as fast as it likes, an
 *  agent can raise `human` ones, and every other approval is `hook`, whether or
 *  not it offers a grant. Each class has its own share of the pending cap, so one
 *  cannot starve another. */
export type PromptClass = "hook" | "human" | "page";

/** Pending requests: 32 in all, split so the three classes cannot crowd each
 *  other out (12 + 12 + 8), and bounded per session within a class. */
export const MAX_PENDING = 32;
export const CLASS_LIMIT: Record<PromptClass, number> = { hook: 12, human: 12, page: 8 };
export const SESSION_LIMIT: Record<PromptClass, number> = { hook: 8, human: 8, page: 4 };

/** Field caps, in characters. With 32 choices and the worst JSON escaping
 *  (six bytes a character) the biggest frame stays near 40 KiB, under the
 *  64 KiB the receiver accepts. A frame over the limit is refused as well. */
const MAX_SUMMARY_CHARS = 1_000;
const MAX_PROMPT_CHARS = 2_000;
export const MAX_CHOICES = 32;
const MAX_CHOICE_CHARS = 100;
const MAX_NAME_CHARS = 128;
/** A Windows `path:` identity can be a long path. */
const MAX_APP_CHARS = 512;

/** Half of a UTF-16 pair on its own. With the `u` flag a whole pair never matches. */
const LONE_SURROGATE = /\p{Surrogate}/gu;

export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = Math.max(0, max - 1);
  if (end > 0) {
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

export function requestFrame(
  id: string,
  ask: OperatorAsk,
  createdAt: number,
): { frame: Record<string, unknown>; rules: AnswerRules } {
  // Anything cut or dropped is reported, so the card can say the text is partial.
  let truncated = false;
  let omittedChoices = 0;
  const shorten = (v: string, max: number): string => {
    if (v.length > max) truncated = true;
    // A lone surrogate has no UTF-8 form, and a strict JSON reader refuses it.
    return cut(v.replace(LONE_SURROGATE, "\ufffd"), max);
  };
  // URL strip and secret mask first, then the length cap on what is left.
  const clean = (v: string, max: number): string => shorten(ask.mask(sanitizeUrlsInText(v)), max);
  const timeoutMs = Number.isFinite(ask.timeoutMs) && ask.timeoutMs > 0 ? ask.timeoutMs : 0;
  const base = {
    v: OPERATOR_PROTOCOL_VERSION,
    type: "request",
    id,
    session: shorten(ask.session, MAX_NAME_CHARS),
    createdAt,
    expiresAt: createdAt + timeoutMs,
  };
  const p = ask.prompt;
  const flags = (): Record<string, unknown> => ({
    ...(truncated ? { truncated: true } : {}),
    ...(omittedChoices > 0 ? { omittedChoices } : {}),
  });
  if (p.kind === "approval") {
    const answers = ["approve", "deny"] as const;
    const frame = {
      ...base,
      kind: "approval",
      scope: shorten(p.scope, MAX_NAME_CHARS),
      tool: shorten(p.tool, MAX_NAME_CHARS),
      summary: clean(p.summary, MAX_SUMMARY_CHARS),
      ...(p.app ? { app: shorten(ask.mask(p.app), MAX_APP_CHARS) } : {}),
      ...(p.category ? { category: shorten(p.category, MAX_NAME_CHARS) } : {}),
      ...(p.rememberable === true ? { rememberable: true } : {}),
      ...(p.rememberable === true &&
      typeof p.expiryDays === "number" &&
      Number.isFinite(p.expiryDays) &&
      p.expiryDays > 0
        ? { expiryDays: p.expiryDays }
        : {}),
      ...(p.axTree === true ? { axTree: true } : {}),
      ...(p.backgroundAx === true ? { backgroundAx: true } : {}),
      untrusted: ["summary", "session"],
      answers,
      ...(p.grantable ? { grantScopes: ["session", "workspace"] } : {}),
    };
    return {
      frame: { ...frame, ...flags() },
      rules: {
        answers,
        ...(p.grantable ? { grantable: p.grantable } : {}),
        ...(p.rememberable === true ? { rememberable: true } : {}),
      },
    };
  }
  const answers = ["done", "abort"] as const;
  omittedChoices = Math.max(0, (p.choices?.length ?? 0) - MAX_CHOICES);
  const choices = p.choices?.slice(0, MAX_CHOICES).map((c) => clean(c, MAX_CHOICE_CHARS));
  const frame = {
    ...base,
    kind: "human",
    humanKind: p.humanKind,
    prompt: clean(p.prompt, MAX_PROMPT_CHARS),
    ...(choices ? { choices } : {}),
    ...(p.humanKind === "input" && p.secret === true ? { secret: true } : {}),
    untrusted: choices ? ["prompt", "choices", "session"] : ["prompt", "session"],
    answers,
  };
  return {
    frame: { ...frame, ...flags() },
    rules: { answers, humanKind: p.humanKind, choiceCount: choices?.length ?? 0 },
  };
}

/** The approval scopes a page raises, built in `operator-prompts.ts`. */
const PAGE_SCOPES: ReadonlySet<string> = new Set(["permission", "notification"]);

export const classOf = (p: OperatorPrompt): PromptClass =>
  p.kind === "human" ? "human" : PAGE_SCOPES.has(p.scope) ? "page" : "hook";

/** What a page prompt is, for collapsing repeats. Hooks and human prompts are
 *  never collapsed: each is a distinct decision. Hashes the un-truncated
 *  identity values when `ask` is supplied so prompts sharing a long prefix
 *  never collide. */
export function dedupeKey(
  cls: PromptClass,
  frame: Record<string, unknown>,
  ask?: OperatorAsk,
): string | null {
  if (cls !== "page") return null;
  const parts =
    ask && ask.prompt.kind === "approval"
      ? [
          ask.session,
          ask.prompt.scope,
          ask.prompt.tool,
          ask.mask(sanitizeUrlsInText(ask.prompt.summary)),
        ]
      : [frame.session, frame.scope, frame.tool, frame.summary];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
