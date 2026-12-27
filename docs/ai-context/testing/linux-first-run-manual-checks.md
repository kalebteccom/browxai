# Linux First-Run Manual Checks

Single ordered checklist of live Linux first-run CLI checks from [RFC 0024](../../rfcs/0024-first-run-experience.md) section 12 on a clean headless Linux VM (no desktop session, SSH only, default non-root user).

**Status:** No live clean-VM run of this checklist is recorded yet. Record distribution, kernel/architecture, Node version, browxai version, and each check's outcome in a dated note under `docs/ai-context/investigations/`.

**Companion installer checklist:** For the standalone `scripts/install.sh` and `https://browxai.com/install.sh` checks (RFC 0024 section 15.5 / S19 and RFC 0026 N6), use [`linux-installer-manual-checks.md`](linux-installer-manual-checks.md).

**Before you start:** Use a clean non-root account on a headless Linux VM over SSH (`SSH_CONNECTION` set, `DISPLAY` and `WAYLAND_DISPLAY` unset). Back up `~/.config/browxai/setup-record.json` (or `$XDG_CONFIG_HOME/browxai/setup-record.json`), `~/.browxai/`, and any MCP client config files if reusing an existing VM, and restore them afterwards.

1. **No-argument banner and interactive menu over SSH**
   - **Command / check:** Install Node 22 and the `browxai` npm package. With `CI` unset, run `browxai` with no arguments in an interactive SSH terminal.
   - **Expected:** Prints the ASCII banner (or single-line `browxai <version>` when terminal width is under 50 columns) and the numbered menu (`1 Set up browxai`, `2 Check this machine`, `3 Start the MCP server here`, `4 Help`, `q Quit`), defaulting to setup before `completedOnce`.
   - **Source:** `src/cli/menu-guard.ts`, `src/cli/menu.ts`, `src/cli/ui/banner.ts`.

2. **Piped stdin starts the MCP server with zero banner bytes on stdout**
   - **Command / check:** Run `echo '{}' | browxai` (and also verify `browxai --stdio` in a TTY).
   - **Expected:** No banner and no menu bytes appear on stdout; the MCP stdio server handles the input directly (with `--stdio` in a TTY, server mode starts with only the stderr hint).
   - **Source:** `src/cli/menu-guard.ts`, `src/cli/ui/stdio-guard.ts`.

3. **Server or VM auto-detection and no macOS app offer**
   - **Command / check:** Run `browxai setup` over SSH (`SSH_CONNECTION` set, no `DISPLAY`/`WAYLAND_DISPLAY`).
   - **Expected:** Step 1 defaults to `Server or VM`, and the `Install the Mac app` step is omitted from the step list and step count.
   - **Source:** `src/cli/setup-detect.ts`, `src/cli/setup-model.ts`, `src/cli/setup-steps.ts`.

4. **Command link into `~/.local/bin` or `export PATH` line**
   - **Command / check:** Advance through the `Command on your PATH` step, both when `~/.local/bin` is already on `PATH` and when no safe writable directory is on `PATH`. Run `browxai --version` in the same terminal session (after pasting the printed `export` line if no safe directory was on `PATH`). Also test placing a regular file named `browxai` in a directory earlier on `PATH` and running `browxai setup`, `browxai doctor`, and `browxai doctor --fix command.shadowed` (remove the test file afterwards).
   - **Expected:** When an eligible `PATH` directory exists, `browxai` is linked safely and `browxai --version` runs at once. When no `PATH` directory is eligible, it links into `~/.local/bin` (created `0755`), prints the exact `export PATH="$HOME/.local/bin:$PATH"` line, asks before editing any shell profile, and `browxai --version` runs after pasting the line. With a regular file named `browxai` earlier on `PATH`, `browxai setup` and `browxai doctor` report `command.shadowed` (`command.not-on-path` is inactive), `browxai doctor --fix command.shadowed` prints the manual instruction and exits `1`, and the file stays untouched.
   - **Source:** `src/cli/setup-steps.ts`, `src/setup/command-link.ts`, `src/setup/command-link-write.ts`, `src/cli/doctor-command-link.ts`, `src/cli/doctor-fix.ts`.

5. **Leave with `q` and resume at the right step**
   - **Command / check:** In `browxai setup`, leave at the `Browser` step by entering `q`. Inspect permissions on `~/.config/browxai/` and `~/.config/browxai/setup-record.json` (`ls -ld ~/.config/browxai ~/.config/browxai/setup-record.json`). Run `browxai setup` again.
   - **Expected:** Leaving prints the pause message naming `browxai setup`, writes `~/.config/browxai/` as `0700` and `setup-record.json` as `0600` holding the CLI draft, and re-running `browxai setup` resumes at the `Browser` step while keeping earlier steps reachable via `b`.
   - **Source:** `src/cli/setup.ts`, `src/setup/setup-record-file.ts`, `src/setup/setup-record-merge.ts`.

