// `browxai init`: find the MCP clients on this machine and say how to wire browxai
// into each one. Detection and printing only. Nothing here writes a file; the
// user-level write lives in init-user-config.ts and runs unless
// `--no-write-user-config` or `--no-write` is given.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import {
  dirnameForPlatform,
  getEnvValue,
  hasCmdMetacharacters,
  isAbsoluteForPlatform,
  joinForPlatform,
  resolveCommandOnPath,
} from "./init-windows.js";
import { powershellSingleQuote, powershellWord, windowsShellWord } from "./init-windows-shell.js";

export type ClientId = "claude-code" | "cursor" | "codex" | "claude-desktop";

export const CLIENT_IDS: readonly ClientId[] = ["claude-code", "cursor", "codex", "claude-desktop"];

export const CLIENT_LABELS: Record<ClientId, string> = {
  "claude-code": "Claude Code",
  cursor: "Cursor",
  codex: "Codex",
  "claude-desktop": "Claude Desktop",
};

/** The machine facts detection reads, so a test can supply its own. */
export interface ClientSystem {
  platform: NodeJS.Platform;
  home: string;
  env: NodeJS.ProcessEnv;
  exists(path: string): boolean;
  /** Flushes a written config file to disk. Unset means the real `fsync`. */
  fsync?: (fd: number) => void;
}

export function realSystem(): ClientSystem {
  return { platform: process.platform, home: homedir(), env: process.env, exists: existsSync };
}

