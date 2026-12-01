// Unit tests for the Android physical-device app policy verdict matrix (RFC 0017 G2, G3, G4, D7).

import { describe, expect, it } from "vitest";
import {
  androidAppVerdict,
  isAndroidSystemApp,
  unapprovedAndroidAppError,
  type AndroidAppVerb,
} from "./device-app-policy.js";

const SYS_FROM_PM = new Set(["com.vendor.dialer", "com.android.settings"]);

describe("isAndroidSystemApp", () => {
  it("combines pm list packages -s and the three built-in prefixes", () => {
    expect(isAndroidSystemApp("com.vendor.dialer", SYS_FROM_PM)).toBe(true);
    expect(isAndroidSystemApp("com.android.chrome", new Set())).toBe(true);
    expect(isAndroidSystemApp("com.google.android.gms", new Set())).toBe(true);
    expect(isAndroidSystemApp("android.ext.services", new Set())).toBe(true);
    expect(isAndroidSystemApp("com.acme.app", SYS_FROM_PM)).toBe(false);
  });
});

describe("androidAppVerdict matrix", () => {
  const apps = ["com.acme.app", "com.android.settings", "com.vendor.dialer"];

  it.each(["launch", "install", "terminate"] as const)(
    "allows listed non-system app for %s",
    (verb: AndroidAppVerb) => {
      expect(androidAppVerdict(verb, "com.acme.app", apps, SYS_FROM_PM)).toEqual({
        kind: "allow",
        appId: "com.acme.app",
      });
    },
  );

  it("treats package matching as case-sensitive (com.Acme.app is unlisted)", () => {
    const v = androidAppVerdict("launch", "com.Acme.app", apps, SYS_FROM_PM);
    expect(v.kind).toBe("confirm");
  });

  it("requires confirmation for listed system apps (both -s and prefix) on launch and install, allows terminate", () => {
    for (const pkg of ["com.android.settings", "com.vendor.dialer"]) {
      expect(androidAppVerdict("launch", pkg, apps, SYS_FROM_PM)).toMatchObject({
        kind: "confirm",
        appId: pkg,
      });
      expect(androidAppVerdict("install", pkg, apps, SYS_FROM_PM)).toMatchObject({
        kind: "confirm",
        appId: pkg,
      });
      expect(androidAppVerdict("terminate", pkg, apps, SYS_FROM_PM)).toEqual({
        kind: "allow",
        appId: pkg,
      });
    }
  });

  it.each(["launch", "install", "terminate"] as const)(
    "refuses unlisted system app (prefix or -s) for %s with android-device-system-app",
    (verb: AndroidAppVerb) => {
      for (const pkg of ["com.google.android.gm", "com.vendor.oem"]) {
        const sys = new Set(["com.vendor.oem"]);
        const v = androidAppVerdict(verb, pkg, apps, sys);
        expect(v.kind).toBe("refuse");
        if (v.kind === "refuse") {
          expect(v.error.code).toBe("android-device-system-app");
        }
      }
    },
  );

  it("asks confirmation for unlisted non-system apps on launch/install and refuses terminate", () => {
    expect(androidAppVerdict("launch", "com.other.app", apps, SYS_FROM_PM)).toMatchObject({
      kind: "confirm",
      appId: "com.other.app",
    });
    expect(androidAppVerdict("install", "com.other.app", apps, SYS_FROM_PM)).toMatchObject({
      kind: "confirm",
      appId: "com.other.app",
    });
    const term = androidAppVerdict("terminate", "com.other.app", apps, SYS_FROM_PM);
    expect(term.kind).toBe("refuse");
    if (term.kind === "refuse") {
      expect(term.error.code).toBe("android-device-app-not-allowed");
    }
  });

  it("builds a structured refusal for unapproved confirmations", () => {
    const err = unapprovedAndroidAppError("launch", "com.other.app", "not on list");
    expect(err.code).toBe("android-device-app-not-allowed");
    expect(err.message).toContain("native_device_app");
    expect(err.message).toContain("BROWX_ANDROID_DEVICE_APPS");
  });
});
