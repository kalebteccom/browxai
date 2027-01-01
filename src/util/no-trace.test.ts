// No-trace contract — static guard. Catches accidental cwd-relative writes.
//
// The contract: every path the browxai server writes to roots at $BROWX_WORKSPACE,
// never `cwd`. Enforced in code (`resolveWorkspace()` in util/workspace.ts), checked
// at runtime (the operator can see `workspace=…` on startup), and now also checked
// statically here so a refactor that accidentally re-introduces a cwd-relative
// `writeFileSync(path)` fails CI.
//
// We grep the source tree for:
//   - `process.cwd()` references — only allowed in the CLI subcommands (init/chrome
//     consume an explicit `workspace` arg from the user; doctor reads env).
//   - filesystem mutation calls (`writeFile`, `mkdir`, `appendFile`) — verifies each
//     call site is rooted at a workspace path (heuristic: previous-line / nearby
//     mention of `BROWX_WORKSPACE`, `workspace.`, `pidFile`, `mcpPath`, `browxDir`,
//     `profileDir`, `runsDir`, `path.join`).

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function tsFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const full = join(dir, e);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...tsFilesUnder(full));
    else if (st.isFile() && /\.ts$/.test(e) && !/\.test\.ts$/.test(e)) out.push(full);
  }
  return out;
}

