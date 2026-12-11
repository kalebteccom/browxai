// Types for scripts/windows/verify-msix-payload.mjs, for TypeScript tests.

export const STAGED_DESKTOP_HELPER_REL_PATH: string;
export const REQUIRED_STAGED_FILES: readonly string[];
export const ALLOWED_STAGED_EXES: ReadonlySet<string>;
export const ALLOWED_STAGED_NODE_ADDONS: ReadonlySet<string>;
export const ALLOWED_EXTENSION_CATEGORIES: ReadonlySet<string>;

export interface XmlNode {
  readonly tag: string;
  readonly prefix: string;
  readonly localName: string;
  readonly ns: string;
  readonly attrs: Record<string, string>;
  readonly children: XmlNode[];
  readonly text: string;
}

export interface AuditOptions {
  readonly requirePlaceholderIdentity?: boolean;
  readonly releaseMode?: boolean;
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

export function parseXmlStrict(input: string): XmlNode;
export function auditAppxManifestXml(xmlText: string, opts?: AuditOptions): string[];
export function auditStagedMsixTree(stageDir: string, opts?: AuditOptions): AuditResult;
export function generatePayloadManifest(stageDir: string): string;
export function verifyPayloadManifest(stageDir: string, manifestText: string): VerifyResult;
