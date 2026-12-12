// `browxai init` smoke test: start the server over stdio the way an MCP client
// would, open a headless incognito session on about:blank, take one snapshot,
// close. No network and no real profile: the child gets an empty temp workspace
// and a minimal environment, so no attach setting, engine choice or capability
// list from the user's shell reaches it.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parseEnvelope } from "../sdk/envelope.js";
import type { BrowxaiContentItem } from "../sdk/types.js";
import { DEFAULT_LANG, type Lang } from "../i18n/locale.js";
import { createTranslator } from "../i18n/translate.js";
import { getEnvValue } from "./init-windows.js";

export interface SmokeResult {
  ok: boolean;
  /** The line to print: `✓ first snapshot in N ms`, or `✗` and what to do next. */
  message: string;
}

export interface SmokeOptions {
  /** The built `cli.js` to start. */
  distCli: string;
  /** Per-call limit in ms. Opening a session includes launching the browser. */
  timeoutMs?: number;
  /** Browser channel for the session; unset launches the installed Google Chrome. */
  channel?: string;
  /** The language of the missing-install line. English when absent. */
  lang?: Lang;
  /** `--verbose`: name the missing `cli.js` by its path. */
  verbose?: boolean;
}

/** The channel the smoke session opens with: the caller's `BROWX_CHANNEL` when
 *  set, else `"chromium"` when no Google Chrome is installed (a session with no
 *  channel would be refused with `chrome-not-installed`), else none. `note` says
 *  why the bundled build was picked. */
export function smokeChannel(
  env: NodeJS.ProcessEnv,
  findChrome: () => string | undefined,
): { channel?: string; note?: string } {
  const set = env.BROWX_CHANNEL?.trim();
  if (set) return { channel: set };
  if (findChrome()) return {};
  return {
    channel: "chromium",
    note:
      "no Google Chrome found, so this check uses the bundled Chromium. Without Chrome, a session " +
      "with no channel is refused with chrome-not-installed: install Google Chrome, or add " +
      "BROWX_CHANNEL=chromium to the browxai entry's env.",
  };
}

const WINDOWS_SMOKE_EXTRA_ENV = ["ProgramFiles(x86)", "WINDIR", "COMSPEC", "TMP", "PATHEXT"];

/** Minimal child env for the `init` smoke server. On Windows, forwards extra
 *  system variables that the MCP SDK's default inherited set omits (so 32-bit
 *  Chrome under `Program Files (x86)` and system tools resolve cleanly). */
export function buildSmokeEnv(
  workspace: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const out: Record<string, string> = { BROWX_WORKSPACE: workspace, BROWX_HEADLESS: "1" };
  if (platform !== "win32") return out;
  for (const key of WINDOWS_SMOKE_EXTRA_ENV) {
    const value = getEnvValue(env, key, "win32");
    if (value !== undefined) out[key] = value;
  }
  return out;
}

const SESSION = "init-smoke";
const NEXT = "Run `browxai doctor` to see what is missing, or skip this check with --no-smoke.";

