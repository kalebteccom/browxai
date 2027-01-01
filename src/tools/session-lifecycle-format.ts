// Pure formatting and pre-validation helpers for `session-lifecycle-tools.ts`.
// Split out so the tool registration module stays within the file-size and
// per-function line budgets.

import type { SessionEntry } from "../session/registry.js";
import type { TargetSubstrate } from "../page/target-substrate.js";
import {
  validateEngine,
  DesktopError,
  IMPLEMENTED_ENGINES,
  requirePlaywright,
  type EngineKind,
} from "../engine/index.js";
import type { FulfilScope } from "../page/fulfil-policy.js";
import { LaunchChannelRefusal } from "../session/chromium-launch-posture.js";
import { NativeVideoRefusalError } from "../page/video-types.js";
import { chromiumSandboxField } from "./chromium-sandbox-field.js";
import type { ToolResponse } from "./host.js";
import { jsonResult } from "./json-result.js";
import { buildOpenSessionVideoField } from "./video-tool-helpers.js";

/** Wrap a JSON-serialisable body as a tool text response. */
export function lifecycleJson(body: object): ToolResponse {
  return jsonResult(body);
}

/** Standard `ok:false` lifecycle envelope for an unknown throw. */
export function lifecycleError(err: unknown): ToolResponse {
  if (err instanceof NativeVideoRefusalError) {
    return lifecycleJson({
      ok: false,
      code: err.code,
      error: err.message,
      ...(err.hint ? { hint: err.hint } : {}),
    });
  }
  if (err instanceof DesktopError && err.detail) {
    return lifecycleJson({ ok: false, code: err.code, error: err.message, detail: err.detail });
  }
  const code = err instanceof LaunchChannelRefusal ? { code: err.code } : {};
  return lifecycleJson({
    ok: false,
    ...code,
    error: err instanceof Error ? err.message : String(err),
  });
}

/** Which state-seeding arguments an `open_session` call carries. */
export function seedsOf(
  storageState: unknown,
  authState: string | undefined,
  hars: string[] | undefined,
): {
  storageState: boolean;
  storageStatePath: boolean;
  authState: boolean;
  hars: boolean;
} {
  return {
    storageState: storageState !== undefined,
    storageStatePath: typeof storageState === "string",
    authState: authState !== undefined,
    hars: (hars?.length ?? 0) > 0,
  };
}

/** Optional `har` / `harsReplay` / `video` / `warnings` / `chromiumSandbox`
 *  fields of the `open_session` result envelope. */
export function buildOpenSessionResultFields(
  e: SessionEntry,
  hars: string[] | undefined,
  harsFulfils: FulfilScope,
): Record<string, unknown> {
  const harField = e.har.path
    ? {
        har: {
          path: e.har.path,
          mode: e.har.mode,
          content: e.har.content,
          nativeRecord: !!e.har.nativeRecord,
          finalizesOn: "stop_har" as const,
        },
      }
    : {};
  const replayed = e.mode === "attached" ? 0 : (hars?.length ?? 0);
  const replayField = replayed ? { harsReplay: replayed, fulfils: harsFulfils } : {};
  const openWarnings = [...(e.openWarnings ?? []), ...(e.session.desktop?.()?.openWarnings ?? [])];
  const warningsField = openWarnings.length > 0 ? { warnings: openWarnings } : {};
  return {
    ...harField,
    ...replayField,
    ...buildOpenSessionVideoField(e.video),
    ...warningsField,
    ...chromiumSandboxField(e),
  };
}

/** Best-effort URL read for a freshly opened session. */
export function openedUrlFor(target: TargetSubstrate): Promise<string> {
  return target.url().catch(() => "");
}

/** Validate the optional per-session `engine` at the handler boundary. */
export function resolveOpenSessionEngine(
  engine: string | undefined,
): { ok: true; engine: EngineKind | undefined } | { ok: false; response: ToolResponse } {
  if (engine === undefined) return { ok: true, engine: undefined };
  try {
    return { ok: true, engine: validateEngine(engine) };
  } catch (err) {
    return {
      ok: false,
      response: lifecycleJson({
        ok: false,
        code: "unknown-engine",
        engine,
        implementedEngines: IMPLEMENTED_ENGINES,
        error: err instanceof Error ? err.message : String(err),
      }),
    };
  }
}

/** Format one `list_sessions` row, reporting `alive` and `deadReason` without
 *  querying a dead session's page handle. */
export async function formatListSessionRow(
  e: SessionEntry,
  targetFor: (entry: SessionEntry) => TargetSubstrate,
): Promise<Record<string, unknown>> {
  const alive = !e.dead;
  let url: string | null = null;
  if (alive) {
    try {
      url = await targetFor(e)
        .url()
        .catch(() => null);
    } catch {
      url = null;
    }
  }
  let pages: number | null = null;
  if (alive) {
    try {
      pages = requirePlaywright(e.session).context.pages().length;
    } catch {
      pages = null;
    }
  }
  return {
    id: e.id,
    mode: e.mode,
    engine: e.session.engine,
    alive,
    ...(e.dead ? { deadReason: e.dead.reason } : {}),
    url,
    pages,
    openedAt: new Date(e.openedAt).toISOString(),
    ...chromiumSandboxField(e),
  };
}

/** Validate `close_sessions` selector arguments at the handler boundary. */
export function validateCloseSessionsArgs(
  prefix: string | undefined,
  all: boolean | undefined,
  idleMs: number | undefined,
): ToolResponse | null {
  if (prefix !== undefined && (typeof prefix !== "string" || prefix.length === 0)) {
    return jsonResult({
      ok: false,
      error:
        "close_sessions: `prefix` must be a non-empty string. Pass `all:true` to close every session.",
    });
  }
  if (
    idleMs !== undefined &&
    (typeof idleMs !== "number" ||
      !Number.isFinite(idleMs) ||
      !Number.isInteger(idleMs) ||
      idleMs <= 0)
  ) {
    return jsonResult({
      ok: false,
      error: "close_sessions: `idleMs` must be a positive integer.",
    });
  }
  if (prefix === undefined && idleMs === undefined && all !== true) {
    return jsonResult({
      ok: false,
      error:
        "close_sessions: pass `prefix`, `idleMs` and/or `all:true` to say which sessions to close.",
    });
  }
  return null;
}
