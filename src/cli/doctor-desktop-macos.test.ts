import { describe, expect, it } from "vitest";
import {
  DESKTOP_HELPER_APP_REL,
  DESKTOP_HELPER_BUNDLE_ID,
  macosDesktopHelperRows,
} from "./doctor-desktop-macos.js";
import type { CommandRunner } from "./macos-app.js";

const APP = "/Applications/Browxai.app";
const EXEC = `${APP}/Contents/Resources/node/bin/node`;
const HELPER = `${APP}/${DESKTOP_HELPER_APP_REL}`;

function fakeRunner(opts: {
  macosVersion?: string;
  helperTeam?: string;
  appTeam?: string;
  helperId?: string;
  runtime?: boolean;
  verifyStatus?: number;
}): CommandRunner {
  const macosVersion = opts.macosVersion ?? "14.6.1";
  const appTeam = opts.appTeam ?? "TEAM123456";
  const helperTeam = opts.helperTeam ?? appTeam;
  const helperId = opts.helperId ?? DESKTOP_HELPER_BUNDLE_ID;
  const flags = opts.runtime === false ? "flags=0x0(none)" : "flags=0x10000(runtime)";
  return (file, args) => {
    if (file === "/usr/bin/sw_vers") return { status: 0, stdout: `${macosVersion}\n`, stderr: "" };
    if (file === "/usr/bin/plutil") {
      const target = args.at(-1) ?? "";
      const key = args[1];
      if (target === `${APP}/Contents/Info.plist` && key === "CFBundleIdentifier") {
        return { status: 0, stdout: "com.kalebtec.browxai\n", stderr: "" };
      }
      if (target === `${HELPER}/Contents/Info.plist` && key === "CFBundleShortVersionString") {
        return { status: 0, stdout: "0.9.0\n", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: "" };
    }
    if (file === "/usr/bin/codesign") {
      if (args[0] === "--verify") {
        return { status: opts.verifyStatus ?? 0, stdout: "", stderr: "" };
      }
      const target = args.at(-1) ?? "";
      if (target === APP) {
        return {
          status: 0,
          stdout: "",
          stderr: `Identifier=com.kalebtec.browxai\nTeamIdentifier=${appTeam}\nCodeDirectory v=20500 ${flags}\n`,
        };
      }
      if (target === HELPER) {
        return {
          status: 0,
          stdout: "",
          stderr: `Identifier=${helperId}\nTeamIdentifier=${helperTeam}\nCodeDirectory v=20500 ${flags}\n`,
        };
      }
    }
    return { status: 1, stdout: "", stderr: "" };
  };
}

describe("macosDesktopHelperRows", () => {
  it("passes when macOS >= 14, helper is signed with matching team, and both permissions are granted", async () => {
    const rows = await macosDesktopHelperRows({
      execPath: EXEC,
      run: fakeRunner({}),
      exists: (p) => p === HELPER,
      socketPath: "/tmp/test.sock",
      probeHelper: async () => ({
        protocol: 1,
        helperVersion: "0.1.0",
        platform: "macos",
        osVersion: "14.6.1",
        permissions: { accessibility: true, screenRecording: true },
        stopped: false,
      }),
    });
    expect(rows.every((r) => r.ok && !r.warn)).toBe(true);
    expect(rows.some((r) => r.detail.includes("macOS 14.6.1"))).toBe(true);
    expect(rows.some((r) => r.detail.includes("signed, hardened, verified"))).toBe(true);
    expect(rows.some((r) => r.detail.includes("Accessibility permission granted"))).toBe(true);
    expect(rows.some((r) => r.detail.includes("Screen Recording permission granted"))).toBe(true);
  });

  it("warns on macOS < 14, team mismatch, and missing permissions without failing doctor", async () => {
    const rows = await macosDesktopHelperRows({
      execPath: EXEC,
      run: fakeRunner({ macosVersion: "13.6", helperTeam: "OTHER99999" }),
      exists: (p) => p === HELPER,
      socketPath: "/tmp/test.sock",
      probeHelper: async () => ({
        protocol: 1,
        helperVersion: "0.1.0",
        platform: "macos",
        osVersion: "13.6",
        permissions: { accessibility: false, screenRecording: false },
        stopped: false,
      }),
    });
    expect(rows.every((r) => r.ok)).toBe(true);
    expect(rows.filter((r) => r.warn).length).toBe(4);
    expect(rows.some((r) => r.warn && r.detail.includes("below 14.0"))).toBe(true);
    expect(rows.some((r) => r.warn && r.detail.includes("differs from app team"))).toBe(true);
    expect(
      rows.some((r) => r.warn && r.detail.includes("Accessibility permission is not granted")),
    ).toBe(true);
    expect(
      rows.some((r) => r.warn && r.detail.includes("Screen Recording permission is not granted")),
    ).toBe(true);
  });
});