export async function runSmoke(opts: SmokeOptions): Promise<SmokeResult> {
  if (!existsSync(opts.distCli)) {
    const { t } = createTranslator(opts.lang ?? DEFAULT_LANG);
    const where = opts.verbose ? ` ${t("detail.install", { path: opts.distCli })}` : "";
    return {
      ok: false,
      message: `✗ ${t("doctor.install.incomplete.body")} ${t("doctor.fix.reinstall")}${where} ${NEXT}`,
    };
  }
  const timeout = opts.timeoutMs ?? 60_000;
  const workspace = mkdtempSync(join(tmpdir(), "browxai-smoke-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [opts.distCli],
    env: buildSmokeEnv(workspace),
    stderr: "pipe",
  });
  // Ctrl+C while the check runs: stop the server and remove the temp workspace.
  const offSignal = onInterrupt(() => {
    const pid = transport.pid;
    if (pid !== null) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* already gone */
      }
    }
    removeDir(workspace);
  });
  let stderrTail = "";
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-1500);
  });
  const client = new Client({ name: "browxai-init", version: "0" }, { capabilities: {} });

  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await client.callTool({ name, arguments: args }, undefined, { timeout });
    const parsed = parseEnvelope((res.content as BrowxaiContentItem[] | undefined) ?? []);
    const data = parsed.data as { ok?: boolean; error?: unknown; hint?: unknown } | undefined;
    const failed = res.isError === true || data?.ok === false;
    return { failed, why: failed ? describeFailure(data, parsed.content) : "" };
  };

  try {
    try {
      await client.connect(transport, { timeout });
    } catch (e) {
      return {
        ok: false,
        message: `✗ the server did not start (${firstLine(stderrTail) || errText(e)}). ${NEXT}`,
      };
    }
    const started = Date.now();
    const opened = await call("open_session", {
      session: SESSION,
      mode: "incognito",
      ...(opts.channel ? { channel: opts.channel } : {}),
    });
    if (opened.failed) {
      return {
        ok: false,
        message: `✗ could not open a browser session: ${opened.why} ${NEXT}`,
      };
    }
    try {
      const snap = await call("snapshot", { session: SESSION });
      if (snap.failed) {
        return { ok: false, message: `✗ the snapshot failed: ${snap.why} ${NEXT}` };
      }
      return { ok: true, message: `✓ first snapshot in ${Date.now() - started} ms` };
    } finally {
      await call("close_session", { session: SESSION }).catch(() => undefined);
    }
  } catch (e) {
    return { ok: false, message: `✗ ${errText(e)}. ${NEXT}` };
  } finally {
    offSignal();
    await client.close().catch(() => undefined);
    removeDir(workspace);
  }
}

export type InterruptSignal = "SIGINT" | "SIGTERM" | "SIGBREAK";

/** The part of `process` that `onInterrupt` uses, so a test can supply its own. */
export interface SignalHost {
  on(event: InterruptSignal, listener: (signal: NodeJS.Signals) => void): unknown;
  off(event: InterruptSignal, listener: (signal: NodeJS.Signals) => void): unknown;
  exit(code: number): void;
}

/** Run `cleanup` and exit on SIGINT, SIGTERM (and SIGBREAK on Windows) until the
 *  returned function is called. Exits 130 for SIGINT/SIGBREAK and 143 for SIGTERM. */
export function onInterrupt(
  cleanup: () => void,
  host: SignalHost = process,
  platform: NodeJS.Platform = process.platform,
): () => void {
  const signals: InterruptSignal[] =
    platform === "win32" ? ["SIGINT", "SIGTERM", "SIGBREAK"] : ["SIGINT", "SIGTERM"];
  const off = () => {
    for (const sig of signals) host.off(sig, handler);
  };
  const handler = (signal: NodeJS.Signals) => {
    off();
    try {
      cleanup();
    } finally {
      host.exit(signal === "SIGTERM" ? 143 : 130);
    }
  };
  for (const sig of signals) host.on(sig, handler);
  return off;
}

/** Remove a temp dir. A dir still held open (EBUSY or EPERM on Windows while the
 *  child exits) is left for the OS to clear. */
export function removeDir(dir: string, rm: typeof rmSync = rmSync): void {
  try {
    rm(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EBUSY" && code !== "EPERM" && code !== "ENOTEMPTY") throw e;
  }
}

function describeFailure(
  data: { error?: unknown; hint?: unknown } | undefined,
  content: ReadonlyArray<BrowxaiContentItem>,
): string {
  const parts = [data?.error, data?.hint].filter(
    (x): x is string => typeof x === "string" && x !== "",
  );
  if (parts.length) return parts.map((p) => firstLine(p).replace(/[.\s]+$/, "") + ".").join(" ");
  const text = content.find((c) => c.type === "text");
  return text && "text" in text ? firstLine(String(text.text)) : "no detail from the server.";
}

function firstLine(text: string): string {
  const line = text.split("\n").find((l) => l.trim() !== "") ?? "";
  return line.trim().slice(0, 300);
}

function errText(e: unknown): string {
  return firstLine(e instanceof Error ? e.message : String(e));
}
