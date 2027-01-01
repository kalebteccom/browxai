// Capture-time redaction for the replay log (RFC 0007 "Privacy"). Every event
// passes through here before it reaches the artifact writer, and an HTTP body
// and a WS frame payload take the SAME code path — a stream that echoes the
// auth blob the client sent is the same disclosure as the POST that sent it.
//
// Two mechanisms, deliberately distinguishable in the artifact:
//   - Registered secrets are masked to their `<NAME>` alias by the one masking
//     implementation in the codebase, `SecretRegistry.applyMaskDeep`. The alias
//     IS the "something was here" record, and reusing the single chokepoint is
//     what the threat model rests on — a second implementation would be a
//     second thing to keep correct.
//   - Header rules and body-path rules replace the value with a `Redacted`
//     marker. The key stays, so a reviewer can tell "nothing was there" from
//     "something was taken out".

import { capFramePayload } from "../util/frame-cap.js";
import { redactKnownSecretsDeep } from "../util/secret-patterns.js";
import type { SecretRegistry } from "../util/secrets.js";
import { DEFAULT_DROPPED_HEADERS, isSensitiveHeader } from "../util/sensitive-headers.js";
import type { MaybeRedacted, Redacted, ReplayEvent } from "./schema.js";

export { DEFAULT_DROPPED_HEADERS };

/** Body-path token that matches the body itself — `bodyPaths: ["$"]` drops
 *  every body and frame payload wholesale. */
export const ROOT_PATH = "$";

/** Bodies and frame payloads above this size are not parsed. With path rules set
 *  they are replaced by the body-rule marker, since no rule can be checked
 *  against them. Mirrors the network slice's own parse ceiling. */
export const MAX_BODY_BYTES_TO_PARSE = 256_000;

const MAX_PATH_DEPTH = 16;

export interface RedactionConfig {
  /** Header names, case-insensitive. Replaces `DEFAULT_DROPPED_HEADERS` when
   *  supplied — spread it to extend rather than replace. */
  headers?: readonly string[];
  /** Dot-separated JSON paths into a body / frame payload. `*` matches any key
   *  or array index; `"$"` matches the whole body. */
  bodyPaths?: readonly string[];
  secrets?: SecretRegistry | null;
}

export function redactedMarker(reason: Redacted["reason"]): Redacted {
  return { redacted: true, reason };
}

export class Redactor {
  private readonly dropHeaders: ReadonlySet<string> | null;
  private readonly paths: readonly string[][];
  private readonly dropWholeBody: boolean;
  private readonly secrets: SecretRegistry | null;

  constructor(cfg: RedactionConfig = {}) {
    this.dropHeaders =
      cfg.headers !== undefined ? new Set(cfg.headers.map((h) => h.toLowerCase())) : null;
    const paths = cfg.bodyPaths ?? [];
    this.dropWholeBody = paths.includes(ROOT_PATH);
    this.paths = paths.filter((p) => p !== ROOT_PATH).map((p) => p.split("."));
    this.secrets = cfg.secrets ?? null;
  }

  /** Registered-secret and built-in token masking. Runs `SecretRegistry`'s
   *  `applyMaskDeep` first so registered `<NAME>` aliases win over generic
   *  placeholders, then applies `redactKnownSecretsDeep` for unregistered
   *  high-confidence tokens. Both walks use an explicit heap stack with a
   *  `WeakMap` cycle guard so arbitrarily nested inputs (such as rrweb DOM
   *  streams) mask cleanly without overflowing the call stack. */
  mask<T>(value: T): T {
    const afterSession = this.secrets ? this.secrets.applyMaskDeep(value) : value;
    return redactKnownSecretsDeep(afterSession);
  }

  /** Whether the registry holds a value right now. Read at the end of a
   *  recording, where an empty registry means there is nothing to mask again. */
  get hasSecrets(): boolean {
    return this.secrets !== null && this.secrets.size() > 0;
  }

  headers(
    h: Readonly<Record<string, string>> | undefined,
  ): Record<string, MaybeRedacted<string>> | undefined {
    if (!h) return undefined;
    const out: Record<string, MaybeRedacted<string>> = {};
    for (const [k, v] of Object.entries(h)) {
      if (k === "__proto__") continue;
      const drop = this.dropHeaders ? this.dropHeaders.has(k.toLowerCase()) : isSensitiveHeader(k);
      out[k] = drop ? redactedMarker("header") : this.mask(v);
    }
    return out;
  }

  /** An HTTP body or a WS/SSE frame payload — one rule for both tiers. */
  payload(raw: string): MaybeRedacted<string>;
  payload(raw: string | undefined): MaybeRedacted<string> | undefined;
  payload(raw: string | undefined): MaybeRedacted<string> | undefined {
    if (raw === undefined) return undefined;
    if (this.dropWholeBody) return redactedMarker("body-rule");
    if (this.paths.length > 0 && raw.length > MAX_BODY_BYTES_TO_PARSE) {
      return redactedMarker("body-rule");
    }
    const masked = this.mask(raw);
    if (this.paths.length === 0) return masked;
    const parsed = parseJson(masked);
    if (parsed === undefined) return masked;
    return JSON.stringify(this.applyPaths(parsed));
  }

  /** A WS/SSE frame payload cut to `max` characters. Path rules read the whole
   *  payload, so they run before the cut. */
  frame(raw: string, max: number): { payload: MaybeRedacted<string>; truncated?: boolean } {
    const hasRules = this.dropWholeBody || this.paths.length > 0;
    const ruled = hasRules ? this.payload(raw) : raw;
    if (typeof ruled !== "string") return { payload: ruled };
    return capFramePayload(ruled, max, (s) => this.mask(s));
  }

  private applyPaths(value: unknown): unknown {
    let out = value;
    for (const segs of this.paths) out = redactAt(out, segs, 0);
    return out;
  }
}

/** Mask an assembled event. Called on every source adapter's output, so a
 *  registered secret cannot reach the log through a field no adapter knows
 *  about — the pass-through extras included. */
export function redactEvent<P>(ev: ReplayEvent<P>, redact: Redactor): ReplayEvent<P> {
  return { ...ev, payload: redact.mask(ev.payload) };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text, (key: string, value: unknown): unknown =>
      key === "__proto__" ? undefined : value,
    ) as unknown;
  } catch {
    return undefined;
  }
}

function redactAt(value: unknown, segs: readonly string[], i: number): unknown {
  if (i >= segs.length || i > MAX_PATH_DEPTH) return value;
  if (value === null || typeof value !== "object") return value;
  const seg = segs[i]!;
  const last = i === segs.length - 1;
  const step = (v: unknown): unknown =>
    last ? redactedMarker("body-rule") : redactAt(v, segs, i + 1);
  if (Array.isArray(value)) {
    const arr: unknown[] = value;
    return arr.map((el, idx) => (seg === "*" || seg === String(idx) ? step(el) : el));
  }
  const out: Record<string, unknown> = { ...(value as Record<string, unknown>) };
  for (const k of Object.keys(out)) {
    if (seg === "*" || seg === k) out[k] = step(out[k]);
  }
  return out;
}
