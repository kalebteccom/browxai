// `browxai desktop` CLI subcommand dispatcher (RFC 0016):
//   - `helper install|status` for pinned Linux and Windows desktop helpers
//   - `permissions [--json]` for operator-run macOS Accessibility / Screen Recording checks

import {
  connectMacosHelper,
  type DesktopDriver,
  type DesktopPermissions,
} from "../engine/index.js";
import { DESKTOP_HELPER_USAGE, runDesktopHelper } from "./desktop-helper.js";

export const DESKTOP_USAGE = `Desktop engine setup and helper management (RFC 0016).

Usage: browxai desktop <subcommand>

  helper install [--json]   install the pinned desktop helper for Linux/Windows
  helper status [--json]    show helper presence and SHA-256 verification state
  permissions [--json]      check and request macOS Accessibility and Screen Recording
                            permissions (operator-run only; never touches TCC or tccutil)

Run \`browxai desktop helper --help\` for helper options.
`;

export interface DesktopCliDeps {
  platform?: NodeJS.Platform;
  connect?: () => Promise<DesktopDriver>;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

function formatState(name: string, value: boolean | "not-applicable", guidance: string): string {
  if (value === true) return `  ${name}: granted\n`;
  if (value === "not-applicable") return `  ${name}: not-applicable\n`;
  return `  ${name}: not granted (${guidance})\n`;
}

function parsePermissionsFlags(rest: readonly string[]): { json: boolean } | null {
  let json = false;
  for (const flag of rest) {
    if (flag === "--json" && !json) json = true;
    else return null;
  }
  return { json };
}

async function runDesktopPermissions(
  rest: readonly string[],
  deps: DesktopCliDeps,
): Promise<number> {
  const stdout = deps.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s: string) => process.stderr.write(s));
  const parsed = parsePermissionsFlags(rest);
  if (!parsed) {
    stderr(DESKTOP_USAGE);
    return 2;
  }

  const platform = deps.platform ?? process.platform;
  if (platform !== "darwin") {
    const permissions: DesktopPermissions = {
      accessibility: "not-applicable",
      screenRecording: "not-applicable",
    };
    if (parsed.json) {
      stdout(JSON.stringify({ ok: true, platform, permissions }, null, 2) + "\n");
    } else {
      stdout(`desktop permissions: macOS TCC grants are not applicable on ${platform}.\n`);
    }
    return 0;
  }

  const connect = deps.connect ?? (() => connectMacosHelper());
  let driver: DesktopDriver;
  try {
    driver = await connect();
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      stdout(JSON.stringify({ ok: false, platform, error }, null, 2) + "\n");
    } else {
      stderr(`browxai desktop permissions: ${error}\n`);
    }
    return 1;
  }

  try {
    const hello = await driver.hello();
    const permissions = await driver.requestPermissions();
    const ok = permissions.accessibility === true && permissions.screenRecording === true;
    if (parsed.json) {
      stdout(
        JSON.stringify(
          { ok, platform, helperVersion: hello.helperVersion, permissions },
          null,
          2,
        ) + "\n",
      );
    } else {
      stdout(`Browxai Desktop Helper v${hello.helperVersion} permissions:\n`);
      stdout(
        formatState(
          "Accessibility",
          permissions.accessibility,
          "enable Browxai Desktop Helper in System Settings > Privacy & Security > Accessibility",
        ),
      );
      stdout(
        formatState(
          "Screen Recording",
          permissions.screenRecording,
          "enable Browxai Desktop Helper in System Settings > Privacy & Security > Screen & System Audio Recording",
        ),
      );
    }
    return ok ? 0 : 1;
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    if (parsed.json) {
      stdout(JSON.stringify({ ok: false, platform, error }, null, 2) + "\n");
    } else {
      stderr(`browxai desktop permissions: ${error}\n`);
    }
    return 1;
  } finally {
    await driver.close().catch(() => undefined);
  }
}

/** Run `browxai desktop <subcommand>`. */
export async function runDesktop(
  args: readonly string[],
  deps: DesktopCliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s: string) => process.stderr.write(s));
  const [sub, ...rest] = args;
  if (sub === "helper") {
    if (rest.includes("--help") || rest.includes("-h")) {
      stdout(DESKTOP_HELPER_USAGE);
      return 0;
    }
    return runDesktopHelper(rest);
  }
  if (sub === "permissions") {
    return runDesktopPermissions(rest, deps);
  }
  stderr(`${sub ? `unknown desktop subcommand "${sub}". ` : ""}${DESKTOP_USAGE}`);
  return 2;
}
