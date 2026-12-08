// Detects whether this Node process runs inside the signed macOS Browxai.app
// bundle. Kept in `src/util/` (a leaf with no `src/` imports) so tool handlers,
// engine adapters and CLI modules can emit app-aware hints without crossing
// layering boundaries or spawning a subprocess.

import { readFileSync } from "node:fs";

/** Bundle identifier of Browxai.app. */
export const BROWXAI_APP_BUNDLE_ID = "com.kalebtec.browxai";

export interface AppContextOptions {
  readonly platform?: NodeJS.Platform;
  /** The running node binary. Inside Browxai.app: `<app>/Contents/Resources/node/bin/node`. */
  readonly execPath?: string;
  /** Reads `Info.plist` as UTF-8 text. Tests pass a fake. */
  readonly readFile?: (path: string) => string;
}

const BUNDLE_ID_TAG = /<key>CFBundleIdentifier<\/key>\s*<string>([^<]+)<\/string>/;

/** True when `execPath` sits inside a macOS `.app` bundle whose `Info.plist`
 *  carries the Browxai bundle identifier. Never throws. */
export function isRunningInMacosApp(opts: AppContextOptions = {}): boolean {
  if ((opts.platform ?? process.platform) !== "darwin") return false;
  const execPath = opts.execPath ?? process.execPath;
  const bundle = /^(.*?\.app)\/Contents\//.exec(execPath)?.[1];
  if (!bundle) return false;
  try {
    const read = opts.readFile ?? ((p: string) => readFileSync(p, "utf8"));
    const plist = read(`${bundle}/Contents/Info.plist`);
    return BUNDLE_ID_TAG.exec(plist)?.[1]?.trim() === BROWXAI_APP_BUNDLE_ID;
  } catch {
    return false;
  }
}
