// Types for scripts/render-helper-pins-snippet.mjs, for TypeScript tests that import it.

export interface HelperArtifactInfo {
  readonly sha256: string;
  readonly bytes: number;
}

export interface RenderedHelperPinSigner {
  readonly subject: string;
  readonly thumbprints: readonly string[];
  readonly requireTimestamp: boolean;
}

export interface RenderedHelperPin {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly signer?: RenderedHelperPinSigner;
}

export interface UnsignedWin32ArchiveInfo {
  readonly filename: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface UnsignedWin32Info {
  readonly filename: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly archive: UnsignedWin32ArchiveInfo | null;
}

export interface HelperPinModel {
  readonly version: string;
  readonly baseUrl: string;
  readonly pins: {
    readonly "linux-x64": RenderedHelperPin | null;
    readonly "linux-arm64": RenderedHelperPin | null;
    readonly "win32-x64": RenderedHelperPin | null;
  };
  readonly unsignedWin32X64: UnsignedWin32Info | null;
}

export interface BuildHelperPinModelOptions {
  readonly version: string;
  readonly baseUrl: string;
  readonly linuxX64?: string;
  readonly linuxArm64?: string;
  readonly win32X64Unsigned?: string;
  readonly win32X64UnsignedArchive?: string;
  readonly win32X64UnsignedSha256?: string;
  readonly win32X64Signed?: string;
  readonly winSignerSubject?: string;
  readonly winSignerThumbprints?: readonly string[];
  readonly winRequireTimestamp?: boolean;
}

export const REQUIRED_BASE_URL_PREFIX: string;

export const HELPER_ASSET_NAMES: Readonly<{
  linuxX64: string;
  linuxArm64: string;
  win32X64Signed: string;
  win32X64Unsigned: string;
  win32X64UnsignedArchive: string;
}>;

export function validateVersion(version: string): string;
export function validateBaseUrl(baseUrl: string): string;
export function inspectHelperArtifact(
  filePath: string,
  kind: "elf" | "pe" | "pe-signed" | "zip",
): HelperArtifactInfo;
export function buildHelperPinModel(options: BuildHelperPinModelOptions): HelperPinModel;
export function renderHelperPinsSnippet(model: HelperPinModel): string;
export function renderReleasePinSection(model: HelperPinModel): string;
export function runCli(argv: readonly string[]): string;
