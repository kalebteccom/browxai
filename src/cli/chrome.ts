// `browxai chrome start|login|stop|status` — own the Chrome lifecycle for BYOB and
// for human sign-in.
//
// `start` launches the operator's installed Google Chrome with
// `--remote-debugging-port=9222` on the workspace's default profile (or
// `profiles/<name>` with `--profile`) and writes the PID to
// `$BROWX_WORKSPACE/chrome.pid`, with the profile in `chrome.profile` and the
// port in `chrome.port`. `login` launches the same Chrome on the same
// profile with NO debug port, so a person can clear a bot-protection challenge
// and sign in with nothing attached; the cookies stay in the profile. `stop`
// reads the PID file, confirms the process is Chrome running on the profile
// directory `start` recorded in `chrome.profile`, SIGTERMs it and cleans up.
// `status` reports running only when that pid is alive, reads as that Chrome,
// and the debugging port answers; a dead or reused pid is a stale record and is
// cleared (chrome-record.ts).
// Stdout is fine — this is a CLI subcommand.
//
// The `start` Chrome is the *BYOB target* an adopter would `BROWX_ATTACH_CDP=…`
// against. browxai itself does NOT attach to it from `chrome start` — start the
// MCP server separately (the `browxai-attached` MCP entry) once Chrome is up.
// A profile is open in one Chrome at a time: both launchers refuse a profile that
// is already held unless `--force` is given.

import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveWorkspace } from "../util/workspace.js";
import { capabilitiesAssignment } from "../util/capabilities.js";
import { profileLockHolder, resolveProfileDir } from "../session/profile-guard.js";
import {
  buildLoginArgs,
  buildStartArgs,
  findInstalledChrome,
  parseHttpUrl,
} from "./chrome-launch.js";
import { portInUse } from "./chrome-port.js";
import { canForceKillChrome, processCommandLine, taskkillPid } from "./chrome-process.js";
import {
  checkPid,
  chromeStatus,
  clearRecord,
  DEFAULT_PORT,
  PID_FILE,
  PORT_FILE,
  PROFILE_FILE,
  readPid,
  systemProbes,
} from "./chrome-record.js";
import { isValidProfileName, PROFILE_NAME_RULE } from "../util/profile-name.js";

/** The profile directory `stop` expects the PID to be running on: the one
 *  `start` recorded, or the workspace default for a `chrome.pid` an earlier
 *  release wrote without it. */
function expectedProfileDir(root: string): string {
  const file = join(root, PROFILE_FILE);
  const recorded = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  return recorded || resolveProfileDir(resolveWorkspace(), undefined);
}

/** The flags each subcommand takes: `value` flags read the next argument. */
const FLAGS: Record<string, { value: readonly string[]; bare: readonly string[] }> = {
  start: {
    value: ["--port", "--profile"],
    bare: ["--force", "--insecure", "--disable-background-throttling"],
  },
  login: { value: ["--url", "--profile"], bare: ["--force"] },
  stop: { value: [], bare: [] },
  status: { value: [], bare: [] },
};

/** The first argument the subcommand does not take, or undefined. A value flag
 *  with its value missing is left to the subcommand's own check. */
export function unknownChromeArg(sub: string, opts: readonly string[]): string | undefined {
  const spec = FLAGS[sub];
  if (!spec) return undefined;
  for (let i = 0; i < opts.length; i++) {
    const a = opts[i]!;
    if (spec.value.includes(a)) {
      const next = opts[i + 1];
      if (next !== undefined && !next.startsWith("--")) i++;
      continue;
    }
    if (!spec.bare.includes(a)) return a;
  }
  return undefined;
}

export async function runChrome(args: string[]): Promise<number> {
  const sub = args[0];
  const unknown = sub === undefined ? undefined : unknownChromeArg(sub, args.slice(1));
  if (unknown !== undefined) {
    process.stderr.write(`browxai chrome ${sub}: unknown argument "${unknown}"\n`);
    return chromeUsage();
  }
  if (sub === "start") return startChrome(args.slice(1));
  if (sub === "login") return loginChrome(args.slice(1));
  if (sub === "stop") return stopChrome();
  if (sub === "status") return statusChrome();
  return chromeUsage();
}

