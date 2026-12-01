// Unit tests for `browxai doctor` Linux desktop helper rows.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { linuxDesktopDoctorRows } from "./doctor-desktop-linux.js";
import type { HelperLayoutContext } from "../engine/adapters/desktop/helper-layout.js";
import { HELPER_PATH_ENV } from "../engine/adapters/desktop/helper-pins.js";

const temps: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-doc-linux-"));
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  temps.push(dir);
  return dir;
}

function testUid(): number | undefined {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return uid === 0 ? undefined : uid;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("linuxDesktopDoctorRows", () => {
  it("reports passing rows when override binary, X11 DISPLAY and AT-SPI2 bus are present", async () => {
    const dir = makeTempDir();
    const bin = join(dir, "browxai-desktop-helper");
    writeFileSync(bin, "stub");
    if (process.platform !== "win32") chmodSync(bin, 0o755);

    const ctx: HelperLayoutContext = {
      env: {
        [HELPER_PATH_ENV]: bin,
        DISPLAY: ":99",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus",
      },
      home: dir,
      platform: "linux",
      uid: testUid(),
    };

    const rows = await linuxDesktopDoctorRows({
      ctx,
      arch: "x64",
      run: (cmd) => {
        if (cmd === "dbus-send") return "   unix:path=/tmp/atspi\n";
        if (cmd === "dpkg-query") return "2.46.0-5\n";
        throw new Error(`unexpected cmd: ${cmd}`);
      },
    });

    expect(rows.every((r) => r.ok)).toBe(true);
    expect(rows.some((r) => r.detail.includes("helper override:"))).toBe(true);
    expect(rows.some((r) => r.detail.includes("session type: X11"))).toBe(true);
    expect(rows.some((r) => r.detail.includes("accessibility bus: reachable"))).toBe(true);
    expect(rows.some((r) => r.detail.includes("at-spi2-core 2.46.0-5"))).toBe(true);
  });

  it("reports Wayland portal session and warns without failing doctor when bus is unset", async () => {
    const dir = makeTempDir();
    const ctx: HelperLayoutContext = {
      env: { WAYLAND_DISPLAY: "wayland-0", XDG_SESSION_TYPE: "wayland" },
      home: dir,
      platform: "linux",
      uid: testUid(),
    };

    const rows = await linuxDesktopDoctorRows({
      ctx,
      arch: "x64",
      run: () => {
        throw new Error("not installed");
      },
    });

    expect(rows.every((r) => r.ok)).toBe(true);
    expect(
      rows.some(
        (r) =>
          r.info &&
          r.detail.includes("session type: Wayland") &&
          r.detail.includes("unverified on a real Wayland compositor"),
      ),
    ).toBe(true);
    expect(rows.some((r) => r.warn && r.detail.includes("desktop portal:"))).toBe(true);
    expect(rows.some((r) => r.warn && r.detail.includes("DBUS_SESSION_BUS_ADDRESS is unset"))).toBe(
      true,
    );
  });

  it("probes org.freedesktop.portal.Desktop and RemoteDesktop version on Wayland sessions", async () => {
    const dir = makeTempDir();
    const ctx: HelperLayoutContext = {
      env: {
        WAYLAND_DISPLAY: "wayland-0",
        XDG_SESSION_TYPE: "wayland",
        DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/bus",
      },
      home: dir,
      platform: "linux",
      uid: testUid(),
    };

    const rows = await linuxDesktopDoctorRows({
      ctx,
      arch: "x64",
      run: (cmd, args) => {
        if (cmd === "dbus-send" && args.includes("org.freedesktop.DBus.NameHasOwner")) {
          return "   boolean true\n";
        }
        if (cmd === "dbus-send" && args.includes("string:org.freedesktop.portal.RemoteDesktop")) {
          return "   variant       uint32 2\n";
        }
        if (cmd === "dbus-send" && args.includes("org.a11y.Bus.GetAddress")) {
          return "   unix:path=/tmp/atspi\n";
        }
        throw new Error("skip");
      },
    });

    expect(rows.every((r) => r.ok)).toBe(true);
    expect(
      rows.some(
        (r) =>
          !r.warn &&
          r.detail.includes("desktop portal: org.freedesktop.portal.Desktop reachable") &&
          r.detail.includes("RemoteDesktop v2"),
      ),
    ).toBe(true);
  });
});
