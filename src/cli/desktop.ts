// `browxai desktop` CLI subcommand dispatcher (RFC 0016):
//   - `permissions [--json]`: operator-run macOS Accessibility and Screen
//     Recording check/prompt on Browxai Desktop Helper (never touches TCC or
//     invokes tccutil).
//   - `helper <install|status> [--json]`: install or inspect the pinned native
//     desktop helper for Linux or Windows.

import {
  connectMacosHelper,
  type DesktopDriver,
  type DesktopPermissions,
} from "../engine/index.js";
import { DESKTOP_HELPER_USAGE, runDesktopHelper } from "./desktop-helper.js";

export const DESKTOP_USAGE =
  "usage: browxai desktop <permissions|helper> [args]\n" +
  "  permissions [--json]\n" +
  "    Check and request macOS Accessibility and Screen Recording permissions for\n" +
  "    Browxai Desktop Helper. Operator-run only: browxai never edits TCC or runs tccutil.\n" +
  "  helper <install|status> [--json]\n" +
  "    Install or inspect the pinned native desktop helper for Linux or Windows.\n";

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

function parsePermissionsArgs(args: readonly string[]): { json: boolean } | null {
  if (args[0] !== "permissions") return null;
  let json = false;
  for (const flag of args.slice(1)) {
    if (flag === "--json" && !json) json = true;
    else return null;
  }
  return { json };
}

/** Run `browxai desktop <subcommand>`. Exit 0 on success, 1 on missing grants/helper/error, 2 on bad args. */
export async function runDesktop(
  args: readonly string[],
  deps: DesktopCliDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((s: string) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s: string) => process.stderr.write(s));

  if (args[0] === "helper") {
    const rest = args.slice(1);
    if (rest.includes("--help") || rest.includes("-h")) {
      stdout(DESKTOP_HELPER_USAGE);
      return 0;
    }
    return runDesktopHelper(rest, { stdout, stderr });
  }

  const parsed = parsePermissionsArgs(args);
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
          {
            ok,
            platform,
            helperVersion: hello.helperVersion,
            permissions,
          },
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
