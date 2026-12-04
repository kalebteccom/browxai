// The record `browxai chrome start` leaves in the workspace (`chrome.pid`,
// `chrome.profile`, `chrome.port`) and what it says about the Chrome now. A pid
// in the record is browxai's Chrome only when the process is alive and its
// command line reads as Chrome on the recorded profile directory: a pid is reused
// once its process exits. `status` also asks the debugging port, since a Chrome
// that is up without its port is no attach target.

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { looksLikeChrome, processCommandLine } from "./chrome-process.js";
import { probeCdp } from "./doctor-cdp.js";

export const PID_FILE = "chrome.pid";
/** Written next to `chrome.pid`: the profile directory `start` launched on. */
export const PROFILE_FILE = "chrome.profile";
/** Written next to `chrome.pid`: the debugging port `start` asked for. */
export const PORT_FILE = "chrome.port";
export const DEFAULT_PORT = 9222;

/** The process and network lookups the record check makes. Injectable for tests. */
export interface ChromeProbes {
  /** True when a process with this pid exists. */
  alive(pid: number): boolean;
  /** The pid's command line, or undefined when it cannot be read. */
  commandLine(pid: number): string | undefined;
  /** True when a DevTools endpoint answers `/json/version` on 127.0.0.1:port. */
  portAnswers(port: number): Promise<boolean>;
}

export const systemProbes: ChromeProbes = {
  alive: (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  },
  commandLine: (pid) => processCommandLine(pid),
  portAnswers: async (port) => (await probeCdp(`http://127.0.0.1:${port}`)).ok,
};

/** What the recorded pid is now. */
export type PidCheck =
  | { kind: "dead" }
  | { kind: "unreadable" }
  | { kind: "other"; commandLine: string }
  | { kind: "ours"; commandLine: string };

/** Whether `pid` is alive and reads as Chrome on `profileDir`. */
export function checkPid(
  pid: number,
  profileDir: string,
  probes: ChromeProbes,
  platform: NodeJS.Platform = process.platform,
): PidCheck {
  if (!probes.alive(pid)) return { kind: "dead" };
  const commandLine = probes.commandLine(pid);
  if (commandLine === undefined) return { kind: "unreadable" };
  return looksLikeChrome(commandLine, platform, profileDir)
    ? { kind: "ours", commandLine }
    : { kind: "other", commandLine };
}

/** The recorded pid, or 0 when the file holds no number. */
export function readPid(root: string): number {
  const n = Number(readFileSync(join(root, PID_FILE), "utf8").trim());
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** The port to probe: the one `start` recorded, else the command line's
 *  `--remote-debugging-port=`, else the default. */
export function recordedPort(root: string, commandLine?: string): number {
  const file = join(root, PORT_FILE);
  const fromFile = existsSync(file) ? Number(readFileSync(file, "utf8").trim()) : NaN;
  if (Number.isInteger(fromFile) && fromFile >= 1 && fromFile <= 65535) return fromFile;
  const flag = commandLine ? /--remote-debugging-port=(\d+)(?:\s|$)/.exec(commandLine) : null;
  const fromLine = flag ? Number(flag[1]) : NaN;
  return fromLine >= 1 && fromLine <= 65535 ? fromLine : DEFAULT_PORT;
}

/** Remove the record. */
export function clearRecord(root: string): void {
  for (const f of [PID_FILE, PROFILE_FILE, PORT_FILE]) rmSync(join(root, f), { force: true });
}

export interface StatusReport {
  /** 0 when browxai's Chrome is up with its port answering, else 1; 0 with no record. */
  code: number;
  text: string;
}

/** `browxai chrome status`: running only when the recorded pid is alive, reads
 *  as Chrome on `profileDir`, and the debugging port answers. A record whose pid
 *  is dead or belongs to another process is stale and is cleared; no signal is
 *  sent. A record for a Chrome that is alive without its port, or whose command
 *  line cannot be read, is kept for `stop` to judge. */
export async function chromeStatus(
  root: string,
  profileDir: string,
  probes: ChromeProbes,
  platform: NodeJS.Platform = process.platform,
): Promise<StatusReport> {
  if (!existsSync(join(root, PID_FILE)))
    return { code: 0, text: "no browxai chrome running (no chrome.pid in workspace)\n" };
  const pid = readPid(root);
  const check = pid ? checkPid(pid, profileDir, probes, platform) : ({ kind: "dead" } as const);
  if (check.kind === "dead" || check.kind === "other") {
    clearRecord(root);
    const why =
      check.kind === "dead"
        ? `pid ${pid || "(none)"} is no longer alive`
        : `pid ${pid} now belongs to another process, not a Chrome launched with --user-data-dir=${profileDir}`;
    return {
      code: 1,
      text: `browxai chrome not running: ${why}. The record in chrome.pid was stale and is cleared.\n`,
    };
  }
  const port = recordedPort(root, check.kind === "ours" ? check.commandLine : undefined);
  const answers = await probes.portAnswers(port);
  if (check.kind === "unreadable") {
    return answers
      ? {
          code: 0,
          text: `browxai chrome running (pid ${pid}, port ${port}). Its command line could not be read, so the process was not confirmed as browxai's Chrome.\n`,
        }
      : {
          code: 1,
          text: `browxai chrome not running: nothing answers on 127.0.0.1:${port}, and pid ${pid}'s command line could not be read. The record is kept. If pid ${pid} is not browxai's Chrome, delete chrome.pid in the workspace.\n`,
        };
  }
  if (!answers) {
    return {
      code: 1,
      text: `browxai chrome not running: pid ${pid} is browxai's Chrome, but nothing answers on 127.0.0.1:${port}. If it just started, check again in a moment. The record is kept so \`browxai chrome stop\` can stop it.\n`,
    };
  }
  return { code: 0, text: `browxai chrome running (pid ${pid}, port ${port})\n` };
}