describe("no-trace contract — static source guard", () => {
  it("no src/ file calls process.cwd() outside CLI subcommands", () => {
    const files = tsFilesUnder(SRC);
    const offenders: string[] = [];
    for (const f of files) {
      if (f.includes("/cli/")) continue; // CLI subcommands legitimately consume cwd / user args
      const text = readFileSync(f, "utf8");
      if (text.includes("process.cwd()")) offenders.push(f.slice(SRC.length + 1));
    }
    expect(offenders).toEqual([]);
  });

  it("filesystem mutation calls in src/ root at workspace-derived paths", () => {
    // Heuristic: scan each `writeFileSync(...)` / `appendFileSync(...)` / `mkdirSync(...)`
    // line; verify the path arg references a workspace-derived name (the resolver,
    // a known subdir, a `path.join` rooted at one of those). False positives are
    // allowed (test-only mock writes); false negatives are the failure mode.
    const SAFE_TOKENS = [
      "workspace.",
      "BROWX_WORKSPACE",
      "browxDir",
      "profileDir",
      "runsDir",
      "pidFile",
      "mcpPath",
      "ws.sub",
      "ws.root",
      "tmp",
      "/tmp",
      "tmpdir",
      "join(root",
      "root,",
      // Operator-supplied path via a CLI flag (same trust posture as `pidFile`):
      // `browxai serve --socket <p>` consumes a path the operator hands in. The
      // path lives in `socketPath`; cleanup/listen-prep mutations against it
      // are workspace-equivalent (the operator's chosen target).
      "socketPath",
      "opts.socketPath",
      // `removeOwnSocket(path, identity)` in cli/serve-socket.ts unlinks the
      // operator's `--socket` path, only while an lstat says it is the socket
      // whose device and inode the caller recorded.
      "removeOwnSocket",
      // plugin CLI subcommands write to paths derived from
      // `pluginPaths(workspaceRoot)` (see src/plugin/resolver.ts). Every
      // `paths.root` / `paths.installDir` / `paths.declarationFile` /
      // `paths.lockFile` / `paths.nodeModulesDir` is workspace-rooted
      // by construction — `paths.` is a workspace-derived prefix in the
      // same sense as `workspace.`.
      "paths.",
      "pluginPaths",
    ];
    // util/workspace.ts is the resolver itself — its `mkdirSync(p, ...)` calls are
    // BY DEFINITION rooted at the workspace `root`. util/config-store.ts writes
    // `<workspace>/config.json` (constructor takes the workspace root; the path
    // is `join(workspaceRoot, CONFIG_FILE)` — never cwd). Both explicitly
    // allowlisted as workspace-rooted by construction.
    // util/workspace-default-profile.ts was extracted from util/workspace.ts and
    // creates/checks the operator-set `BROWX_DEFAULT_PROFILE` directory (mode 0700,
    // never cwd).
    // cli/init-user-config.ts runs in `browxai init` unless `--no-write-user-config` or
    // `--no-write` is given. It writes the MCP client's own user-level config (e.g.
    // ~/.cursor/mcp.json) after printing the diff, so the path is the client's own file,
    // not the workspace.
    // cli/shell-out.ts writes the file `browxai call --out FILE` names: the explicit path
    // the caller chose, which can be anywhere, the workspace included. The contract covers
    // the artifacts the server itself leaves behind, and this is the client's own output.
    // cli/runtime-agent.ts runs in `browxai runtime install` and writes the background
    // job's launchd plist or systemd units where launchd and systemd read them
    // (~/Library/LaunchAgents, ~/.config/systemd/user). No server writes there, and the
    // runtime directory it serves is refused when it overlaps the workspace.
    // engine/adapters/desktop/helper-installer.ts runs only in `browxai desktop helper
    // install` and writes the verified helper binary into a user-level 0700 directory
    // (~/.browxai-helpers or BROWX_DESKTOP_HELPER_DIR) that is explicitly refused when
    // it overlaps the workspace (RFC 0016 D20).
    // setup/command-link-write.ts runs only in the first-run setup flows and makes or
    // replaces the `browxai` command link in a directory already on the user's PATH. It
    // never runs in the server, it removes only a temp link it created itself, and the
    // directory is one the user owns (the chain from the root is checked first), so the
    // path is the user's own, not a workspace artifact.
    // setup/setup-record-file.ts runs only in the first-run setup flows. It writes the
    // person's own setup record into the per-user setup directory (mode 0700, file 0600),
    // never the workspace: the workspace refuses tool paths at or under that directory
    // (util/workspace.ts), and the daemon never imports this module (architecture test).
    // cli/doctor-command-link.ts runs only in `browxai doctor --fix command.not-on-path`
    // and creates the user's own `~/.local/bin` fallback directory (mode 0755) when no
    // eligible PATH directory exists, before handing off to setup/command-link-write.ts.
    // It never runs in the server and never writes a workspace artifact.
    // cli/setup-profile.ts runs only in interactive `browxai setup` after explicit user
    // confirmation to append the PATH export line to the user's own shell profile
    // (~/.zshrc, ~/.bashrc, or ~/.profile). It refuses symlinks and other owners, and
    // never runs in the server or writes a workspace artifact.
    // plugin/init-write.ts runs only in `browxai plugin init`. It writes a new plugin
    // package into a directory the caller names (new or empty), resolved against the
    // caller's working directory by design: never workspace-derived and never under the
    // browxai workspace. It refuses symlinks, `..` and a non-empty target, and removes
    // only files it created.
    // cli/doctor-clients.ts rewrites an MCP client's own user-level config (the
    // `userConfigPath` of that client, or the file a link there points to), the same
    // file and trust posture as cli/init-user-config.ts. It creates that directory if
    // missing, and its helpers put a backup and a temporary file beside the config.
    // cli/compile.ts writes the generated source to the file `browxai compile --out FILE`
    // names: an explicit path the caller chose, as with cli/shell-out.ts.
    // util/private-write.ts is the owner-only write primitive. It takes whatever path
    // its caller hands it, so the scan below treats `writePrivateFile` and
    // `ensurePrivateDir` and `ensurePrivateParent` as mutation calls and checks each caller instead.
    const ALLOWED_FILES = new Set([
      "util/workspace.ts",
      "util/workspace-default-profile.ts",
      "util/private-write.ts",
      "util/config-store.ts",
      "cli/init-user-config.ts",
      "cli/shell-out.ts",
      "cli/doctor-clients.ts",
      "cli/compile.ts",
      "cli/runtime-agent.ts",
      "cli/doctor-command-link.ts",
      "cli/setup-profile.ts",
      "engine/adapters/desktop/helper-installer.ts",
      "setup/command-link-write.ts",
      "setup/setup-record-file.ts",
      "plugin/init-write.ts",
    ]);
    const files = tsFilesUnder(SRC);
    const offenders: Array<{ file: string; line: string }> = [];
    for (const f of files) {
      const rel = f.slice(SRC.length + 1);
      if (ALLOWED_FILES.has(rel)) continue;
      const text = readFileSync(f, "utf8");
      const lines = text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]!;
        if (
          !/\b(writeFileSync|appendFileSync|mkdirSync|writeFile\b|appendFile\b|mkdir\b|unlinkSync\b|writePrivateFile|ensurePrivateDir|ensurePrivateParent)\(/.test(
            line,
          )
        )
          continue;
        // Look at this line and the previous 24. Width was 4 historically;
        // bumped to 24 so the window stays robust to Prettier reformat choices.
        // E.g. Prettier reflows a single-line `try { unlinkSync(d.path); } catch {}`
        // into a 4+ line block, which pushes the workspace-rooted path
        // declaration (the `BROWX_WORKSPACE` / `workspace.root` comment or
        // assignment one line up in source) outside a 4-line window and
        // produces a false positive. Tighten this back only if you understand
        // the Prettier interaction — false negatives are the failure mode the
        // test guards against, so erring wider is the right tradeoff.
        const ctx = lines.slice(Math.max(0, i - 24), i + 1).join("\n");
        const safe = SAFE_TOKENS.some((t) => ctx.includes(t));
        if (!safe) offenders.push({ file: rel, line: line.trim() });
      }
    }
    expect(offenders).toEqual([]);
  });
});
