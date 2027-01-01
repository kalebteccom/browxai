// Signed helper bundle checks before a macos-app session starts the helper.
// plutil, codesign, open and realpath are fakes, so nothing runs.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  launchVerifiedMacosHelper,
  MACOS_DESKTOP_HELPER_APP_REL,
  macosHelperCommandEnv,
  stopMarkerPresent,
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
  appSigningId?: string;
  appAdhoc?: boolean;
  appRuntime?: boolean;
  verifyStatus?: number;
  openStatus?: number;
  realHelper?: string | Error;
}

function fake(f: Fake = {}): { deps: MacosHelperBundleDeps; calls: [string, string[]][] } {
  const calls: [string, string[]][] = [];
  const appTeam = f.appTeam ?? "TEAM123456";
  const helperTeam = f.helperTeam ?? appTeam;
  const sig = (id: string, team: string, adhoc = false, runtime = true) =>
    `Identifier=${id}\n${adhoc ? "Signature=adhoc\nTeamIdentifier=not set" : `TeamIdentifier=${team}`}\n` +
    `CodeDirectory v=20500 ${runtime ? "flags=0x10000(runtime)" : "flags=0x0(none)"}\n`;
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
      if (target === APP) {
        const appSig = sig(
          f.appSigningId ?? "com.kalebtec.browxai",
          appTeam,
          f.appAdhoc,
          f.appRuntime !== false,
        );
        return { status: 0, stdout: "", stderr: appSig };
      }
      if (target === HELPER) {
        const id = f.signingId ?? "com.kalebtec.browxai.desktop-helper";
        return {
          status: 0,
          stdout: "",
          stderr: sig(id, helperTeam, f.adhoc, f.runtime !== false),
        };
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
    [
      "a permission error resolving the helper bundle",
      { realHelper: Object.assign(new Error("permission denied"), { code: "EACCES" }) },
      "could not resolve Browxai Desktop Helper.app inside Browxai.app (EACCES)",
    ],
    ["another app around the daemon", { appId: "com.example.other" }, "is not Browxai.app"],
    ["a wrong helper Info.plist id", { helperId: "com.example.helper" }, "helper bundle id"],
    ["a wrong signing identifier", { signingId: "com.example.helper" }, "signing identifier"],
    ["a team that differs from the app", { helperTeam: "OTHER12345" }, "team differs"],
    ["an ad hoc signature", { adhoc: true }, "no Developer ID team"],
    ["no hardened runtime", { runtime: false }, "hardened runtime"],
    ["a failing strict verify", { verifyStatus: 1 }, "does not verify"],
    [
      "an app signed as something else",
      { appSigningId: "com.example.app" },
      'Browxai.app is not signed as com.kalebtec.browxai (got "com.example.app")',
    ],
    ["an ad hoc signed app", { appAdhoc: true }, "Browxai.app is not signed"],
    ["an app without the hardened runtime", { appRuntime: false }, "Browxai.app is not signed"],
  ];
  it.each(refusals)("refuses %s", async (_name, f, reason) => {
    const res = await verifyMacosHelperBundle(fake(f).deps);
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.reason).toContain(reason);
  });

  it("surfaces command timeout and spawn errors instead of saying the bundle is unsigned", async () => {
    const timeoutDeps = fake().deps;
    const origRun = timeoutDeps.run!;
    const resTimeout = await verifyMacosHelperBundle({
      ...timeoutDeps,
      run: async (file, args) => {
        if (file === "/usr/bin/codesign" && args[0] === "-dv" && args.at(-1) === HELPER) {
          return {
            status: null,
            stdout: "",
            stderr: "",
            timedOut: true,
            error: "Command timed out",
          };
        }
        return origRun(file, args);
      },
    });
    expect(resTimeout.ok).toBe(false);
    expect(resTimeout.ok ? "" : resTimeout.reason).toContain(
      "could not inspect the helper signature: timed out (Command timed out)",
    );

    const resSpawn = await verifyMacosHelperBundle({
      ...timeoutDeps,
      run: async (file, args) => {
        if (file === "/usr/bin/plutil") {
          return { status: null, stdout: "", stderr: "", error: "spawn /usr/bin/plutil ENOENT" };
        }
        return origRun(file, args);
      },
    });
    expect(resSpawn.ok).toBe(false);
    expect(resSpawn.ok ? "" : resSpawn.reason).toContain(
      "could not read Browxai.app Info.plist: spawn /usr/bin/plutil ENOENT",
    );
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

  it("reports a LaunchServices timeout or spawn error", async () => {
    const { deps } = fake();
    const origRun = deps.run!;
    await expect(
      launchVerifiedMacosHelper({
        ...deps,
        run: async (file, args) => {
          if (file === "/usr/bin/open") {
            return { status: null, stdout: "", stderr: "", timedOut: true, error: "killed" };
          }
          return origRun(file, args);
        },
      }),
    ).rejects.toThrow("LaunchServices did not start the helper: timed out (killed)");
  });
});

describe("macosHelperCommandEnv", () => {
  it("passes a fixed PATH and only the allowlisted variables", () => {
    const env = macosHelperCommandEnv({
      PATH: "/evil/bin:/usr/bin",
      HOME: "/Users/t",
      USER: "t",
      LOGNAME: "t",
      TMPDIR: "/var/folders/x/T/",
      BROWX_DESKTOP_HUMAN_IDLE_MS: "2000",
      BROWX_SECRET_TOKEN: "s3cret",
      NODE_OPTIONS: "--require /tmp/x.js",
      DYLD_INSERT_LIBRARIES: "/tmp/x.dylib",
    });
    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/t",
      USER: "t",
      LOGNAME: "t",
      TMPDIR: "/var/folders/x/T/",
      BROWX_DESKTOP_HUMAN_IDLE_MS: "2000",
    });
  });

  it("leaves out variables that are not set", () => {
    expect(macosHelperCommandEnv({ HOME: "/Users/t" })).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/Users/t",
    });
  });
});

describe.skipIf(process.platform === "win32")("stopMarkerPresent", () => {
  const dir = mkdtempSync(join(tmpdir(), "browxai-stop-marker-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("is false only when nothing is there", async () => {
    await expect(stopMarkerPresent(join(dir, "absent"))).resolves.toBe(false);
  });

  it("is true for a file at the path", async () => {
    writeFileSync(join(dir, "marker"), "x");
    await expect(stopMarkerPresent(join(dir, "marker"))).resolves.toBe(true);
  });

  it("fails toward stopped on ENOTDIR", async () => {
    writeFileSync(join(dir, "plain"), "x");
    await expect(stopMarkerPresent(join(dir, "plain", "marker"))).resolves.toBe(true);
  });

  it("fails toward stopped on ELOOP", async () => {
    symlinkSync(join(dir, "loop"), join(dir, "loop"));
    await expect(stopMarkerPresent(join(dir, "loop", "marker"))).resolves.toBe(true);
  });

  it("is false for a missing file in an existing directory", async () => {
    mkdirSync(join(dir, "run"));
    await expect(stopMarkerPresent(join(dir, "run", "marker"))).resolves.toBe(false);
  });
});
