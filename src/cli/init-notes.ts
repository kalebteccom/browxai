// Text blocks `browxai init` prints after the snippet: the Windows note on how the
// entries name browxai, and the closing next-steps block for each platform.

import { capabilitiesAssignment } from "../util/capabilities.js";
import type { Translator } from "../i18n/translate.js";
import { shellWord } from "./init-clients.js";
import type { InitEntries } from "./init-entries.js";
import { isWindowsNpxCachePath, type WindowsInitEntries } from "./init-windows-entries.js";
import { formatWindowsNextSteps } from "./init-windows-shell.js";

/** How the entries name browxai on Windows: why they skip npm's `browxai.cmd`,
 *  the portable `npx` entry, and the npx cache warning. */
export function windowsEntriesNote(
  entries: InitEntries | WindowsInitEntries,
  distCli: string,
  i18n: Translator,
): string {
  if (entries.form === "launcher") return `${i18n.t("init.entries.launcher")}\n\n`;
  const win: WindowsInitEntries = entries;
  const shimNote = win.shimNote ? `${win.shimNote}\n\n` : "";
  const portable = win.portable
    ? `Portable alternative to the absolute path above, which breaks when node or the global prefix moves: ${win.portable}\n\n`
    : "";
  const npx = isWindowsNpxCachePath(distCli) ? `⚠  ${i18n.t("init.entries.npx-cache")}\n\n` : "";
  const none = win.noUserEntry ? `⚠  ${win.noUserEntry}\n\n` : "";
  return `${shimNote}${portable}${npx}${none}`;
}

/** The closing next-steps block. Windows gets PowerShell and cmd.exe lines. */
export function nextSteps(platform: NodeJS.Platform, workspace: string, browxDir: string): string {
  const capabilitiesLine = capabilitiesAssignment("byob-attach");
  if (platform === "win32") {
    return formatWindowsNextSteps({ workspace, browxDir, capabilitiesLine });
  }
  const ws = shellWord(browxDir);
  return (
    `next steps:\n  1) open Claude Code with cwd=${workspace} so this .mcp.json is picked up\n` +
    `  2) use the \`browxai\` MCP server for managed mode. It launches your installed Google Chrome. Without Chrome, add BROWX_CHANNEL=chromium to its env to use the bundled Chromium\n` +
    `  3) to sign in by hand once, run \`BROWX_WORKSPACE=${ws} browxai chrome login\`. The \`browxai\` entry reuses that login\n` +
    `  4) to attach to a Chrome you start yourself (BYOB, bring your own browser), run \`BROWX_WORKSPACE=${ws} browxai chrome start\`, then use \`browxai-attached\`.\n` +
    `     That entry's env sets ${capabilitiesLine}; without byob-attach every attach is refused.\n` +
    `     Actions on \`browxai-attached\` hold on \`byob_action\` by default until approved via operator-channel, \`approve_actions\` (with \`self-approval\`), or removing \`byob_action\` from \`BROWX_CONFIRM_REQUIRED\`.\n` +
    `  5) run \`browxai doctor\` if a session fails to open\n\n` +
    `Keep BROWX_WORKSPACE=${ws} on every \`browxai chrome\` command. The entries above use it, and a Chrome started without it uses ~/.browxai/profile, which is a different profile.\n`
  );
}
