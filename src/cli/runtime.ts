// `browxai runtime <verb>`: manage a runtime directory that keeps browxai
// releases side by side under one launcher path. See
// docs/rfcs/0015-runtime-updates.md. Exit codes follow the shell route: 0 ok,
// 1 a failed check or an internal error, 2 usage or a refused context, 3 the
// npm registry could not be reached.

import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { realSystem } from "./init-clients.js";
import { linuxTarballInstall, linuxTarballRuntimeMessage } from "./linux-tarball.js";
import { runningAppBundle } from "./macos-app.js";
import { parseRuntimeArgs, RUNTIME_USAGE, type RuntimeArgs } from "./runtime-args.js";
import { systemAgent, type AgentPort } from "./runtime-agent.js";
import { autoUpdateFlow, systemBootTime, type AutoClock } from "./runtime-auto.js";
import { runProgram } from "./runtime-exec.js";
import { collectGarbage, renderGc, systemProcessLister, type ProcessLister } from "./runtime-gc.js";
import { installFlow, updateFlow, type FlowDeps } from "./runtime-install.js";
import { appendJournal } from "./runtime-journal.js";
import {
  inspectRuntime,
  realContext,
  resolveRuntimeDir,
  runtimePaths,
  type RuntimeContext,
  type RuntimePaths,
} from "./runtime-layout.js";
import { runConfig } from "./runtime-config.js";
import { runNotes, type NotesDeps } from "./runtime-notes.js";
import { readSettingsFile, resolveChannel, type Channel } from "./runtime-settings.js";
import { PACKAGE_VERSION } from "../util/version.js";
import { rollback } from "./runtime-rollback.js";
import { renderStatus, runtimeStatus } from "./runtime-status.js";
import { readState } from "./runtime-store.js";
import { uninstall } from "./runtime-uninstall.js";

export { RUNTIME_USAGE } from "./runtime-args.js";

/** Seams a test can replace. */
export interface RuntimeDeps extends Partial<Omit<FlowDeps, "env" | "list" | "agent">> {
  ctx?: RuntimeContext;
  list?: ProcessLister;
  /** The background job. Tests pass a fake: the real one loads launchd or systemd units. */
  agent?: AgentPort;
  /** The clock and boot time `update --auto` reads. */
  clock?: Partial<AutoClock>;
  /** The Browxai app this process runs from, or undefined outside it. */
  appBundle?: () => string | undefined;
  /** The real path of the `cli.js` this process runs. */
  selfCli?: string;
  /** The browxai version this process runs, for `notes`. */
  version?: string;
  /** This build's own Upgrading notes, for `notes` when `current` ships none. */
  ownNotes?: NotesDeps["ownTable"];
  out?: (text: string) => void;
  err?: (text: string) => void;
}

interface Io {
  out: (text: string) => void;
  err: (text: string) => void;
}

const APP_MESSAGE =
  "browxai runtime: this browxai is the signed Browxai app, which updates through Homebrew: brew upgrade --cask browxai\n";

export async function runRuntime(args: readonly string[], deps: RuntimeDeps = {}): Promise<number> {
  const io: Io = {
    out: deps.out ?? ((t) => process.stdout.write(t)),
    err: deps.err ?? ((t) => process.stderr.write(t)),
  };
  const parsed = parseRuntimeArgs(args);
  if (!parsed) {
    io.err(RUNTIME_USAGE);
    return 2;
  }
  // The signed app runs only its own sealed code and updates through Homebrew.
  if ((deps.appBundle ?? runningAppBundle)() !== undefined) {
    io.err(APP_MESSAGE);
    return 2;
  }
  const ctx = deps.ctx ?? realContext();
  // A Linux release tarball install (RFC 0026) updates by re-running install.sh.
  // Its bundled node ships no npm, so the runtime verbs have nothing to work with
  // unless BROWX_RUNTIME_NODE names a node that does.
  if (!ctx.env.BROWX_RUNTIME_NODE?.trim()) {
    const tarball = linuxTarballInstall({ env: ctx.env, selfCli: deps.selfCli ?? selfCliPath() });
    if (tarball) {
      io.err(linuxTarballRuntimeMessage(tarball));
      return 2;
    }
  }
  if (ctx.platform === "win32" && (parsed.verb === "install" || parsed.verb === "update")) {
    return refuse(
      io,
      "the managed runtime launcher and background updates are not supported on Windows. " +
        "Install with npm and see guides/windows.md for Windows setup.",
    );
  }
  const dir = resolveRuntimeDir(ctx, parsed.verb === "install" ? parsed.dir : undefined);
  if ("error" in dir) return refuse(io, dir.error);
  const checked = inspectRuntime(dir.dir, ctx, parsed.verb !== "status");
  if (!checked.ok) return refuse(io, checked.reason);
  const paths = runtimePaths(dir.dir);
  const run = deps.run ?? runProgram;
  const list = deps.list ?? systemProcessLister(run, ctx.platform);
  const agent =
    deps.agent ??
    systemAgent({ platform: ctx.platform, home: ctx.home, uid: ctx.uid, env: ctx.env, run });
  if (parsed.verb === "status") {
    const status = await runtimeStatus(paths, checked.found, {
      env: ctx.env,
      list,
      selfCli: deps.selfCli ?? selfCliPath(),
      agentInstalled: () => agent.installed(),
    });
    io.out(parsed.json ? JSON.stringify(status, null, 2) + "\n" : renderStatus(status));
    return 0;
  }
  const flow: Flow = {
    ...deps,
    home: ctx.home,
    env: ctx.env,
    run,
    list,
    execPath: deps.execPath ?? process.execPath,
    system: deps.system ?? realSystem(),
    agent,
    clock: {
      now: deps.clock?.now ?? deps.now ?? Date.now,
      random: deps.clock?.random ?? deps.random ?? Math.random,
      bootTime: deps.clock?.bootTime ?? systemBootTime(run, ctx.platform),
    },
  };
  flow.now = flow.clock.now;
  flow.random = flow.clock.random;
  if (parsed.verb === "install") return install(paths, parsed, flow, io);
  if (checked.found.kind !== "managed") {
    return refuse(io, `no browxai runtime at ${dir.dir}. Run: browxai runtime install`);
  }
  return managedVerb(paths, parsed, flow, io);
}