/** Printed to stdout for `--help` (exit 0, from `cli.ts`) and to stderr when
 *  the arguments are wrong (exit 2). */
export const CHROME_USAGE =
  "usage: browxai chrome <start|login|stop|status> [flags]\n" +
  "  start   [--port N] [--profile NAME] [--force] [--insecure]\n" +
  "          [--disable-background-throttling]\n" +
  "  login   [--url URL] [--profile NAME] [--force]\n" +
  "  stop\n" +
  "  status\n";

function chromeUsage(): number {
  process.stderr.write(CHROME_USAGE);
  return 2;
}

/** The installed Chrome and the target profile directory, or a printed refusal.
 *  Shared by `start` and `login`: both need Chrome installed, a valid `--profile`
 *  and a profile no other Chrome holds. */
function resolveLaunchTarget(
  opts: string[],
): { chromePath: string; profileDir: string } | undefined {
  const profile = parseFlagStr(opts, "--profile");
  if (opts.includes("--profile") && (profile === undefined || !isValidProfileName(profile))) {
    process.stderr.write(`invalid --profile "${profile ?? ""}": ${PROFILE_NAME_RULE}\n`);
    return undefined;
  }
  const chromePath = findInstalledChrome();
  if (!chromePath) {
    process.stderr.write(
      "no installed Google Chrome found. Install Chrome, then run this again. browxai's bundled Chromium is not used here: bot-protected sites treat it as automation.\n",
    );
    return undefined;
  }
  const profileDir = resolveProfileDir(resolveWorkspace(), profile);
  const lock = profileLockHolder(profileDir);
  if (lock && !opts.includes("--force")) {
    const who = lock.pid ? `Chrome pid ${lock.pid}` : "a Chrome";
    process.stderr.write(
      `profile ${profileDir} is already open in ${who}. A profile can be open in one Chrome at a time: quit that Chrome (or \`browxai chrome stop\`, or close the browxai session on it), pass --profile NAME for a different one, or --force to launch anyway.\n`,
    );
    return undefined;
  }
  return { chromePath, profileDir };
}

async function startChrome(opts: string[]): Promise<number> {
  const port = parsePort(opts);
  if (port === undefined) {
    const raw = opts[opts.indexOf("--port") + 1] ?? "";
    process.stderr.write(`invalid --port "${raw}": expected a whole number from 1 to 65535\n`);
    return 2;
  }
  const insecure = opts.includes("--insecure"); // opt-in security-lowered (BYOB recipe's `--disable-web-security`)
  const noBackgroundThrottling = opts.includes("--disable-background-throttling");
  const root = resolveWorkspace().root;
  const pidFile = join(root, PID_FILE);

  if (existsSync(pidFile)) {
    // A dead pid, or one another process now holds, is a stale record. A pid
    // whose command line cannot be read may still be that Chrome, so it stays.
    const oldPid = readPid(root);
    const old = oldPid ? checkPid(oldPid, expectedProfileDir(root), systemProbes) : undefined;
    if (old?.kind === "ours" || old?.kind === "unreadable") {
      process.stderr.write(
        `a browxai Chrome is already running (pid ${oldPid}). Run \`browxai chrome stop\` first, or \`browxai chrome status\` to check it.\n`,
      );
      return 1;
    }
    clearRecord(root);
  }

  const target = resolveLaunchTarget(opts);
  if (!target) return 1;
  const { chromePath, profileDir } = target;
  if (await portInUse(port)) {
    process.stderr.write(
      `port ${port} is already in use, so Chrome was not started: it could not serve the debugging protocol there. Quit whatever is listening on it, or pass --port N for a free port.\n`,
    );
    return 1;
  }
  const args = buildStartArgs({ port, profileDir, insecure, noBackgroundThrottling });
  if (insecure) {
    process.stdout.write(
      "warning: --insecure launches Chrome with --disable-web-security, which turns off the same-origin policy for the whole browser session. Use it only against test or dev sites.\n",
    );
  }
  if (noBackgroundThrottling) {
    process.stdout.write(
      "background-tab throttling disabled: timers, animation frames and renderer priority keep running when a tab is in the background. Leave the flag off if you need to reproduce a bug that only shows up with throttling.\n",
    );
  }
  const child = spawn(chromePath, args, { detached: true, stdio: "ignore" });
  child.unref();
  if (!child.pid) {
    process.stderr.write(
      `could not start Chrome at ${chromePath}. Check that the file is executable, or run \`browxai doctor\`.\n`,
    );
    return 1;
  }
  writeFileSync(pidFile, String(child.pid), "utf8");
  writeFileSync(join(root, PROFILE_FILE), profileDir, "utf8");
  writeFileSync(join(root, PORT_FILE), String(port), "utf8");
  process.stdout.write(
    `browxai chrome started\n  pid:     ${child.pid}\n  port:    ${port}\n  profile: ${profileDir}\n  attach:  BROWX_ATTACH_CDP=http://127.0.0.1:${port}\n  caps:    ${capabilitiesAssignment("byob-attach")}\n\nTo attach, put the attach and caps lines in the env of a browxai MCP entry. \`browxai init <dir>\` writes one as \`browxai-attached\`.\nStop with: browxai chrome stop\n`,
  );
  return 0;
}

