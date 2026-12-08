import { describe, expect, it } from "vitest";
import type { DoctorFacts } from "../doctor/findings-from.js";
import { createTranslator } from "../i18n/translate.js";
import type { SetupRecord } from "../setup/setup-record-schema.js";
import {
  applicableSteps,
  buildCliDraft,
  computeResumePoint,
  evaluateStep,
  formatDoneLabel,
  formatStampDate,
  isStepRequired,
  openRequiredSteps,
  stepFactsDone,
  type WizardContext,
} from "./setup-model.js";

function baseCtx(over: Partial<WizardContext> = {}): WizardContext {
  const facts: DoctorFacts = {
    platform: "linux",
    "command.onPath": false,
    "browser.available": false,
    "clients.connected": [],
    "capabilities.effective": ["read", "navigation", "action", "human"],
  };
  return {
    platform: "linux",
    deviceKind: "server",
    appInstalled: false,
    desktopEnabled: false,
    facts,
    record: null,
    defaultsVersion: 1,
    choseCliOverApp: false,
    ...over,
  };
}

describe("applicableSteps", () => {
  it("omits app-offer, service, and permissions on a Linux server without desktop", () => {
    expect(
      applicableSteps({
        platform: "linux",
        deviceKind: "server",
        appInstalled: false,
        desktopEnabled: false,
      }),
    ).toEqual(["device", "command", "browser", "clients", "consent", "check"]);
  });

  it("includes app-offer on personal macOS and service when app is installed", () => {
    expect(
      applicableSteps({
        platform: "macos",
        deviceKind: "personal",
        appInstalled: false,
        desktopEnabled: false,
      }),
    ).toEqual(["device", "app-offer", "command", "browser", "clients", "consent", "check"]);

    expect(
      applicableSteps({
        platform: "macos",
        deviceKind: "personal",
        appInstalled: true,
        desktopEnabled: true,
      }),
    ).toEqual([
      "device",
      "app-offer",
      "service",
      "command",
      "browser",
      "clients",
      "consent",
      "permissions",
      "check",
    ]);
  });

  it("omits app-offer on macOS server and omits permissions on Windows", () => {
    expect(
      applicableSteps({
        platform: "macos",
        deviceKind: "server",
        appInstalled: false,
        desktopEnabled: false,
      }),
    ).toEqual(["device", "command", "browser", "clients", "consent", "check"]);

    expect(
      applicableSteps({
        platform: "windows",
        deviceKind: "personal",
        appInstalled: false,
        desktopEnabled: true,
      }),
    ).toEqual(["device", "command", "browser", "clients", "consent", "check"]);
  });
});

describe("stepFactsDone, evaluateStep, and openRequiredSteps", () => {
  it("marks a skipped step as done once reality turns true", () => {
    const record: SetupRecord = {
      version: 1,
      skipped: { browser: { by: "cli", at: "2026-12-06T10:00:00Z" } },
    };
    const missing = evaluateStep("browser", baseCtx({ record }));
    expect(missing).toEqual({ done: false, skipped: true });

    const fixed = evaluateStep(
      "browser",
      baseCtx({
        record,
        facts: { platform: "linux", "browser.available": true },
      }),
    );
    expect(fixed).toEqual({ done: true, skipped: false });
  });

  it("checks permissions by platform only when required", () => {
    expect(
      stepFactsDone(
        "permissions",
        baseCtx({
          platform: "macos",
          facts: {
            platform: "macos",
            "permission.accessibility": true,
            "permission.screenRecording": "held",
          },
        }),
      ),
    ).toBe(true);
    expect(
      stepFactsDone(
        "permissions",
        baseCtx({
          platform: "macos",
          facts: {
            platform: "macos",
            "permission.accessibility": true,
            "permission.screenRecording": "missing",
          },
        }),
      ),
    ).toBe(false);
    expect(
      stepFactsDone(
        "permissions",
        baseCtx({
          platform: "linux",
          facts: { platform: "linux", "desktop.atspiReachable": true },
        }),
      ),
    ).toBe(true);
  });

  it("lists only applicable required steps that remain undone", () => {
    const ctx = baseCtx({
      facts: {
        platform: "linux",
        "command.onPath": true,
        "browser.available": false,
        "clients.connected": [],
      },
      record: {
        version: 1,
        deviceKind: { value: "server", by: "cli", at: "2026-12-06T10:00:00Z" },
      },
    });
    const steps = applicableSteps(ctx);
    expect(openRequiredSteps(steps, ctx)).toEqual(["browser", "consent"]);
    expect(isStepRequired("clients")).toBe(false);
    expect(isStepRequired("app-offer")).toBe(false);
  });
});

