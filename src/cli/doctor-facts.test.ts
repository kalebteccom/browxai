import { describe, expect, it } from "vitest";
import { findingsFrom } from "../doctor/findings-from.js";
import { loadFindingsRegistry } from "../doctor/findings-registry.js";
import type { Check } from "./doctor.js";
import {
  attachFindingCodes,
  collectDoctorState,
  parseLaunchctlRunning,
  probeCommandPath,
} from "./doctor-facts.js";
import { resolveFindings } from "./doctor-findings.js";

const REGISTRY = loadFindingsRegistry();

describe("probeCommandPath", () => {
  it("distinguishes onPath, shadowed, and missing, while skipping transient runner dirs", () => {
    const own = ["/opt/browxai/dist/cli.js"];
    expect(
      probeCommandPath({
        pathValue: "/project/node_modules/.bin:/usr/local/bin",
        platform: "darwin",
        own,
        lookup: (p) =>
          p === "/project/node_modules/.bin/browxai"
            ? "/other/bin/browxai"
            : p === "/usr/local/bin/browxai"
              ? "/opt/browxai/dist/cli.js"
              : undefined,
      }),
    ).toEqual({ onPath: true, shadowed: false, winningPath: "/opt/browxai/dist/cli.js" });

    expect(
      probeCommandPath({
        pathValue: "/usr/local/bin:/opt/bin",
        platform: "linux",
        own,
        lookup: (p) => (p === "/usr/local/bin/browxai" ? "/other/browxai" : undefined),
      }),
    ).toEqual({ onPath: false, shadowed: true, winningPath: "/other/browxai" });

    expect(
      probeCommandPath({
        pathValue: "/usr/local/bin",
        platform: "linux",
        own,
        lookup: () => undefined,
      }),
    ).toEqual({ onPath: false, shadowed: false });

    expect(
      probeCommandPath({
        pathValue: "C:\\bin",
        platform: "win32",
        own,
        lookup: () => undefined,
      }),
    ).toEqual({});
  });
});

describe("parseLaunchctlRunning", () => {
  it("reads only top-level single-tab state lines and ignores nested endpoint state", () => {
    const nestedOnly =
      "gui/501/com.kalebtec.browxai.agent = {\n\t\tstate = running\n\tstate = waiting\n}\n";
    expect(parseLaunchctlRunning(0, nestedOnly)).toBe(false);

    const running = "gui/501/com.kalebtec.browxai.agent = {\n\tstate = running\n\tpid = 4242\n}\n";
    expect(parseLaunchctlRunning(0, running)).toBe(true);
    expect(parseLaunchctlRunning(113, "Could not find service")).toBe(false);
    expect(parseLaunchctlRunning(null, "")).toBeUndefined();
  });
});