/** One MCP server entry, in the shape every client config takes. */
export interface ServerEntry {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The path as one shell word: bare when it is plain, single-quoted on POSIX
 *  or double-quoted on Windows otherwise. */
export function shellWord(value: string, platform?: NodeJS.Platform): string {
  if (platform === "win32") return windowsShellWord(value);
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function onPath(sys: ClientSystem, command: string): boolean {
  return resolveCommandOnPath(sys, command, { includeExtensionless: true }) !== undefined;
}

/** The user-level config file for a client, or undefined where it has none here. */
export function userConfigPath(id: ClientId, sys: ClientSystem): string | undefined {
  switch (id) {
    case "cursor":
      return joinForPlatform(sys.platform, sys.home, ".cursor", "mcp.json");
    case "codex": {
      // A relative CODEX_HOME depends on the directory Codex starts in, so there
      // is no one file to name.
      const codexHome = getEnvValue(sys.env, "CODEX_HOME", sys.platform)?.trim();
      if (codexHome && !isAbsoluteForPlatform(sys.platform, codexHome)) return undefined;
      return joinForPlatform(
        sys.platform,
        codexHome || joinForPlatform(sys.platform, sys.home, ".codex"),
        "config.toml",
      );
    }
    case "claude-desktop":
      if (sys.platform === "darwin") {
        return joinForPlatform(
          sys.platform,
          sys.home,
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json",
        );
      }
      if (sys.platform === "win32") {
        const appData = getEnvValue(sys.env, "APPDATA", "win32")?.trim();
        if (appData) {
          return joinForPlatform("win32", appData, "Claude", "claude_desktop_config.json");
        }
      }
      return undefined;
    case "claude-code":
      return undefined;
  }
}

function windowsCursorExe(sys: ClientSystem): string | undefined {
  if (sys.platform !== "win32") return undefined;
  const localAppData = getEnvValue(sys.env, "LOCALAPPDATA", "win32")?.trim();
  if (!localAppData) return undefined;
  return joinForPlatform("win32", localAppData, "Programs", "cursor", "Cursor.exe");
}

/** Which clients look installed. Presence only, nothing is read from their files. */
export function detectClients(sys: ClientSystem): ClientId[] {
  const found: ClientId[] = [];
  if (onPath(sys, "claude")) found.push("claude-code");
  const cursorDir = userConfigPath("cursor", sys);
  const winCursor = windowsCursorExe(sys);
  if (
    (cursorDir && sys.exists(dirnameForPlatform(sys.platform, cursorDir))) ||
    (sys.platform === "darwin" && sys.exists("/Applications/Cursor.app")) ||
    (winCursor !== undefined && sys.exists(winCursor))
  ) {
    found.push("cursor");
  }
  const codexCfg = userConfigPath("codex", sys);
  if (
    onPath(sys, "codex") ||
    (codexCfg && sys.exists(dirnameForPlatform(sys.platform, codexCfg)))
  ) {
    found.push("codex");
  }
  const desktopCfg = userConfigPath("claude-desktop", sys);
  if (
    (desktopCfg && sys.exists(dirnameForPlatform(sys.platform, desktopCfg))) ||
    (sys.platform === "darwin" && sys.exists("/Applications/Claude.app"))
  ) {
    found.push("claude-desktop");
  }
  return found;
}

export function jsonSnippet(entry: ServerEntry): string {
  return JSON.stringify({ mcpServers: { browxai: entry } }, null, 2);
}

/** The `[mcp_servers.browxai]` block for Codex's config.toml. */
export function codexToml(entry: ServerEntry): string {
  const envPairs = Object.entries(entry.env).map(([k, v]) => `${k} = ${JSON.stringify(v)}`);
  return [
    "[mcp_servers.browxai]",
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((a) => JSON.stringify(a)).join(", ")}]`,
    ...(envPairs.length ? [`env = { ${envPairs.join(", ")} }`] : []),
  ].join("\n");
}

/** What to print for one client: a one-line command where the client has one,
 *  else the snippet and the file it goes in. */
export function clientInstructions(id: ClientId, entry: ServerEntry, sys: ClientSystem): string {
  const label = CLIENT_LABELS[id];
  const path = userConfigPath(id, sys);
  switch (id) {
    case "claude-code": {
      const json = JSON.stringify({ type: "stdio", ...entry });
      if (sys.platform === "win32") {
        // Windows QA check: verify on Windows PowerShell 5.1 and 7.x that `-e`
        // is non-variadic before `browxai` and bare `--` passes through on PS 5.1;
        // move `-e` after `browxai` if Claude CLI parses `-e` greedily on Windows.
        const envFlags = Object.entries(entry.env)
          .map(([k, v]) => `-e ${powershellWord(`${k}=${v}`)}`)
          .join(" ");
        const cmd = [entry.command, ...entry.args].map(powershellWord).join(" ");
        return (
          `${label}, for every project:\n` +
          `  PowerShell (5.1 and 7+): claude mcp add --transport stdio --scope user ${envFlags ? `${envFlags} ` : ""}browxai -- ${cmd}\n` +
          `  PowerShell 7.3+ (JSON):  claude mcp add-json browxai ${powershellSingleQuote(json)} --scope user\n` +
          `  (Note: \`claude mcp add-json\` requires PowerShell 7.3+; Windows PowerShell 5.1 and cmd.exe strip or split embedded JSON quotes, so prefer the discrete-argument \`claude mcp add\` line above.)`
        );
      }
      return `${label}, for every project:\n  claude mcp add-json browxai ${shellWord(json)} --scope user`;
    }
    case "codex": {
      if (sys.platform === "win32") {
        const rawValues = [...Object.values(entry.env), entry.command, ...entry.args];
        // `$` and the backtick are PowerShell's own expansion and escape characters.
        if (rawValues.some((a) => hasCmdMetacharacters(a) || /[$`]/.test(a))) {
          const psEnv = Object.entries(entry.env)
            .map(([k, v]) => `--env ${powershellWord(`${k}=${v}`)}`)
            .join(" ");
          const psCmd = [entry.command, ...entry.args].map(powershellWord).join(" ");
          return (
            `${label}:\n` +
            `  PowerShell: codex mcp add browxai ${psEnv ? `${psEnv} ` : ""}-- ${psCmd}\n` +
            `  (Note: a path above contains Windows shell metacharacters; run the single-quoted PowerShell command to avoid cmd.exe splitting or %VAR% expansion.)`
          );
        }
      }
      const envFlags = Object.entries(entry.env)
        .map(([k, v]) => `--env ${shellWord(`${k}=${v}`, sys.platform)}`)
        .join(" ");
      const cmd = [entry.command, ...entry.args].map((w) => shellWord(w, sys.platform)).join(" ");
      return `${label}:\n  codex mcp add browxai ${envFlags ? `${envFlags} ` : ""}-- ${cmd}`;
    }
    case "cursor":
    case "claude-desktop": {
      const body = jsonSnippet(entry)
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n");
      return `${label}, add this to ${path ?? "its config file"}:\n${body}`;
    }
  }
}

/**
 * What the closing line of the clients block says about the user-level write:
 * `auto` (init is about to write, and says how to stop it), `skipped` (the user
 * passed `--no-write-user-config`, and is told how to turn it back on) or
 * `none` (the write step prints its own result, so there is nothing to add).
 */
export type UserConfigNote = "auto" | "skipped" | "none";

/** The whole "clients found" block, ready to print. `entry` is one entry for
 *  every client, or the entry each client gets. */
export function clientsReport(
  found: readonly ClientId[],
  entry: ServerEntry | ((id: ClientId) => ServerEntry),
  sys: ClientSystem,
  note: UserConfigNote = "auto",
): string {
  const entryFor = typeof entry === "function" ? entry : () => entry;
  if (found.length === 0) {
    // On Windows a bare `cmd` or `npx` is searched in the working directory first,
    // so the hint names programs by full path.
    const manual =
      sys.platform === "win32"
        ? "command the full path of node.exe, args the full path of npm's `node_modules\\npm\\bin\\npx-cli.js` beside it, then `-y` and `browxai`"
        : "command `npx`, args `-y browxai`";
    return (
      "No MCP client found on this machine. The .mcp.json above works with any client that reads one, " +
      `or add this server by hand: ${manual}.\n`
    );
  }
  const blocks = found.map((id) => clientInstructions(id, entryFor(id), sys));
  const writable = found.filter((id) => userConfigPath(id, sys) !== undefined);
  const tail =
    writable.length === 0 || note === "none"
      ? ""
      : note === "auto"
        ? `\nbrowxai adds itself to the user-level config of ${writable.join(", ")}: it prints each change, then writes it. A file that exists is merged and the old copy kept as <config>.browxai-bak. Pass --no-write-user-config to leave those files alone.\n`
        : `\nNot editing the user-level config of ${writable.join(", ")} (--no-write-user-config). Run again without it to have browxai add the entry.\n`;
  return `MCP clients found on this machine:\n\n${blocks.join("\n\n")}\n${tail}`;
}
