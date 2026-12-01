// `browxai doctor` Linux desktop helper rows (RFC 0016 section 11).
//
// Checks helper binary presence and SHA-256 digest against the pin, X11 vs
// Wayland session type, AT-SPI2 accessibility bus reachability and version.
// Every row is informational, passing or a warning; none fails doctor.

import { execFileSync } from "node:child_process";
import type { Check } from "./doctor.js";
import {
  desktopHelperStatus,
  type InstallHelperDeps,
} from "../engine/adapters/desktop/helper-installer.js";
import { realHelperContext } from "../engine/adapters/desktop/helper-layout.js";

const NAME = "desktop";

const pass = (detail: string): Check => ({ name: NAME, ok: true, detail });
const info = (detail: string): Check => ({ name: NAME, ok: true, info: true, detail });
const warn = (detail: string, fix: string): Check => ({
  name: NAME,
  ok: true,
  warn: true,
  detail,
  fix,
});

export type LinuxProbeRunner = (cmd: string, args: readonly string[]) => string;

export interface LinuxDoctorDeps extends Omit<InstallHelperDeps, "fetcher"> {
  env?: NodeJS.ProcessEnv;
  run?: LinuxProbeRunner;
}

const defaultRun: LinuxProbeRunner = (cmd, args) =>
  execFileSync(cmd, [...args], {
    timeout: 2_500,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

/** Build the Linux-specific doctor rows for `linux-app` (RFC 0016 section 11). */
export async function linuxDesktopHelperRows(deps: LinuxDoctorDeps = {}): Promise<Check[]> {
  const baseCtx = deps.ctx ?? realHelperContext();
  const ctx = deps.ctx ? baseCtx : { ...baseCtx, env: deps.env ?? baseCtx.env };
  const env = ctx.env;
  const run = deps.run ?? defaultRun;
  const rows: Check[] = [];

  // 1. Helper binary + SHA-256 digest.
  const status = await desktopHelperStatus({ ctx, arch: deps.arch, pins: deps.pins });
  if (status.source === "override") {
    rows.push(pass(`helper override: ${status.path} (BROWX_DESKTOP_HELPER_PATH)`));
  } else if (status.source === "installed" && status.digestState === "match") {
    rows.push(pass(`helper: ${status.detail}`));
  } else if (status.source === "installed" && status.digestState === "mismatch") {
    rows.push(warn(status.detail, "reinstall with `browxai desktop helper install`"));
  } else if (status.source === "installed") {
    rows.push(info(status.detail));
  } else {
    rows.push(
      warn(
        `helper: ${status.detail}`,
        "run `browxai desktop helper install` once a release is published, or set BROWX_DESKTOP_HELPER_PATH",
      ),
    );
  }

  // 2. Session type (X11, Xwayland, or Wayland-only).
  const display = env.DISPLAY?.trim() ?? "";
  const wayland = env.WAYLAND_DISPLAY?.trim() ?? "";
  const sessionType = env.XDG_SESSION_TYPE?.trim().toLowerCase() ?? "";
  if (display && (wayland || sessionType === "wayland")) {
    rows.push(
      info(`session type: Wayland with Xwayland (DISPLAY=${display}); X11 windows reachable`),
    );
  } else if (display) {
    rows.push(pass(`session type: X11 (DISPLAY=${display})`));
  } else if (wayland || sessionType === "wayland") {
    rows.push(
      warn(
        "session type: Wayland with no X11 DISPLAY (Wayland portal backend not built yet)",
        "run under X11 or Xwayland with DISPLAY set",
      ),
    );
  } else {
    rows.push(
      warn(
        "session type: no DISPLAY or WAYLAND_DISPLAY set",
        "start an X11 session or run under Xvfb with DISPLAY set",
      ),
    );
  }

  // 3. AT-SPI2 accessibility bus reachability and version.
  const dbusAddr = env.DBUS_SESSION_BUS_ADDRESS?.trim() ?? "";
  if (!dbusAddr) {
    rows.push(
      warn(
        "accessibility bus: DBUS_SESSION_BUS_ADDRESS is unset",
        "run inside a desktop D-Bus session (or `dbus-run-session` in headless CI)",
      ),
    );
  } else {
    try {
      const raw = run("dbus-send", [
        "--session",
        "--dest=org.a11y.Bus",
        "--print-reply=literal",
        "/org/a11y/bus",
        "org.a11y.Bus.GetAddress",
      ]).trim();
      if (raw.includes("unix:")) {
        rows.push(pass("accessibility bus: reachable via org.a11y.Bus"));
      } else {
        rows.push(
          warn(
            "accessibility bus: org.a11y.Bus returned an empty address",
            "ensure at-spi2-core is installed and running in this session",
          ),
        );
      }
    } catch {
      rows.push(
        warn(
          "accessibility bus: could not query org.a11y.Bus.GetAddress",
          "install at-spi2-core and dbus-daemon, and start the session accessibility bus",
        ),
      );
    }
  }

  // 4. AT-SPI package / daemon version (informational).
  try {
    const ver = run("dpkg-query", ["-W", "-f=${Version}", "at-spi2-core"]).trim();
    if (ver) rows.push(info(`AT-SPI version: at-spi2-core ${ver}`));
  } catch {
    rows.push(
      info("AT-SPI version: unknown (dpkg-query unavailable or at-spi2-core not installed)"),
    );
  }

  return rows;
}

/** Alias for `linuxDesktopHelperRows`. */
export const linuxDesktopDoctorRows = linuxDesktopHelperRows;
