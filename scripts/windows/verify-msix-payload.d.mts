// Types for scripts/windows/verify-msix-payload.mjs, for TypeScript tests.

export const REQUIRED_STAGED_FILES: readonly string[];

export interface AuditOptions {
  readonly requirePlaceholderIdentity?: boolean;
}

export interface AuditResult {
  readonly ok: boolean;
  readonly errors: string[];
  readonly fileCount: number;
}

export interface VerifyResult {
  readonly ok: boolean;
  readonly errors: string[];
}

export function auditAppxManifestXml(xmlText: string, opts?: AuditOptions): string[];
export function auditStagedMsixTree(stageDir: string, opts?: AuditOptions): AuditResult;
export function generatePayloadManifest(stageDir: string): string;
export function verifyPayloadManifest(stageDir: string, manifestText: string): VerifyResult;
