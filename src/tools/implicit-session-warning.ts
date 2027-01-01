import { DEFAULT_SESSION_ID } from "../session/registry.js";
import { log } from "../util/logging.js";
import type { ToolResponse } from "./host.js";

/** Concise warning attached and logged when a tool implicitly creates a
 *  non-default session id instead of calling `open_session` first. */
export function implicitSessionWarningMessage(sessionId: string): string {
  return `session "${sessionId}" did not exist and was created fresh`;
}

/** Log a concise warning when `entryFor` lazily creates a non-default session id. */
export function noteImplicitSession(sessionId: string, existedBefore: boolean): void {
  if (!existedBefore && sessionId !== DEFAULT_SESSION_ID) {
    log.warn(implicitSessionWarningMessage(sessionId), { session: sessionId });
  }
}

/** Return the non-default session id this call is about to create lazily, or
 *  undefined when the call targets `default`, does not track sessions, or the
 *  session already exists. */
export function pendingImplicitSessionId(
  tracksSession: boolean,
  args: unknown,
  registry: { has?: (id: string) => boolean },
): string | undefined {
  if (!tracksSession || typeof registry.has !== "function") return undefined;
  const raw =
    typeof args === "object" && args !== null ? (args as { session?: unknown }).session : undefined;
  if (typeof raw !== "string" || raw.length === 0 || raw === DEFAULT_SESSION_ID) return undefined;
  return registry.has(raw) ? undefined : raw;
}

/** Append a warning string to a JSON-object tool response without moving any
 *  trailing `tokensEstimate` key. Plain-text responses are returned unchanged. */
export function attachToolWarning(res: ToolResponse, warning: string): ToolResponse {
  const first = res.content[0];
  if (!first || first.type !== "text") return res;
  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch {
    return res;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return res;
  const obj = parsed as Record<string, unknown>;
  const existing = Array.isArray(obj.warnings) ? (obj.warnings as unknown[]) : [];
  if (existing.includes(warning)) return res;
  const warnings = [...existing, warning];
  let next: Record<string, unknown>;
  if (Object.hasOwn(obj, "tokensEstimate")) {
    const { tokensEstimate, ...rest } = obj;
    next = { ...rest, warnings, tokensEstimate };
  } else {
    next = { ...obj, warnings };
  }
  const content = [
    { type: "text" as const, text: JSON.stringify(next, null, 2) },
    ...res.content.slice(1),
  ];
  return { ...res, content };
}

/** Attach the implicit-session warning when a tracked non-default session id
 *  did not exist before the handler ran and now exists in the registry. */
export function maybeAttachImplicitWarning(
  res: ToolResponse,
  implicitId: string | undefined,
  registry: { has?: (id: string) => boolean },
): ToolResponse {
  if (!implicitId || typeof registry.has !== "function" || !registry.has(implicitId)) return res;
  return attachToolWarning(res, implicitSessionWarningMessage(implicitId));
}
