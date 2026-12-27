// Canonical D20 helper artifact pins (RFC 0016 section 6.4, D20; RFC 0027).
//
// Single source of truth shared by `src/engine/adapters/desktop/helper-pins.ts`
// and `src/util/windows-pipe-client.ts` so every Windows helper spawn and pipe
// verifier checks the exact same release SHA-256 + byte-length pin.
//
// Every slot stays `null` (failing closed) until a signed/attested helper
// release is published via `.github/workflows/helpers.yml` and pinned in a
// reviewed PR.

/** Supported downloadable helper targets (macOS ships inside Browxai.app). */
export type DesktopHelperTarget = "linux-x64" | "linux-arm64" | "win32-x64";

/** Authenticode signer pin for Windows desktop helper releases (RFC 0027 Slice HS2). */
export interface HelperPinSigner {
  readonly subject: string;
  readonly thumbprints: readonly string[];
  readonly requireTimestamp?: boolean;
}

export interface HelperPin {
  readonly version: string;
  readonly url: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly signer?: HelperPinSigner;
}

/**
 * Release artifact pins by `<platform>-<arch>`. All slots are `null` until a
 * signed/attested helper release is published (RFC 0027).
 */
export const HELPER_PINS: Readonly<Record<DesktopHelperTarget, HelperPin | null>> = {
  "linux-x64": null,
  "linux-arm64": null,
  "win32-x64": null,
};

/** Map Node `process.platform` + `process.arch` to a downloadable target slot. */
export function helperTargetFor(platform: string, arch: string): DesktopHelperTarget | undefined {
  const key = `${platform}-${arch}`;
  if (key === "linux-x64" || key === "linux-arm64" || key === "win32-x64") return key;
  return undefined;
}

/** Return the pinned release entry for `(platform, arch)`, or `null` when none is published. */
export function pinFor(
  platform: string,
  arch: string,
  table: Readonly<Record<DesktopHelperTarget, HelperPin | null>> = HELPER_PINS,
): HelperPin | null {
  const target = helperTargetFor(platform, arch);
  return target ? table[target] : null;
}