6. **Back navigation (`b`) keeps state**
   - **Command / check:** Advance to `Connect your AI tools` and enter `b`. On a clean VM with zero MCP clients detected, `stepClients` prints `"No AI tools found yet."` and advances automatically, so either seed a dummy client config (for example `~/.cursor/mcp.json`) first or test `b` from `What agents may do`.
   - **Expected:** Returns to the previous step (`Browser` when stepping back from `Connect your AI tools`, or the prior step from `What agents may do`) with prior state preserved and no system change undone.
   - **Source:** `src/cli/setup.ts`, `src/cli/setup-steps-extra.ts`.

7. **Non-interactive JSON mode (`browxai setup --yes --json`)**
   - **Command / check:** Run `browxai setup --yes --json` (including with stdin redirected from `/dev/null`). Also verify `browxai setup` without `--yes` and with piped stdin (`echo '' | browxai setup`).
   - **Expected:** `browxai setup --yes --json` emits one valid JSON object per line on stdout with zero banner or prose outside JSON. `browxai setup` without `--yes` on non-TTY stdin exits `2` with the message to run in a terminal or pass `--yes`.
   - **Source:** `src/cli/setup.ts`, `src/cli/setup-args.ts`, `src/cli/ui/output.ts`.

8. **Color and dumb-terminal fallbacks (`NO_COLOR=1` and `TERM=dumb`)**
   - **Command / check:** Run `NO_COLOR=1 browxai doctor` and `TERM=dumb browxai doctor` in the SSH terminal, and also run `TERM=dumb browxai setup --yes` (or `TERM=dumb browxai`).
   - **Expected:** `NO_COLOR=1 browxai doctor` and `TERM=dumb browxai doctor` contain zero ANSI color or dim escape sequences (`formatDoctor` keeps Unicode glyphs and has no banner). `TERM=dumb browxai setup --yes` (and `TERM=dumb browxai`) use plain word glyphs (`ok`, `warn`, `fail`) and no banner.
   - **Source:** `src/cli/ui/terminal.ts`, `src/cli/ui/format.ts`, `src/cli/ui/output.ts`, `src/cli/doctor-summary.ts`, `src/cli/doctor-report.ts`.

9. **Spanish locale (`LANG=es_ES.UTF-8 browxai setup`)**
   - **Command / check:** Run `LANG=es_ES.UTF-8 browxai setup` (and `LANG=es_ES.UTF-8 browxai doctor`).
   - **Expected:** Step titles, prompts, notes, doctor findings, and summary lines render in neutral Spanish throughout.
   - **Source:** `src/i18n/locale.ts`, `src/i18n/catalog-es.ts`.

10. **Read-only workspace finding (`workspace.not-writable`) and hidden paths**
    - **Command / check:** Point `BROWX_WORKSPACE` at a read-only directory (for example `mkdir -p /tmp/browx-ro && chmod 500 /tmp/browx-ro`), run `BROWX_WORKSPACE=/tmp/browx-ro browxai doctor`, then run `BROWX_WORKSPACE=/tmp/browx-ro browxai doctor --verbose`, and remove `/tmp/browx-ro` afterwards (`chmod 700 /tmp/browx-ro && rmdir /tmp/browx-ro`).
    - **Expected:** Default output reports `workspace.not-writable` with its fix line and no internal filesystem path in the default text; `--verbose` includes the path detail.
    - **Source:** `src/cli/doctor.ts`, `src/cli/doctor-facts.ts`, `src/doctor/findings.json`.

11. **`browxai doctor --fix` confirmation and non-TTY refusal checks**
    - **Command / check:** Run `browxai doctor --fix` with piped stdin (`echo '' | browxai doctor --fix`), `browxai doctor --fix --json`, and `browxai doctor --fix nonexistent.code`. When a stale client entry is present in a test `~/.cursor/mcp.json`, run `echo '' | browxai doctor --fix client.entry-stale`, then run `browxai doctor --fix client.entry-stale --verbose` interactively in a TTY and confirm.
    - **Expected:** Piped `--fix` exits `1` without changing files; `--fix --json` and unknown codes exit `2`; piped `--fix client.entry-stale` refuses without modifying the config; interactive `--fix client.entry-stale --verbose` prints only the `browxai` entry with `env` values redacted as `[redacted]`, prompts `[y/N]` (default no), writes a `.browxai-bak` backup before atomic replacement, and preserves all other servers in the file.
    - **Source:** `src/cli/doctor-fix.ts`, `src/cli/doctor-clients.ts`, `src/cli/doctor-args.ts`.
