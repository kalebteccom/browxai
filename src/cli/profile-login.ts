// Dependency-injected launcher for `browxai profile login <name> [url]`.
// Pure guards and fail-closed lock inspection live in `profile-login-lock.ts`.

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import {
  assertValidProfileName,
  invalidNameRefusal,
  isValidProfileName,
  PROFILE_NAME_RULE,
} from "../util/profile-name.js";
import {
  assertSafeWorkspaceSegments,
  expandTilde,
  foldAsciiCase,
  getEnvValue,
} from "../util/win32-fs.js";
import { resolveWorkspace, type Workspace } from "../util/workspace.js";
import { taskkillPid } from "./chrome-process.js";
import {
  assertNoForbiddenLoginFlags,
  buildManualLoginArgs,
  errText,
  FORBIDDEN_MANUAL_LOGIN_FLAGS,
  formatLockRefusalMessage,
  hasControlChars,
  inspectProfileLock,
  isAbsoluteForPlatform,
  parseManualLoginUrl,
  pathOpsFor,
  safeText,
  safeUrlText,
  type BuildManualLoginArgsInput,
  type ManualLoginLockDeps,
  type ManualLoginLockStatus,
} from "./profile-login-lock.js";

export {
  assertNoForbiddenLoginFlags,
  buildManualLoginArgs,
  FORBIDDEN_MANUAL_LOGIN_FLAGS,
  formatLockRefusalMessage,
  inspectProfileLock,
  parseManualLoginUrl,
  type BuildManualLoginArgsInput,
  type ManualLoginLockDeps,
  type ManualLoginLockStatus,
};

const defaultStatSync = (p: string): { isFile(): boolean } => fs.statSync(p);
const defaultAccessSync = (p: string, mode: number): void => fs.accessSync(p, mode);
const defaultStdout = (text: string): void => void process.stdout.write(text);
const defaultStderr = (text: string): void => void process.stderr.write(text);

/** Candidate browser executables in lookup order: `BROWX_CHROME_PATH` (when
 *  set), Google Chrome (and Edge on Windows), then Chromium / Brave. Built with
 *  target-platform separators and deduplicated (case-insensitively on win32). */
export function manualLoginChromeCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string[] {
  const override = getEnvValue(env, "BROWX_CHROME_PATH", platform)?.trim();
  const list: string[] = override ? [override] : [];
  if (platform === "darwin") {
    list.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      posix.join(home, "Applications", "Google Chrome.app/Contents/MacOS/Google Chrome"),
      "/Applications/Chromium.app/Contents/MacOS/Chromium",
      posix.join(home, "Applications", "Chromium.app/Contents/MacOS/Chromium"),
      "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
      posix.join(home, "Applications", "Brave Browser.app/Contents/MacOS/Brave Browser"),
    );
  } else if (platform === "win32") {
    const roots = ["LOCALAPPDATA", "PROGRAMFILES", "PROGRAMFILES(X86)"]
      .map((key) => getEnvValue(env, key, "win32"))
      .filter((root): root is string => Boolean(root));
    for (const rel of [
      ["Google", "Chrome", "Application", "chrome.exe"],
      ["Microsoft", "Edge", "Application", "msedge.exe"],
      ["BraveSoftware", "Brave-Browser", "Application", "brave.exe"],
    ]) {
      for (const root of roots) list.push(win32.join(root, ...rel));
    }
  } else {
    list.push(
      "/opt/google/chrome/chrome",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/snap/bin/chromium",
      "/usr/bin/brave-browser",
      "/opt/brave.com/brave/brave-browser",
    );
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    const key = platform === "win32" ? foldAsciiCase(item) : item;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

export interface FindManualLoginChromeDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly statSync?: (path: string) => { isFile(): boolean };
  readonly accessSync?: (path: string, mode: number) => void;
}

export type ManualLoginChromeResult =
  { readonly ok: true; readonly path: string } | { readonly ok: false; readonly reason: string };

