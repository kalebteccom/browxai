// D20 helper installer and status probe (RFC 0016 D20).
//
// Downloads a pinned helper artifact over HTTPS only, enforces the pin's exact
// byte cap while hashing SHA-256 into a fresh empty temp directory, verifies
// the digest before anything lands, atomically renames the file to mode 0755,
// and never executes the binary at install time. Nothing is written on failure.

import { createHash } from "node:crypto";
import {
  chmodSync,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
} from "node:fs";
import { join } from "node:path";
import { renameSyncWithRetry, rmSyncWithRetry } from "../../../util/win32-fs.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import {
  helperPaths,
  inspectHelperDir,
  realHelperContext,
  resolveHelperDir,
  type HelperLayoutContext,
} from "./helper-layout.js";
import {
  assertSafeHelperOverride,
  assertValidPin,
  digestsEqual,
  hashFileSha256,
  HELPER_PATH_ENV,
  HELPER_PINS,
  helperTargetFor,
  pinFor,
  type DesktopHelperTarget,
  type HelperPin,
} from "./helper-pins.js";
import {
  verifyWindowsHelperAuthenticode,
  type WindowsAuthenticodeDeps,
} from "./helper-windows-authenticode.js";

/** Maximum time to wait for a pinned desktop helper download. */
export const HELPER_DOWNLOAD_TIMEOUT_MS = 120_000;

export type HelperFetcher = (url: string, init?: RequestInit) => Promise<Response>;

export interface InstallHelperDeps {
  ctx?: HelperLayoutContext;
  arch?: string;
  pins?: Readonly<Record<DesktopHelperTarget, HelperPin | null>>;
  fetcher?: HelperFetcher;
  windowsAuthenticode?: WindowsAuthenticodeDeps;
}

export interface InstallHelperResult {
  readonly target: DesktopHelperTarget;
  readonly version: string;
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface HelperStatusResult {
  readonly target: DesktopHelperTarget | null;
  readonly source: "override" | "installed" | "missing";
  readonly path: string | null;
  readonly pinned: boolean;
  readonly pinnedVersion: string | null;
  readonly digestState: "match" | "mismatch" | "unpinned" | "missing" | "override";
  readonly detail: string;
}

function ensureDir0700(dir: string, platform: NodeJS.Platform): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (platform !== "win32") chmodSync(dir, 0o700);
}

/**
 * Stream a Response body to `destFile` while computing SHA-256 and enforcing
 * an exact byte ceiling `maxBytes`. Throws immediately if the body grows past
 * `maxBytes`.
 */
async function streamAndHash(
  response: Response,
  destFile: string,
  maxBytes: number,
): Promise<{ sha256: string; bytes: number }> {
  if (!response.body) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperDigestMismatch,
      "helper download response had an empty body.",
    );
  }
  const reader = response.body.getReader();
  const hash = createHash("sha256");
  const out = createWriteStream(destFile, { mode: 0o600 });
  let writeError: Error | undefined;
  const trackError = (err: Error): void => {
    writeError ??= err;
  };
  out.on("error", trackError);
  let bytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (writeError) throw writeError;
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      bytes += chunk.length;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new DesktopError(
          DESKTOP_EXTRA_CODES.helperDigestMismatch,
          `helper download exceeded pinned byte size cap (${maxBytes} bytes).`,
        );
      }
      hash.update(chunk);
      await new Promise<void>((resolve, reject) => {
        out.write(chunk, (err) => (err ? reject(err) : resolve()));
      });
    }
    if (writeError) throw writeError;
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        out.off("finish", onFinish);
        reject(err);
      };
      const onFinish = (): void => {
        out.off("error", onError);
        resolve();
      };
      out.once("error", onError);
      out.once("finish", onFinish);
      out.end();
    });
    return { sha256: hash.digest("hex"), bytes };
  } catch (err) {
    await reader.cancel().catch(() => undefined);
    out.destroy();
    throw err;
  }
}

/**
 * Install the pinned desktop helper for the current platform and architecture.
 * Refuses with `desktop-helper-not-published` when no pin exists for this
 * target. Never executes the binary and leaves no file behind on failure.
 */