/** Launch Chrome on the profile with no debug port, for a person to use. */
function loginChrome(opts: string[]): Promise<number> {
  const rawUrl = parseFlagStr(opts, "--url");
  const url = rawUrl === undefined ? undefined : parseHttpUrl(rawUrl);
  if (opts.includes("--url") && !url) {
    process.stderr.write(`invalid --url "${rawUrl ?? ""}": expected an http(s) URL\n`);
    return Promise.resolve(2);
  }
  const target = resolveLaunchTarget(opts);
  if (!target) return Promise.resolve(1);
  const { chromePath, profileDir } = target;
  const child = spawn(chromePath, buildLoginArgs({ profileDir, url }), {
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  if (!child.pid) {
    process.stderr.write(
      `could not start Chrome at ${chromePath}. Check that the file is executable, or run \`browxai doctor\`.\n`,
    );
    return Promise.resolve(1);
  }
  process.stdout.write(
    `browxai chrome login: Chrome opened on the profile with no debug port and nothing attached.\n  pid:     ${child.pid}\n  profile: ${profileDir}\n\nClear the challenge and sign in by hand. Then QUIT this Chrome completely (Cmd+Q / Ctrl+Q / close every window) so the cookies are written and the profile is released. After that, browxai sessions on this profile reuse them.\n`,
  );
  return Promise.resolve(0);
}

export interface TerminateChromeDeps {
  readonly platform?: NodeJS.Platform;
  readonly alive?: (pid: number) => boolean;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly taskkill?: (pid: number, force: boolean) => boolean;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly stderr?: (text: string) => void;
}

/**
 * Gracefully stop a verified browxai Chrome process and escalate only if it
 * outlives the grace window and still reads as that Chrome. On Windows, uses
 * `taskkill.exe /PID <pid>` (graceful `WM_CLOSE`) before escalating to
 * `taskkill.exe /F /T /PID <pid>` so Chrome flushes cookies and releases its
 * profile `lockfile`.
 */
export async function terminateChromeProcess(
  pid: number,
  isOurChrome: () => boolean,
  deps: TerminateChromeDeps = {},
): Promise<void> {
  const platform = deps.platform ?? process.platform;
  const alive = deps.alive ?? ((p: number) => systemProbes.alive(p));
  const kill = deps.kill ?? ((p: number, sig: NodeJS.Signals) => process.kill(p, sig));
  const taskkill = deps.taskkill ?? ((p: number, force: boolean) => taskkillPid(p, force));
  const wait = deps.sleep ?? sleep;
  const writeErr = deps.stderr ?? ((text: string) => void process.stderr.write(text));

  if (platform === "win32") {
    taskkill(pid, false);
    // Poll briefly up to 2s so clean Chrome exits return promptly without hard killing.
    for (let waited = 0; waited < 2000; waited += 100) {
      if (!alive(pid)) return;
      await wait(100);
    }
    if (alive(pid)) {
      if (isOurChrome()) {
        // A failed forced taskkill leaves time for the PID to change owner, so
        // check it once more before the last-resort kill.
        if (!taskkill(pid, true) && isOurChrome()) kill(pid, "SIGKILL");
      } else {
        writeErr(
          `pid ${pid} could not be verified as that Chrome after graceful close; not forcing termination.\n`,
        );
      }
    }
    return;
  }

  kill(pid, "SIGTERM");
  // Poll up to 5s so it can flush cookies and release its profile. If it is
  // still alive, SIGKILL, after checking again that the PID still belongs to
  // that Chrome: it may have exited in the meantime and its number been handed
  // to another process.
  for (let waited = 0; waited < 5000; waited += 100) {
    if (!alive(pid)) return;
    await wait(100);
  }
  if (alive(pid)) {
    if (isOurChrome()) kill(pid, "SIGKILL");
    else
      writeErr(`pid ${pid} no longer reads as that Chrome after SIGTERM; not sending SIGKILL.\n`);
  }
}

/**
 * Why `browxai chrome stop` must not signal a process with `commandLine`, or
 * undefined when it may. The process must be Chrome launched with
 * `--user-data-dir=<profileDir>`. On Windows a bare `chrome.exe` from the
 * `tasklist` fallback carries no arguments, so the profile cannot be checked
 * and even the graceful close is refused.
 */
export function chromeStopRefusal(
  commandLine: string | undefined,
  platform: NodeJS.Platform,
  profileDir: string,
): string | undefined {
  if (commandLine === undefined) return "its command line could not be read";
  if (canForceKillChrome(commandLine, platform, profileDir)) return undefined;
  return `its command line is not a Chrome launched with --user-data-dir=${profileDir}`;
}

async function stopChrome(): Promise<number> {
  const ws = resolveWorkspace();
  const pidFile = join(ws.root, PID_FILE);
  if (!existsSync(pidFile)) {
    process.stdout.write("no browxai chrome running (no chrome.pid in workspace)\n");
    return 0;
  }
  const pid = Number(readFileSync(pidFile, "utf8").trim());
  if (!pid || !systemProbes.alive(pid)) {
    clearRecord(ws.root);
    process.stdout.write(`browxai chrome (pid ${pid}) no longer running; cleaned up pid file\n`);
    return 0;
  }
  // chrome.pid is a plain file in the workspace. Signal the PID only when the
  // process behind it is Chrome on this workspace's profile directory.
  const profileDir = expectedProfileDir(ws.root);
  const isOurChrome = (): boolean =>
    chromeStopRefusal(processCommandLine(pid), process.platform, profileDir) === undefined;
  const seen = chromeStopRefusal(processCommandLine(pid), process.platform, profileDir);
  if (seen !== undefined) {
    process.stderr.write(
      `not stopping pid ${pid} from ${pidFile}: ${seen}.\n` +
        `If browxai's Chrome is still open, quit it by hand. Then delete ${pidFile}.\n`,
    );
    return 1;
  }
  try {
    await terminateChromeProcess(pid, isOurChrome);
    clearRecord(ws.root);
    process.stdout.write(`browxai chrome (pid ${pid}) stopped\n`);
    return 0;
  } catch (e) {
    process.stderr.write(
      `could not stop Chrome (pid ${pid}): ${e instanceof Error ? e.message : String(e)}. Quit it by hand, then delete chrome.pid in the workspace.\n`,
    );
    return 1;
  }
}

async function statusChrome(): Promise<number> {
  const root = resolveWorkspace().root;
  const report = await chromeStatus(root, expectedProfileDir(root), systemProbes);
  process.stdout.write(report.text);
  return report.code;
}

/** The `--port` value, `DEFAULT_PORT` when the flag is absent, or undefined when
 *  the value is missing, non-numeric or outside 1 to 65535. */
function parsePort(args: string[]): number | undefined {
  const i = args.indexOf("--port");
  if (i < 0) return DEFAULT_PORT;
  const raw = args[i + 1];
  if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
  const port = Number(raw);
  return port >= 1 && port <= 65535 ? port : undefined;
}

function parseFlagStr(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  if (i < 0) return undefined;
  const v = args[i + 1];
  return v && !v.startsWith("--") ? v : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