function checkBrowserExecutable(
  candidate: string,
  platform: NodeJS.Platform,
  stat: (p: string) => { isFile(): boolean },
  access: (p: string, mode: number) => void,
): string | undefined {
  if (!candidate || hasControlChars(candidate)) return "path is empty or contains control chars";
  if (!isAbsoluteForPlatform(candidate, platform)) {
    return platform === "win32"
      ? "path must be a drive-rooted absolute Windows path (not UNC or drive-relative)"
      : "path must be absolute";
  }
  try {
    if (!stat(candidate).isFile()) return "path is not a regular file";
  } catch {
    return "file does not exist or cannot be inspected";
  }
  if (platform === "win32") {
    return /\.exe$/i.test(candidate) ? undefined : "Windows browser path must end with .exe";
  }
  try {
    access(candidate, fs.constants.X_OK);
    return undefined;
  } catch {
    return "file is not executable";
  }
}

/** Locate a real installed browser for manual login. Fails closed when
 *  `BROWX_CHROME_PATH` is set to an invalid or unusable path. */
export function findManualLoginChrome(
  deps: FindManualLoginChromeDeps = {},
): ManualLoginChromeResult {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const stat = deps.statSync ?? defaultStatSync;
  const access = deps.accessSync ?? defaultAccessSync;
  const override = getEnvValue(env, "BROWX_CHROME_PATH", platform)?.trim();
  if (override) {
    const err = checkBrowserExecutable(override, platform, stat, access);
    if (err) {
      return {
        ok: false,
        reason: `BROWX_CHROME_PATH (${safeText(override)}) is unusable: ${err}. Fix or unset BROWX_CHROME_PATH, then run this command again.`,
      };
    }
    return { ok: true, path: override };
  }
  for (const candidate of manualLoginChromeCandidates(platform, env, deps.home ?? homedir())) {
    if (checkBrowserExecutable(candidate, platform, stat, access) === undefined) {
      return { ok: true, path: candidate };
    }
  }
  const browsers =
    platform === "win32"
      ? "Google Chrome, Microsoft Edge, or Brave"
      : "Google Chrome, Chromium, or Brave";
  return {
    ok: false,
    reason: `No installed ${browsers} browser was found. Install one (or set BROWX_CHROME_PATH to its absolute executable path), then run this command again.`,
  };
}

export function formatManualLoginStartMessage(
  name: string,
  profileDir: string,
  chromePath: string,
  platform: NodeJS.Platform,
  url?: string,
): string {
  const quit =
    platform === "darwin"
      ? "Cmd+Q"
      : platform === "win32"
        ? "Ctrl+Shift+Q (or Alt+F4 / close every window for this profile)"
        : "Ctrl+Q (or close every window for this profile)";
  const urlLine = url ? `  url:     ${url}\n` : "";
  return (
    `Opening real browser for manual sign-in on profile ${safeText(name)}.\n` +
    `  browser: ${chromePath}\n` +
    `  profile: ${profileDir}\n` +
    urlLine +
    "  flags:   no debug port, no automation flags, real OS keychain (no mock keychain)\n\n" +
    `Sign in and clear any prompts yourself. When finished, quit this browser completely with ${quit} ` +
    "so cookies flush to disk and the profile lock is released.\n"
  );
}

export function formatManualLoginExitMessage(
  name: string,
  profileDir: string,
  code: number | null,
  signal: NodeJS.Signals | null,
  postLock: ManualLoginLockStatus,
): string {
  if (code === 0 && !signal && !postLock.locked) {
    return (
      `Profile ${safeText(name)} closed cleanly and its lock is released.\n` +
      "Reuse it with:\n" +
      `  open_session({ mode: "persistent", profile: ${JSON.stringify(name)} })\n` +
      `  browxai chrome start --profile ${name}\n`
    );
  }
  const why = postLock.locked
    ? "the profile lock is still held"
    : signal
      ? `the browser stopped on signal ${signal}`
      : `the browser exited with code ${String(code)}`;
  return (
    `Manual login for profile ${safeText(name)} did not finish cleanly: ${why}. ` +
    `The profile directory (${safeText(profileDir)}) and any cookies already saved were kept. ` +
    `Quit any remaining browser window for this profile, then run \`browxai profile login ${name}\` again.\n`
  );
}

