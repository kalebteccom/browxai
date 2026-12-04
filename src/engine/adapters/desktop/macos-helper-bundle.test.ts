// Signed helper bundle checks before a macos-app session starts the helper.
// plutil, codesign, open and realpath are fakes, so nothing runs.

import { describe, expect, it } from "vitest";
import {
  launchVerifiedMacosHelper,
  MACOS_DESKTOP_HELPER_APP_REL,
  verifyMacosHelperBundle,
  type MacosCommandRunner,
  type MacosHelperBundleDeps,
} from "./macos-helper-bundle.js";

const APP = "/Applications/Browxai.app";
const EXEC = `${APP}/Contents/Resources/node/bin/node`;
const HELPER = `${APP}/${MACOS_DESKTOP_HELPER_APP_REL}`;

interface Fake {
  appId?: string;
  helperId?: string;
  signingId?: string;
  appTeam?: string;
  helperTeam?: string;
  adhoc?: boolean;
  runtime?: boolean;
  verifyStatus?: number;
  openStatus?: number;
  realHelper?: string | Error;
}

function fake(f: Fake = {}): { deps: MacosHelperBundleDeps; calls: [string, string[]][] } {
  const calls: [string, string[]][] = [];
  const appTeam = f.appTeam ?? "TEAM123456";
  const helperTeam = f.helperTeam ?? appTeam;
  const flags = f.runtime === false ? "flags=0x0(none)" : "flags=0x10000(runtime)";
  const sig = (id: string, team: string) =>
    `Identifier=${id}\n${f.adhoc ? "Signature=adhoc\nTeamIdentifier=not set" : `TeamIdentifier=${team}`}\nCodeDirectory v=20500 ${flags}\n`;
  const run: MacosCommandRunner = async (file, args) => {
    calls.push([file, [...args]]);
    const target = args.at(-1) ?? "";
    if (file === "/usr/bin/plutil") {
      if (target === `${APP}/Contents/Info.plist`) {
        return { status: 0, stdout: `${f.appId ?? "com.kalebtec.browxai"}\n`, stderr: "" };
      }
      if (target === `${HELPER}/Contents/Info.plist`) {
        return {
          status: 0,
          stdout: `${f.helperId ?? "com.kalebtec.browxai.desktop-helper"}\n`,
          stderr: "",
        };
      }
    }
    if (file === "/usr/bin/codesign") {
      if (args[0] === "--verify") return { status: f.verifyStatus ?? 0, stdout: "", stderr: "" };
      if (target === APP)
        return { status: 0, stdout: "", stderr: sig("com.kalebtec.browxai", appTeam) };
      if (target === HELPER) {
        const id = f.signingId ?? "com.kalebtec.browxai.desktop-helper";
        return { status: 0, stdout: "", stderr: sig(id, helperTeam) };
      }
    }
    if (file === "/usr/bin/open") {
      return {
        status: f.openStatus ?? 0,
        stdout: "",
        stderr: f.openStatus ? "LSOpen failed\n" : "",
      };
    }
    return { status: 1, stdout: "", stderr: "" };
  };
  const realpath = async (p: string) => {
    if (p === HELPER && f.realHelper !== undefined) {
      if (f.realHelper instanceof Error) throw f.realHelper;
      return f.realHelper;
    }
    return p;
  };
  return { deps: { execPath: EXEC, run, realpath }, calls };
}

describe("verifyMacosHelperBundle", () => {
  it("accepts the signed helper nested in the running Browxai.app", async () => {
    const { deps } = fake();
    await expect(verifyMacosHelperBundle(deps)).resolves.toEqual({ ok: true, helperApp: HELPER });
  });

  it("refuses when node does not run from an app bundle, and runs nothing", async () => {
    const { deps, calls } = fake();
    const res = await verifyMacosHelperBundle({ ...deps, execPath: "/opt/homebrew/bin/node" });
    expect(res).toEqual({ ok: false, reason: "browxai is not running from Browxai.app" });
    expect(calls).toEqual([]);
  });

  const refusals: [string, Fake, string][] = [
    ["a symlinked helper path", { realHelper: "/tmp/evil/Helper.app" }, "passes a symlink"],
    ["a missing helper bundle", { realHelper: new Error("ENOENT") }, "is missing"],
    ["another app around the daemon", { appId: "com.example.other" }, "is not Browxai.app"],
    ["a wrong helper Info.plist id", { helperId: "com.example.helper" }, "helper bundle id"],
    ["a wrong signing identifier", { signingId: "com.example.helper" }, "signing identifier"],
    ["a team that differs from the app", { helperTeam: "OTHER12345" }, "team differs"],
    ["an ad hoc signature", { adhoc: true }, "no Developer ID team"],
    ["no hardened runtime", { runtime: false }, "hardened runtime"],
    ["a failing strict verify", { verifyStatus: 1 }, "does not verify"],
  ];
  it.each(refusals)("refuses %s", async (_name, f, reason) => {
    const res = await verifyMacosHelperBundle(fake(f).deps);
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.reason).toContain(reason);
  });
});

describe("launchVerifiedMacosHelper", () => {
  it("starts the verified bundle through LaunchServices with fixed arguments", async () => {
    const { deps, calls } = fake();
    await launchVerifiedMacosHelper(deps);
    const opens = calls.filter(([file]) => file === "/usr/bin/open");
    expect(opens).toEqual([
      ["/usr/bin/open", ["-g", "-j", HELPER, "--args", "serve", "--managed"]],
    ]);
  });

  it("never calls open when the bundle check refuses", async () => {
    const { deps, calls } = fake({ helperTeam: "OTHER12345" });
    await expect(launchVerifiedMacosHelper(deps)).rejects.toThrow("team differs");
    expect(calls.some(([file]) => file === "/usr/bin/open")).toBe(false);
  });

  it("reports a LaunchServices failure", async () => {
    const { deps } = fake({ openStatus: 1 });
    await expect(launchVerifiedMacosHelper(deps)).rejects.toThrow(
      "LaunchServices did not start the helper: LSOpen failed",
    );
  });
});