describe("collectDoctorState + findingsFrom", () => {
  const emptyClients = {
    platform: "linux" as const,
    home: "/nonexistent-home-for-test",
    env: {},
    exists: () => false,
  };

  it("raises step-mapped findings before first setup and clears consent once recorded", () => {
    const fresh = collectDoctorState({
      platform: "linux",
      nodeMajor: 22,
      distCliExists: true,
      installKind: "npm",
      workspaceWritable: true,
      browserAvailable: false,
      enabledCapabilities: new Set(["read", "navigation", "action", "human"]),
      savedListNarrows: false,
      desktopRows: [],
      commandPath: { onPath: false, shadowed: false },
      env: {},
      clientSystem: emptyClients,
      readRecord: () => ({ state: "absent" }),
    });
    expect(fresh.completedOnce).toBe(false);
    expect(findingsFrom(REGISTRY, fresh.facts, "cli").map((f) => f.code)).toEqual([
      "command.not-on-path",
      "client.none-connected",
      "consent.pending",
      "browser.unavailable",
    ]);

    const done = collectDoctorState({
      platform: "linux",
      nodeMajor: 22,
      distCliExists: true,
      installKind: "npm",
      workspaceWritable: true,
      browserAvailable: true,
      enabledCapabilities: new Set(["read", "navigation", "action", "human"]),
      savedListNarrows: false,
      desktopRows: [],
      commandPath: { onPath: true, shadowed: false },
      env: {},
      clientSystem: emptyClients,
      readRecord: () => ({
        state: "ok",
        record: {
          version: 1,
          consent: {
            defaultsVersion: 1,
            desktopApps: false,
            by: "cli",
            at: "2026-12-08T00:00:00Z",
          },
          completedOnce: { by: "cli", at: "2026-12-08T00:00:00Z" },
        },
      }),
    });
    expect(done.completedOnce).toBe(true);
    expect(findingsFrom(REGISTRY, done.facts, "cli").map((f) => f.code)).toEqual([
      "client.none-connected",
    ]);
  });

  it("raises macOS service, desktop, and credentials provider findings from probe details", () => {
    const state = collectDoctorState({
      platform: "darwin",
      nodeMajor: 22,
      distCliExists: true,
      installKind: "app",
      macosApp: {
        row: { name: "macos-app", ok: true, warn: true, detail: "no daemon" },
        app: "/Applications/Browxai.app",
        launcher: "/Applications/Browxai.app/Contents/MacOS/browxai-launcher",
        signatureValid: true,
        loginAgent: "registered",
        daemonReachable: false,
      },
      workspaceWritable: true,
      browserAvailable: true,
      enabledCapabilities: new Set(["read", "native-desktop", "credentials"]),
      savedListNarrows: true,
      desktopRows: [
        { name: "desktop", ok: true, warn: true, detail: "desktop helper is not answering" },
        {
          name: "desktop",
          ok: true,
          warn: true,
          detail: "macOS Accessibility permission is not granted to desktop helper",
        },
        {
          name: "desktop",
          ok: true,
          warn: true,
          detail: "macOS Screen Recording permission is not granted to desktop helper",
        },
      ],
      commandPath: { onPath: false, shadowed: true, winningPath: "/other/browxai" },
      env: { BROWX_CREDENTIALS_PROVIDER: "1password", PATH: "/usr/bin" },
      clientSystem: { ...emptyClients, platform: "darwin" },
      readRecord: () => ({ state: "absent" }),
      run: () => ({ status: 0, stdout: "\tstate = running\n", stderr: "" }),
      lookupBinary: () => undefined,
    });
    expect(state.providerName).toBe("1password");
    expect(state.detailsByCode["command.shadowed"]).toEqual(["/other/browxai"]);
    expect(findingsFrom(REGISTRY, state.facts, "cli").map((f) => f.code)).toEqual([
      "command.shadowed",
      "service.not-answering",
      "helper.not-running",
      "permission.accessibility-missing",
      "permission.screen-recording-missing",
      "client.none-connected",
      "consent.pending",
      "settings.saved-list-narrows",
      "desktop.no-apps-listed",
      "credentials.provider-missing",
    ]);
  });

  it("attaches finding codes to matching failing or warning check rows", () => {
    const checks: Check[] = [
      { name: "node", ok: false, detail: "v20.0.0", fix: "upgrade" },
      { name: "chrome", ok: false, detail: "missing", fix: "install" },
      { name: "workspace", ok: true, detail: "/w (writable)" },
    ];
    const specs = findingsFrom(
      REGISTRY,
      {
        platform: "linux",
        "install.kind": "npm",
        "node.major": 20,
        "browser.available": false,
        "workspace.writable": true,
      },
      "cli",
    );
    const attached = attachFindingCodes(checks, resolveFindings(specs, "en"));
    expect([...attached].sort()).toEqual(["browser.unavailable", "install.node-too-old"]);
    expect(checks[0]!.findingCode).toBe("install.node-too-old");
    expect(checks[1]!.findingCode).toBe("browser.unavailable");
    expect(checks[2]!.findingCode).toBeUndefined();
  });
});