export interface ManualLoginChild {
  readonly pid?: number | undefined;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export interface ManualLoginInput {
  readonly name: string;
  readonly url?: string;
}

export interface SignalTarget {
  on(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  off(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
}

export interface ManualLoginDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly workspace?: Pick<Workspace, "root" | "sub" | "defaultProfile">;
  readonly findChrome?: () => ManualLoginChromeResult;
  readonly inspectLock?: (profileDir: string, workspaceRoot: string) => ManualLoginLockStatus;
  readonly spawn?: (
    cmd: string,
    args: readonly string[],
    opts: { detached: false; stdio: "ignore"; shell: false },
  ) => ManualLoginChild;
  readonly taskkill?: (pid: number, force: boolean) => boolean;
  readonly signals?: SignalTarget;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
}

const defaultSpawn = (
  cmd: string,
  args: readonly string[],
  opts: { detached: false; stdio: "ignore"; shell: false },
): ManualLoginChild => spawn(cmd, args, opts);

type ExitOutcome = { ok: true; code: number | null; signal: NodeJS.Signals | null } | { ok: false };

function resolveExpectedWorkspaceRoot(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
): string {
  const ops = pathOpsFor(platform);
  const raw = getEnvValue(env, "BROWX_WORKSPACE", platform)?.trim();
  return raw ? ops.resolve(expandTilde(raw, home, platform)) : ops.join(home, ".browxai");
}

function workspaceEnvFor(
  env: NodeJS.ProcessEnv,
  expectedRoot: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  if (platform === "win32") {
    for (const key of Object.keys(copy)) {
      if (key.toLowerCase() === "browx_workspace") delete copy[key];
    }
  }
  copy.BROWX_WORKSPACE = expectedRoot;
  return copy;
}

function expectedProfilePath(root: string, name: string, platform: NodeJS.Platform): string {
  assertValidProfileName("profile", name, platform);
  const ops = pathOpsFor(platform);
  const profilesDir = ops.join(root, "profiles");
  const dir = ops.resolve(profilesDir, name);
  if (dir === profilesDir || ops.dirname(dir) !== profilesDir) {
    throw new Error(invalidNameRefusal("profile", name));
  }
  assertSafeWorkspaceSegments(profilesDir, dir, "profile login", platform);
  return dir;
}

function waitForExit(
  child: ManualLoginChild,
  chromePath: string,
  profileDir: string,
  platform: NodeJS.Platform,
  deps: ManualLoginDeps,
): Promise<ExitOutcome> {
  const signals: SignalTarget = deps.signals ?? process;
  const writeErr = deps.stderr ?? defaultStderr;
  const killEnv = deps.env ?? process.env;
  const killWin32 =
    deps.taskkill ??
    ((pid: number, force: boolean): boolean => taskkillPid(pid, force, { env: killEnv }));
  return new Promise((resolve) => {
    let settled = false;
    let asked = false;
    const finish = (result: ExitOutcome): void => {
      if (settled) return;
      settled = true;
      signals.off("SIGINT", onInt);
      signals.off("SIGTERM", onTerm);
      resolve(result);
    };
    const requestClose = (sig: NodeJS.Signals): void => {
      if (settled) return;
      if (asked) {
        writeErr(
          `Stopped waiting for ${chromePath}; it may still be running on ${safeText(profileDir)}. ` +
            "Quit it completely before reopening this profile in browxai.\n",
        );
        finish({ ok: false });
        return;
      }
      asked = true;
      writeErr(`Received ${sig}; asking the browser to close so cookies flush to disk.\n`);
      try {
        if (platform === "win32") {
          if (child.pid !== undefined) killWin32(child.pid, false);
        } else {
          child.kill("SIGTERM");
        }
      } catch {
        // Browser may already be exiting; wait for `close` / `error`.
      }
    };
    const onInt = (): void => requestClose("SIGINT");
    const onTerm = (): void => requestClose("SIGTERM");
    signals.on("SIGINT", onInt);
    signals.on("SIGTERM", onTerm);
    child.on("error", (err: Error) => {
      if (!settled) {
        writeErr(
          `Could not start ${chromePath}: ${err.message}. No browser state was written to ${safeText(profileDir)}.\n`,
        );
      }
      finish({ ok: false });
    });
    child.on("close", (code: number | null, signal: NodeJS.Signals | null) =>
      finish({ ok: true, code, signal }),
    );
  });
}

/** Run `browxai profile login <name> [url]`. Returns CLI exit code (0, 1, or 2). */
export async function runManualLogin(
  input: ManualLoginInput,
  deps: ManualLoginDeps = {},
): Promise<number> {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const writeOut = deps.stdout ?? defaultStdout;
  const writeErr = deps.stderr ?? defaultStderr;
  const fail = (msg: string, code = 1): number => {
    writeErr(msg);
    return code;
  };
  if (!isValidProfileName(input.name, platform)) {
    return fail(`Invalid profile name ${safeText(input.name)}: ${PROFILE_NAME_RULE}.\n`, 2);
  }
  const url = input.url === undefined ? undefined : parseManualLoginUrl(input.url);
  if (input.url !== undefined && !url) {
    return fail(
      `Invalid URL ${safeUrlText(input.url)}: expected an http:// or https:// URL without embedded credentials, whitespace padding, or control characters.\n`,
      2,
    );
  }
  const found = (deps.findChrome ?? (() => findManualLoginChrome({ platform, env, home })))();
  if (!found.ok) return fail(`${found.reason}\n`);

  const expectedRoot = deps.workspace?.root ?? resolveExpectedWorkspaceRoot(env, platform, home);
  let preProfileDir: string;
  let args: string[];
  try {
    preProfileDir = expectedProfilePath(expectedRoot, input.name, platform);
    args = buildManualLoginArgs({ profileDir: preProfileDir, url, platform });
  } catch (err) {
    return fail(`${errText(err)}\n`, 2);
  }
  const checkLock = deps.inspectLock ?? ((d, r) => inspectProfileLock(d, r, { platform }));
  const initialLock = checkLock(preProfileDir, expectedRoot);
  if (initialLock.locked) {
    return fail(formatLockRefusalMessage(input.name, preProfileDir, initialLock));
  }

  const ops = pathOpsFor(platform);
  let workspaceRoot = expectedRoot;
  let profileDir = preProfileDir;
  let child: ManualLoginChild;
  try {
    const workspace =
      deps.workspace ??
      resolveWorkspace(workspaceEnvFor(env, expectedRoot, platform), { platform, home });
    workspaceRoot = workspace.root;
    profileDir = workspace.sub(ops.join("profiles", input.name));
    if (ops.resolve(profileDir) !== ops.resolve(preProfileDir)) {
      const actualLock = checkLock(profileDir, workspaceRoot);
      if (actualLock.locked) {
        return fail(formatLockRefusalMessage(input.name, profileDir, actualLock));
      }
      args = buildManualLoginArgs({ profileDir, url, platform });
    }
    child = (deps.spawn ?? defaultSpawn)(found.path, args, {
      detached: false,
      stdio: "ignore",
      shell: false,
    });
  } catch (err) {
    return fail(
      `Could not start ${found.path}: ${errText(err)}. No browser state was written to ${safeText(profileDir)}.\n`,
    );
  }
  if (child.pid !== undefined) {
    writeOut(formatManualLoginStartMessage(input.name, profileDir, found.path, platform, url));
  }
  const exit = await waitForExit(child, found.path, profileDir, platform, deps);
  if (!exit.ok) return 1;
  const postLock = checkLock(profileDir, workspaceRoot);
  const ok = exit.code === 0 && !exit.signal && !postLock.locked;
  (ok ? writeOut : writeErr)(
    formatManualLoginExitMessage(input.name, profileDir, exit.code, exit.signal, postLock),
  );
  return ok ? 0 : 1;
}