describe("computeResumePoint", () => {
  it("opens at the first pending step and reports how many leading steps are done", () => {
    const ctx = baseCtx({
      facts: {
        platform: "linux",
        "command.onPath": true,
        "browser.available": false,
      },
      record: {
        version: 1,
        deviceKind: { value: "server", by: "cli", at: "2026-12-06T10:00:00Z" },
      },
    });
    const steps = applicableSteps(ctx);
    expect(computeResumePoint(steps, ctx)).toEqual({ startIndex: 2, resumedFromDone: 2 });
  });

  it("opens at step 1 for review when every step is already done", () => {
    const ctx = baseCtx({
      facts: {
        platform: "linux",
        "command.onPath": true,
        "browser.available": true,
        "clients.connected": ["cursor"],
      },
      record: {
        version: 1,
        deviceKind: { value: "server", by: "cli", at: "2026-12-06T10:00:00Z" },
        consent: { defaultsVersion: 1, desktopApps: false, by: "app", at: "2026-12-06T10:05:00Z" },
      },
    });
    const steps = applicableSteps(ctx);
    expect(computeResumePoint(steps, ctx)).toEqual({ startIndex: 0, resumedFromDone: 0 });
  });

  it("opens at a skipped required step if no other pending step remains", () => {
    const ctx = baseCtx({
      facts: {
        platform: "linux",
        "command.onPath": true,
        "browser.available": false,
        "clients.connected": ["cursor"],
      },
      record: {
        version: 1,
        deviceKind: { value: "server", by: "cli", at: "2026-12-06T10:00:00Z" },
        consent: { defaultsVersion: 1, desktopApps: false, by: "cli", at: "2026-12-06T10:05:00Z" },
        skipped: { browser: { by: "cli", at: "2026-12-06T10:02:00Z" } },
      },
    });
    const steps = applicableSteps(ctx);
    expect(computeResumePoint(steps, ctx)).toEqual({ startIndex: 2, resumedFromDone: 2 });
  });
});

describe("formatDoneLabel, formatStampDate, and buildCliDraft", () => {
  it("shows app vs cli provenance for person-only steps and Done for fact-backed steps", () => {
    const en = createTranslator("en");
    const es = createTranslator("es");
    const record: SetupRecord = {
      version: 1,
      deviceKind: { value: "personal", by: "cli", at: "2026-12-06T10:02:11Z" },
      consent: { defaultsVersion: 1, desktopApps: false, by: "app", at: "2026-12-06T10:06:02Z" },
    };
    expect(formatStampDate("2026-12-06T10:02:11Z", "en")).toMatch(/6.*December|December.*6/);
    expect(formatStampDate("2026-12-06T10:02:11Z", "es")).toMatch(/6.*diciembre/i);
    expect(
      formatDoneLabel("device", { done: true, skipped: false, doneBy: "cli" }, record, "en", en),
    ).toContain("Done in the command line on ");
    expect(
      formatDoneLabel("consent", { done: true, skipped: false, doneBy: "app" }, record, "en", en),
    ).toBe("Done in the Browxai app");
    expect(
      formatDoneLabel("consent", { done: true, skipped: false, doneBy: "app" }, record, "es", es),
    ).toBe("Hecho en la app Browxai");
    expect(formatDoneLabel("browser", { done: true, skipped: false }, record, "en", en)).toBe(
      "Done",
    );
  });

  it("omits empty selectedClients in buildCliDraft", () => {
    expect(buildCliDraft("clients", { deviceKind: "server", selectedClients: [] })).toEqual({
      step: "clients",
      deviceKind: "server",
    });
    expect(
      buildCliDraft("clients", {
        deviceKind: "personal",
        selectedClients: ["cursor"],
        desktopApps: false,
      }),
    ).toEqual({
      step: "clients",
      deviceKind: "personal",
      selectedClients: ["cursor"],
      desktopApps: false,
    });
  });
});
