// `browxai desktop helper install|status` CLI subcommand (RFC 0016 D20).

import {
  desktopHelperStatus,
  installDesktopHelper,
  type InstallHelperDeps,
} from "../engine/adapters/desktop/helper-installer.js";

export const DESKTOP_HELPER_USAGE = `Manage the native desktop helper binary for Linux and Windows (RFC 0016 D20).

Usage: browxai desktop helper <install|status> [--json]

  install   download the pinned helper binary for this OS/arch over HTTPS,
            verify its exact byte size and SHA-256 digest in a temp directory,
            and atomically install it under ~/.browxai-helpers/bin/ (mode 0755).
            Never executes the binary during install.
  status    report whether a pinned helper or BROWX_DESKTOP_HELPER_PATH override
            is present and whether its SHA-256 matches the pin.

Options:
  --json    print machine-readable JSON output.
`;

export interface DesktopHelperCliDeps extends InstallHelperDeps {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export async function runDesktopHelper(
  args: readonly string[],
  deps: DesktopHelperCliDeps = {},
): Promise<number> {
  const out = deps.stdout ?? ((s: string) => process.stdout.write(s));
  const errOut = deps.stderr ?? ((s: string) => process.stderr.write(s));

  const json = args.includes("--json");
  const positional = args.filter((a) => !a.startsWith("-"));
  const unknownFlags = args.filter((a) => a.startsWith("-") && a !== "--json");
  if (unknownFlags.length > 0) {
    errOut(`unknown flag: ${unknownFlags[0]}\n${DESKTOP_HELPER_USAGE}`);
    return 2;
  }

  const verb = positional[0];
  if (verb === "install") {
    try {
      const result = await installDesktopHelper(deps);
      if (json) {
        out(`${JSON.stringify({ ok: true, ...result }, null, 2)}\n`);
      } else {
        out(
          `installed desktop helper v${result.version} (${result.target}) at ${result.path} (sha256 ${result.sha256.slice(0, 12)}, ${result.bytes} bytes)\n`,
        );
      }
      return 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (json) {
        out(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
      } else {
        errOut(`${message}\n`);
      }
      return 1;
    }
  }

  if (verb === "status") {
    const status = await desktopHelperStatus(deps);
    if (json) {
      out(`${JSON.stringify(status, null, 2)}\n`);
    } else {
      out(
        `desktop helper (${status.target ?? "unsupported"}): ${status.source} [${status.digestState}]\n` +
          `  ${status.detail}\n`,
      );
    }
    return 0;
  }

  errOut(
    `${verb ? `unknown desktop helper verb "${verb}". ` : ""}Expected: install | status.\n${DESKTOP_HELPER_USAGE}`,
  );
  return 2;
}
