// PowerShell and cmd.exe quoting for the lines `browxai init` prints on Windows,
// and the Windows next-steps block. Pure, so tests on macOS and Linux cover it.

/** Single-quoted PowerShell literal. PowerShell ends a single-quoted string on
 *  ASCII `'` and on the Unicode single quotes U+2018..U+201B, so all five are
 *  doubled. */
export function powershellSingleQuote(value: string): string {
  return `'${value.replace(/['‘’‚‛]/g, "$&$&")}'`;
}

/** Quote one argument for Windows `CommandLineToArgvW` / `cmd.exe`. */
export function windowsDoubleQuoteArg(value: string): string {
  const escaped = value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1");
  return `"${escaped}"`;
}

/** Quote a Windows shell word only when needed (spaces, quotes, or delimiters
 *  such as `,`, `;`, `=`, `(`, `)`, and shell metacharacters). */
export function windowsShellWord(value: string): string {
  if (value === "") return '""';
  if (/^[A-Za-z0-9_@+:./\\-]+$/.test(value)) return value;
  return windowsDoubleQuoteArg(value);
}

/** Bare PowerShell word when plain and safe (no `,` array and no `@` splatting);
 *  single-quoted literal otherwise. */
export function powershellWord(value: string): string {
  if (value === "") return "''";
  if (/^[A-Za-z0-9_+=:./\\-]+$/.test(value)) return value;
  return powershellSingleQuote(value);
}

/** Double-quoted PowerShell string (escapes `` ` ``, `"`, the Unicode double
 *  quotes U+201C..U+201E, and `$`). */
export function powershellDoubleQuote(value: string): string {
  return `"${value
    .replace(/`/g, "``")
    .replace(/["“”„]/g, "`$&")
    .replace(/\$/g, "`$")}"`;
}

/** PowerShell one-liner that sets `name` using a single-quoted literal and runs `command`. */
export function powershellEnvCommand(name: string, value: string, command: string): string {
  return `$env:${name}=${powershellSingleQuote(value)}; ${command}`;
}

/** `cmd.exe` `set "NAME=VALUE"` statement. */
export function cmdSetEnv(name: string, value: string): string {
  return `set "${name}=${value.replace(/"/g, "")}"`;
}

/** Warning shown when a value contains `%`, which `cmd.exe` expands even inside `set "..."`. */
export function cmdPercentWarning(value: string): string | undefined {
  if (!value.includes("%")) return undefined;
  return (
    "Warning: this path contains '%', which cmd.exe expands inside `set \"BROWX_WORKSPACE=...\"`, " +
    "so no cmd.exe command is printed. Use the PowerShell commands above."
  );
}

/** `cmd.exe` one-liner that sets `name` and runs `command`. */
export function cmdEnvCommand(name: string, value: string, command: string): string {
  return `${cmdSetEnv(name, value)} && ${command}`;
}

/** Windows-formatted next-steps block for `browxai init` stdout. */
export function formatWindowsNextSteps(opts: {
  workspace: string;
  browxDir: string;
  capabilitiesLine: string;
}): string {
  const env = (command: string) => ({
    ps: powershellEnvCommand("BROWX_WORKSPACE", opts.browxDir, command),
    cmd: cmdEnvCommand("BROWX_WORKSPACE", opts.browxDir, command),
  });
  const login = env("browxai chrome login");
  const start = env("browxai chrome start");
  const psSet = `$env:BROWX_WORKSPACE=${powershellSingleQuote(opts.browxDir)}`;
  const cmdSet = cmdSetEnv("BROWX_WORKSPACE", opts.browxDir);
  // cmd.exe expands `%` even inside `set "..."`, so a path with one gets no
  // cmd.exe line at all, only the warning and the PowerShell form.
  const percentNote = cmdPercentWarning(opts.browxDir);
  const cmdLine = (line: string) => (percentNote ? "" : `     cmd.exe:    ${line}\n`);
  const keepCmd = percentNote ? "" : `; cmd.exe: \`${cmdSet}\``;
  return (
    `next steps:\n` +
    `  1) open Claude Code with cwd=${opts.workspace} so this .mcp.json is picked up\n` +
    `  2) use the \`browxai\` MCP server for managed mode. It launches your installed Google Chrome. Without Chrome, add BROWX_CHANNEL=chromium to its env to use the bundled Chromium\n` +
    `  3) to sign in by hand once, run:\n` +
    `     PowerShell: ${login.ps}\n` +
    cmdLine(login.cmd) +
    `     The \`browxai\` entry reuses that login\n` +
    `  4) to attach to a Chrome you start yourself (BYOB, bring your own browser), run:\n` +
    `     PowerShell: ${start.ps}\n` +
    cmdLine(start.cmd) +
    `     Then use \`browxai-attached\`. That entry's env sets ${opts.capabilitiesLine}; without byob-attach every attach is refused.\n` +
    `     Actions on \`browxai-attached\` hold on \`byob_action\` by default until approved via operator-channel, \`approve_actions\` (with \`self-approval\`), or removing \`byob_action\` from \`BROWX_CONFIRM_REQUIRED\`.\n` +
    `  5) run \`browxai doctor\` if a session fails to open\n\n` +
    (percentNote ? `${percentNote}\n\n` : "") +
    `Keep BROWX_WORKSPACE set on every \`browxai chrome\` command (PowerShell: \`${psSet}\`${keepCmd}). ` +
    `The entries above use it, and a Chrome started without it uses %USERPROFILE%\\.browxai\\profile, which is a different profile.\n`
  );
}