export async function installDesktopHelper(
  deps: InstallHelperDeps = {},
): Promise<InstallHelperResult> {
  const ctx = deps.ctx ?? realHelperContext();
  const arch = deps.arch ?? process.arch;
  const target = helperTargetFor(ctx.platform, arch);
  if (!target) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperNotPublished,
      ctx.platform === "darwin"
        ? "macOS ships its desktop helper inside Browxai.app, not via `browxai desktop helper install`."
        : `no downloadable desktop helper target exists for ${ctx.platform}-${arch}.`,
    );
  }

  const pin = pinFor(ctx.platform, arch, deps.pins ?? HELPER_PINS);
  if (!pin) {
    throw new DesktopError(
      DESKTOP_EXTRA_CODES.helperNotPublished,
      `no desktop helper release is published for ${target} yet. For development or CI, set ${HELPER_PATH_ENV} to a local helper binary.`,
    );
  }
  assertValidPin(pin);

  const resolved = resolveHelperDir(ctx);
  if ("error" in resolved) {
    throw new DesktopError(DESKTOP_EXTRA_CODES.helperUnsafePath, resolved.error);
  }
  const checked = inspectHelperDir(resolved.dir, ctx);
  if (!checked.ok) {
    throw new DesktopError(DESKTOP_EXTRA_CODES.helperUnsafePath, checked.reason);
  }

  const paths = helperPaths(resolved.dir, ctx.platform);
  const rootExistsBefore = existsSync(paths.root);
  ensureDir0700(paths.root, ctx.platform);
  ensureDir0700(paths.staging, ctx.platform);
  const stageDir = mkdtempSync(join(paths.staging, "stage-"));
  if (ctx.platform !== "win32") chmodSync(stageDir, 0o700);
  const stagedFile = join(stageDir, ctx.platform === "win32" ? "helper.exe" : "helper.bin");

  try {
    const fetcher = deps.fetcher ?? fetch;
    const response = await fetcher(pin.url, {
      signal: AbortSignal.timeout(HELPER_DOWNLOAD_TIMEOUT_MS),
    });
    if (response.url && !response.url.toLowerCase().startsWith("https://")) {
      await response.body?.cancel().catch(() => undefined);
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.helperInvalidPin,
        `helper download redirected to non-HTTPS URL "${response.url}".`,
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.helperDigestMismatch,
        `helper download returned HTTP ${response.status}.`,
      );
    }
    const { sha256, bytes } = await streamAndHash(response, stagedFile, pin.bytes);
    if (bytes !== pin.bytes || !digestsEqual(sha256, pin.sha256)) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.helperDigestMismatch,
        `downloaded helper failed verification (expected ${pin.sha256} / ${pin.bytes} bytes, got ${sha256} / ${bytes} bytes). Nothing was installed.`,
      );
    }

    if (ctx.platform === "win32" && pin.signer) {
      const sig = verifyWindowsHelperAuthenticode(
        stagedFile,
        pin.signer,
        { env: ctx.env, ...deps.windowsAuthenticode },
        "staged helper binary",
      );
      if (!sig.ok) {
        throw new DesktopError(DESKTOP_EXTRA_CODES.helperSignatureInvalid, sig.reason, {
          authenticodeCode: sig.code,
        });
      }
    }

    ensureDir0700(paths.bin, ctx.platform);
    if (ctx.platform !== "win32") chmodSync(stagedFile, 0o755);
    renameSyncWithRetry(stagedFile, paths.binary);
    return {
      target,
      version: pin.version,
      path: paths.binary,
      sha256,
      bytes,
    };
  } catch (err) {
    if (!rootExistsBefore) {
      rmSyncWithRetry(stageDir, { recursive: true, force: true });
    }
    throw err;
  } finally {
    rmSyncWithRetry(stageDir, { recursive: true, force: true });
  }
}

/** Report the desktop helper's install and digest state without executing it. */
export async function desktopHelperStatus(
  deps: Omit<InstallHelperDeps, "fetcher"> = {},
): Promise<HelperStatusResult> {
  const ctx = deps.ctx ?? realHelperContext();
  const arch = deps.arch ?? process.arch;
  const target = helperTargetFor(ctx.platform, arch) ?? null;
  const pin = pinFor(ctx.platform, arch, deps.pins ?? HELPER_PINS);

  const override = ctx.env[HELPER_PATH_ENV]?.trim();
  if (override) {
    try {
      const checkedPath = assertSafeHelperOverride(override, {
        platform: ctx.platform,
        uid: ctx.uid,
        env: ctx.env,
        windowsAcl: ctx.windowsAcl,
      });
      return {
        target,
        source: "override",
        path: checkedPath,
        pinned: pin !== null,
        pinnedVersion: pin?.version ?? null,
        digestState: "override",
        detail: `using ${HELPER_PATH_ENV} override at ${checkedPath} (digest pin skipped for local override).`,
      };
    } catch (err) {
      return {
        target,
        source: "missing",
        path: override,
        pinned: pin !== null,
        pinnedVersion: pin?.version ?? null,
        digestState: "missing",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  const resolved = resolveHelperDir(ctx);
  if ("error" in resolved) {
    return {
      target,
      source: "missing",
      path: null,
      pinned: pin !== null,
      pinnedVersion: pin?.version ?? null,
      digestState: "missing",
      detail: resolved.error,
    };
  }
  const paths = helperPaths(resolved.dir, ctx.platform);
  let exists = false;
  try {
    const st = lstatSync(paths.binary);
    exists = !st.isSymbolicLink() && st.isFile();
  } catch {
    exists = false;
  }
  if (!exists) {
    return {
      target,
      source: "missing",
      path: paths.binary,
      pinned: pin !== null,
      pinnedVersion: pin?.version ?? null,
      digestState: "missing",
      detail: pin
        ? `helper not installed at ${paths.binary}; run \`browxai desktop helper install\`.`
        : `no desktop helper release is published for ${target ?? `${ctx.platform}-${arch}`} yet; set ${HELPER_PATH_ENV} for local development or CI.`,
    };
  }

  if (!pin) {
    return {
      target,
      source: "installed",
      path: paths.binary,
      pinned: false,
      pinnedVersion: null,
      digestState: "unpinned",
      detail: `file present at ${paths.binary}, but no release pin is published for ${target ?? `${ctx.platform}-${arch}`}.`,
    };
  }

  const { sha256, bytes } = await hashFileSha256(paths.binary);
  const ok = bytes === pin.bytes && digestsEqual(sha256, pin.sha256);
  return {
    target,
    source: "installed",
    path: paths.binary,
    pinned: true,
    pinnedVersion: pin.version,
    digestState: ok ? "match" : "mismatch",
    detail: ok
      ? `installed helper at ${paths.binary} matches pin v${pin.version} (${sha256.slice(0, 12)}).`
      : `digest mismatch at ${paths.binary}: expected ${pin.sha256.slice(0, 12)}, got ${sha256.slice(0, 12)}.`,
  };
}
