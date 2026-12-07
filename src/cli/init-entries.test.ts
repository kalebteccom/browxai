import { describe, expect, it } from "vitest";
import { CLIENT_IDS } from "./init-clients.js";
import { DESKTOP_CLIENTS, initEntries, inNpxCache, type EntryInputs } from "./init-entries.js";

const CLI = "/usr/local/lib/node_modules/browxai/dist/cli.js";
const NPX_CLI = "/home/u/.npm/_npx/1a2b/node_modules/browxai/dist/cli.js";
const NODE = "/usr/local/bin/node";
const LAUNCHER = "/home/u/.browxai-runtime/bin/browxai";
const APP = "/Applications/Browxai.app";
const ENV = { BROWX_WORKSPACE: "/w/.browxai", BROWX_TEST_ATTRIBUTES: "data-testid" };

const base: EntryInputs = { distCli: CLI, execPath: NODE, onPath: false, env: ENV };
const TERMINAL_CLIENTS = CLIENT_IDS.filter((id) => !DESKTOP_CLIENTS.includes(id));

describe("initEntries", () => {
  it("keeps today's long form when browxai is not on PATH", () => {
    const e = initEntries(base);
    expect(e.form).toBe("node");
    expect(e.project).toEqual({ command: "node", args: [CLI] });
    for (const id of CLIENT_IDS)
      expect(e.forClient(id)).toEqual({ command: NODE, args: [CLI], env: ENV });
  });

  it("uses the short command for the project file and terminal clients when on PATH", () => {
    const e = initEntries({ ...base, onPath: true });
    expect(e.form).toBe("short");
    expect(e.project).toEqual({ command: "browxai", args: [] });
    for (const id of TERMINAL_CLIENTS)
      expect(e.forClient(id)).toEqual({ command: "browxai", args: [], env: ENV });
    for (const id of DESKTOP_CLIENTS)
      expect(e.forClient(id)).toEqual({ command: NODE, args: [CLI], env: ENV });
  });

  it("names the runtime launcher when not on PATH, and the short command when it is", () => {
    const off = initEntries({ ...base, launcher: LAUNCHER });
    expect(off.form).toBe("launcher");
    expect(off.project).toEqual({ command: LAUNCHER, args: [] });
    expect(off.forClient("codex")).toEqual({ command: LAUNCHER, args: [], env: ENV });
    const on = initEntries({ ...base, launcher: LAUNCHER, onPath: true });
    expect(on.forClient("codex").command).toBe("browxai");
    expect(on.forClient("claude-desktop").command).toBe(LAUNCHER);
  });

  it("from the app, writes `browxai bridge` for terminal clients and the wrapper for desktop ones", () => {
    const e = initEntries({ ...base, app: APP, onPath: true });
    expect(e.forClient("claude-code")).toEqual({ command: "browxai", args: ["bridge"], env: {} });
    expect(e.forClient("claude-desktop")).toEqual({
      command: `${APP}/Contents/Resources/bin/browxai`,
      args: ["bridge"],
      env: {},
    });
    const off = initEntries({ ...base, app: APP });
    expect(off.forClient("codex").command).toBe(`${APP}/Contents/Resources/bin/browxai`);
  });

  it("never writes a path in the npx cache, and never the short command from it", () => {
    expect(inNpxCache(NPX_CLI)).toBe(true);
    expect(inNpxCache(CLI)).toBe(false);
    const e = initEntries({ ...base, distCli: NPX_CLI, onPath: true });
    expect(e.form).toBe("node");
    for (const id of CLIENT_IDS)
      expect(e.forClient(id)).toEqual({ command: "npx", args: ["-y", "browxai"], env: ENV });
  });
});