/** What a verb needs once the runtime directory passed its checks. */
type Flow = FlowDeps & { clock: AutoClock; home: string } & Pick<
    RuntimeDeps,
    "version" | "ownNotes"
  >;

function managedVerb(
  paths: RuntimePaths,
  parsed: RuntimeArgs,
  flow: Flow,
  io: Io,
): Promise<number> | number {
  if (parsed.verb === "config") return runConfig(paths, parsed.change, flow.env, io);
  if (parsed.verb === "notes") {
    return runNotes(paths, parsed.version, {
      version: flow.version ?? PACKAGE_VERSION,
      ...(flow.ownNotes ? { ownTable: flow.ownNotes } : {}),
      out: io.out,
    });
  }
  if (parsed.verb === "rollback") return rollback(paths, parsed.to, io, flow.clock.now);
  if (parsed.verb === "gc") return gc(paths, flow.list, io);
  if (parsed.verb === "uninstall") {
    return uninstall(
      paths,
      { yes: parsed.yes, keepVersions: parsed.keepVersions },
      {
        list: flow.list,
        home: flow.home,
        ...(flow.agent ? { agent: flow.agent } : {}),
        ...(flow.system ? { system: flow.system } : {}),
      },
      io,
    );
  }
  if (parsed.verb !== "update") return refuse(io, RUNTIME_USAGE);
  if (parsed.auto) return autoUpdateFlow(paths, { skipDelay: parsed.now }, flow, io);
  const channel = channelOf(paths, flow.env, io);
  if (!channel) return 2;
  const want = {
    channel,
    check: parsed.check,
    allowMajor: parsed.allowMajor,
    ...(parsed.version ? { version: parsed.version } : {}),
  };
  return updateFlow(paths, want, flow, io);
}

function refuse(io: Io, reason: string): number {
  io.err(`browxai runtime: ${reason}${reason.endsWith("\n") ? "" : "\n"}`);
  return 2;
}

/** The channel from BROWX_RUNTIME_CHANNEL or runtime.json; undefined after
 *  printing why it can't be used. */
function channelOf(paths: RuntimePaths, env: NodeJS.ProcessEnv, io: Io): Channel | undefined {
  const { file, error } = readSettingsFile(paths);
  if (error) {
    refuse(io, `${error}. Fix it or remove it.`);
    return undefined;
  }
  const channel = resolveChannel(env, file);
  if (!channel.ok) {
    refuse(io, channel.error);
    return undefined;
  }
  return channel.value;
}

function install(
  paths: RuntimePaths,
  parsed: Extract<RuntimeArgs, { verb: "install" }>,
  flow: Flow,
  io: Io,
): Promise<number> | number {
  const channel = parsed.channel ?? channelOf(paths, flow.env, io);
  if (!channel) return 2;
  const want = {
    channel,
    ...(parsed.channel ? { channelFlag: parsed.channel } : {}),
    writeClientConfig: parsed.writeClientConfig,
    profileDirs: parsed.profileDirs,
    agent: !parsed.noAgent,
    ...(parsed.link ? { linkHome: flow.home } : {}),
    verbose: parsed.verbose,
  };
  return installFlow(paths, want, flow, io);
}

async function gc(paths: RuntimePaths, list: ProcessLister, io: Io): Promise<number> {
  const result = await collectGarbage(paths, readState(paths), { list });
  appendJournal(paths, {
    at: new Date().toISOString(),
    mode: "manual",
    event: "gc",
    result: result.removed.length ? `removed ${result.removed.join(", ")}` : "removed nothing",
  });
  io.out(renderGc(result));
  if (result.unknown) {
    io.err("browxai runtime: the process list could not be read, so no version was removed.\n");
    return 1;
  }
  return 0;
}

/** The real path of the `cli.js` this module belongs to. */
function selfCliPath(): string {
  const path = fileURLToPath(new URL("../cli.js", import.meta.url));
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}
