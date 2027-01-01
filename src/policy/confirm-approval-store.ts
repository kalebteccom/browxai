// Session- and workspace-scoped pre-approvals for confirmation hooks.
// Extracted from `src/policy/confirm.ts` to keep both modules concise.

import type { ConfirmHook } from "../util/capabilities.js";
import { log } from "../util/logging.js";

/**
 * session-scoped pre-approvals. The non-Claude verification path
 * surfaced that `__browx.confirm(true)` is operator-driven — a non-Claude MCP
 * client can't drive it from inside a blocked action call. This store lets
 * the client pre-approve confirm scopes for a TTL window. Each grant +
 * consume is logged for audit.
 *
 * Pre-approval is *not* an override; the confirm hook still runs, finds the
 * grant, and returns ok:true with `reason: "pre-approved"`. The human channel
 * is the fallback when no pre-approval covers the scope. The only writer is
 * `approve_actions`, behind the `self-approval` capability.
 */
export class ApprovalStore {
  /** Workspace grants (`approve_actions`, an operator `workspace` grant) cover
   *  every session of this process. Session grants cover one session id. The
   *  two never merge: a session grant is checked first and falls through to the
   *  workspace grant. Nothing is wider than the process's one workspace. */
  private grants = new Map<
    string,
    {
      scope: ConfirmHook;
      sessionId?: string;
      expiresAt: number;
      grantedAt: number;
      uses: number;
    }
  >();

  private static key(scope: ConfirmHook, sessionId?: string): string {
    return sessionId === undefined ? `w:${scope}` : `s:${scope}:${sessionId}`;
  }

  /** Grant a scope for `ttlSeconds`. Overwrites any prior grant for the same
   *  scope and session. With `sessionId` the grant covers that session only. */
  grant(scope: ConfirmHook, ttlSeconds: number, sessionId?: string): void {
    const ttl = Math.max(1, Math.floor(ttlSeconds));
    const expiresAt = Date.now() + ttl * 1000;
    this.grants.set(ApprovalStore.key(scope, sessionId), {
      scope,
      ...(sessionId !== undefined ? { sessionId } : {}),
      expiresAt,
      grantedAt: Date.now(),
      uses: 0,
    });
    log.info(
      `approve_actions: scope="${scope}"${sessionId !== undefined ? ` session="${sessionId}"` : ""} ttl=${ttl}s expires=${new Date(expiresAt).toISOString()}`,
    );
  }

  /** Revoke a previously-granted workspace scope. Returns true if a live grant existed. */
  revoke(scope: ConfirmHook): boolean {
    const had = this.grants.delete(ApprovalStore.key(scope));
    if (had) log.info(`approve_actions: revoked scope="${scope}"`);
    return had;
  }

  /** Drop every grant held by one session. Run when the session closes, so a
   *  later session that reuses the id does not inherit it. */
  revokeSession(sessionId: string): number {
    let n = 0;
    for (const [key, g] of this.grants) {
      if (g.sessionId !== sessionId) continue;
      this.grants.delete(key);
      n++;
    }
    return n;
  }

  /** Check (and consume) a grant. Returns true when an unexpired grant covers
   *  the scope for this session, or for the whole workspace — the call is counted
   *  toward audit. Returns false (and evicts the grant) when the grant has expired. */
  consume(scope: ConfirmHook, sessionId?: string): boolean {
    if (sessionId !== undefined && this.take(ApprovalStore.key(scope, sessionId), scope)) {
      return true;
    }
    return this.take(ApprovalStore.key(scope), scope);
  }

  private take(key: string, scope: ConfirmHook): boolean {
    const grant = this.grants.get(key);
    if (!grant) return false;
    if (Date.now() > grant.expiresAt) {
      this.grants.delete(key);
      log.info(`approve_actions: scope="${scope}" expired`);
      return false;
    }
    grant.uses++;
    return true;
  }

  /** Snapshot of live grants for audit / `list_approvals` style tooling. */
  list(): Array<{
    scope: ConfirmHook;
    sessionId?: string;
    grantedAt: number;
    expiresAt: number;
    uses: number;
    remainingMs: number;
  }> {
    const now = Date.now();
    const out: ReturnType<ApprovalStore["list"]> = [];
    for (const grant of this.grants.values()) {
      if (now > grant.expiresAt) continue;
      out.push({
        scope: grant.scope,
        ...(grant.sessionId !== undefined ? { sessionId: grant.sessionId } : {}),
        grantedAt: grant.grantedAt,
        expiresAt: grant.expiresAt,
        uses: grant.uses,
        remainingMs: grant.expiresAt - now,
      });
    }
    return out;
  }
}
