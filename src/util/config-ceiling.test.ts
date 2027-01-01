import { describe, it, expect } from "vitest";
import { BUILTIN_DEFAULTS, envLayer, type ResolvedConfig } from "./config-store.js";
import { clampPolicy, policyAdjustments, policyCeiling, policyWidening } from "./config-ceiling.js";

const ceil = (env: NodeJS.ProcessEnv) => policyCeiling(envLayer(env), BUILTIN_DEFAULTS);
const cfg = (over: Partial<ResolvedConfig>): ResolvedConfig => ({ ...BUILTIN_DEFAULTS, ...over });

describe("clampPolicy", () => {
  it("confirmRequired keeps every ceiling hook and accepts added ones", () => {
    const c = ceil({});
    // native_device_app is left out by the layer, which only makes a phone stricter.
    expect(clampPolicy(cfg({ confirmRequired: [] }), c).confirmRequired).toEqual([
      "navigate_off_allowlist",
      "byob_action",
    ]);
    expect(clampPolicy(cfg({ confirmRequired: ["file_upload"] }), c).confirmRequired).toEqual([
      "navigate_off_allowlist",
      "byob_action",
      "file_upload",
    ]);
  });

  it("native_device_app can be removed by a saved layer and never added past the env", () => {
    const withHook = ceil({});
    expect(
      clampPolicy(cfg({ confirmRequired: ["navigate_off_allowlist", "byob_action"] }), withHook)
        .confirmRequired,
    ).toEqual(["navigate_off_allowlist", "byob_action"]);
    const without = ceil({ BROWX_CONFIRM_REQUIRED: "byob_action" });
    expect(
      clampPolicy(cfg({ confirmRequired: ["byob_action", "native_device_app"] }), without)
        .confirmRequired,
    ).toEqual(["byob_action"]);
    expect(
      policyWidening({ confirmRequired: ["byob_action", "native_device_app"] }, without),
    ).toEqual({ confirmRequired: ["native_device_app"] });
    expect(
      policyWidening({ confirmRequired: ["navigate_off_allowlist", "byob_action"] }, withHook),
    ).toEqual({});
  });

  it("allowedOrigins narrows a set env list; empty or disjoint falls back to it", () => {
    const c = ceil({ BROWX_ALLOWED_ORIGINS: "https://a.example,https://b.example" });
    expect(clampPolicy(cfg({ allowedOrigins: ["https://a.example"] }), c).allowedOrigins).toEqual([
      "https://a.example",
    ]);
    expect(clampPolicy(cfg({ allowedOrigins: [] }), c).allowedOrigins).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
    expect(
      clampPolicy(cfg({ allowedOrigins: ["https://evil.example"] }), c).allowedOrigins,
    ).toEqual(["https://a.example", "https://b.example"]);
  });

  it("allowedOrigins with no env list: a saved list is a narrowing and stands", () => {
    expect(
      clampPolicy(cfg({ allowedOrigins: ["https://x.example"] }), ceil({})).allowedOrigins,
    ).toEqual(["https://x.example"]);
  });

  it("blockedOrigins keeps the env list", () => {
    const c = ceil({ BROWX_BLOCKED_ORIGINS: "https://t.example" });
    expect(clampPolicy(cfg({ blockedOrigins: [] }), c).blockedOrigins).toEqual([
      "https://t.example",
    ]);
  });

  it("blocks whitespace and comma smuggling of stricter-when-absent hooks", () => {
    const without = ceil({ BROWX_CONFIRM_REQUIRED: "byob_action" });
    expect(
      clampPolicy(
        cfg({ confirmRequired: ["byob_action", " native_device_app ", "native_desktop_app"] }),
        without,
      ).confirmRequired,
    ).toEqual(["byob_action"]);
    expect(
      clampPolicy(
        cfg({ confirmRequired: ["byob_action,native_device_app,native_desktop_app"] }),
        without,
      ).confirmRequired,
    ).toEqual(["byob_action"]);
    expect(
      policyWidening(
        { confirmRequired: ["byob_action, native_device_app", " native_desktop_app "] },
        without,
      ),
    ).toEqual({ confirmRequired: ["native_device_app", "native_desktop_app"] });
    // Removing a stricter-when-absent hook present in the ceiling is allowed;
    // removing a normal ceiling hook is still flagged as widening.
    const withAll = ceil({});
    expect(
      policyWidening({ confirmRequired: ["navigate_off_allowlist, byob_action"] }, withAll),
    ).toEqual({});
    expect(policyWidening({ confirmRequired: ["navigate_off_allowlist"] }, withAll)).toEqual({
      confirmRequired: ["byob_action"],
    });
  });

  it("disableWebSecurity is true only when the env turned it on and config is literally true", () => {
    expect(
      clampPolicy(cfg({ disableWebSecurity: true }), ceil({})).disableWebSecurity,
    ).toBeUndefined();
    const on = ceil({ BROWX_DISABLE_WEB_SECURITY: "1" });
    expect(clampPolicy(cfg({ disableWebSecurity: true }), on).disableWebSecurity).toBe(true);
    expect(clampPolicy(cfg({ disableWebSecurity: false }), on).disableWebSecurity).toBeUndefined();
    expect(
      clampPolicy(cfg({ disableWebSecurity: undefined }), on).disableWebSecurity,
    ).toBeUndefined();
    expect(
      clampPolicy(cfg({ disableWebSecurity: "false" as unknown as boolean }), on)
        .disableWebSecurity,
    ).toBeUndefined();
  });

  it("policyAdjustments ignores explicit false disableWebSecurity and reordered or duplicate lists", () => {
    const raw = cfg({
      disableWebSecurity: false,
      blockedOrigins: ["https://b.example", "https://a.example", "https://b.example"],
      allowedOrigins: ["https://y.example", "https://x.example"],
    });
    const clamped = cfg({
      disableWebSecurity: undefined,
      blockedOrigins: ["https://a.example", "https://b.example"],
      allowedOrigins: ["https://x.example", "https://y.example", "https://x.example"],
    });
    expect(policyAdjustments(raw, clamped)).toEqual([]);
  });

  it("plugins is a subset of BROWX_PLUGINS", () => {
    expect(clampPolicy(cfg({ plugins: ["@x/p"] }), ceil({})).plugins).toEqual([]);
    const c = ceil({ BROWX_PLUGINS: "@x/p,@x/q" });
    expect(clampPolicy(cfg({ plugins: ["@x/p", "@x/r"] }), c).plugins).toEqual(["@x/p"]);
  });
});

describe("clampPolicy: chromiumSandbox", () => {
  it("never goes below the ceiling, where off < auto < on", () => {
    expect(clampPolicy(cfg({ chromiumSandbox: "off" }), ceil({})).chromiumSandbox).toBe("auto");
    expect(clampPolicy(cfg({ chromiumSandbox: "auto" }), ceil({})).chromiumSandbox).toBe("auto");
    expect(clampPolicy(cfg({ chromiumSandbox: "on" }), ceil({})).chromiumSandbox).toBe("on");
    const on = ceil({ BROWX_CHROMIUM_SANDBOX: "on" });
    expect(clampPolicy(cfg({ chromiumSandbox: "auto" }), on).chromiumSandbox).toBe("on");
    const off = ceil({ BROWX_CHROMIUM_SANDBOX: "off" });
    expect(clampPolicy(cfg({ chromiumSandbox: "off" }), off).chromiumSandbox).toBe("off");
    expect(clampPolicy(cfg({ chromiumSandbox: "auto" }), off).chromiumSandbox).toBe("auto");
  });
});

describe("policyWidening: chromiumSandbox", () => {
  it("names a value below the ceiling and accepts one at or above it", () => {
    expect(policyWidening({ chromiumSandbox: "off" }, ceil({}))).toEqual({
      chromiumSandbox: ["off"],
    });
    expect(policyWidening({ chromiumSandbox: "auto" }, ceil({}))).toEqual({});
    expect(policyWidening({ chromiumSandbox: "on" }, ceil({}))).toEqual({});
    expect(
      policyWidening({ chromiumSandbox: "auto" }, ceil({ BROWX_CHROMIUM_SANDBOX: "on" })),
    ).toEqual({ chromiumSandbox: ["auto"] });
    expect(
      policyWidening({ chromiumSandbox: "off" }, ceil({ BROWX_CHROMIUM_SANDBOX: "off" })),
    ).toEqual({});
  });
});

describe("policyWidening", () => {
  const c = ceil({
    BROWX_ALLOWED_ORIGINS: "https://a.example",
    BROWX_BLOCKED_ORIGINS: "https://t.example",
    BROWX_PLUGINS: "@x/p",
  });
  it("names every loosening", () => {
    expect(
      policyWidening(
        {
          confirmRequired: ["file_upload"],
          allowedOrigins: [],
          blockedOrigins: [],
          disableWebSecurity: true,
          plugins: ["@x/p", "@x/evil"],
        },
        c,
      ),
    ).toEqual({
      confirmRequired: ["navigate_off_allowlist", "byob_action"],
      allowedOrigins: ["(empty list: any origin)"],
      blockedOrigins: ["https://t.example"],
      disableWebSecurity: [true],
      plugins: ["@x/evil"],
    });
    expect(policyWidening({ allowedOrigins: ["https://evil.example"] }, c)).toEqual({
      allowedOrigins: ["https://evil.example"],
    });
  });
  it("accepts a tightening patch", () => {
    expect(
      policyWidening(
        {
          confirmRequired: [
            "navigate_off_allowlist",
            "byob_action",
            "native_device_app",
            "file_upload",
          ],
          allowedOrigins: ["https://a.example"],
          blockedOrigins: ["https://t.example", "https://u.example"],
          disableWebSecurity: false,
          plugins: [],
        },
        c,
      ),
    ).toEqual({});
  });
});

describe("native_desktop_app ceiling", () => {
  it("a saved layer may remove it and never add it past the env", () => {
    const without = ceil({ BROWX_CONFIRM_REQUIRED: "byob_action" });
    expect(
      clampPolicy(cfg({ confirmRequired: ["byob_action", "native_desktop_app"] }), without)
        .confirmRequired,
    ).toEqual(["byob_action"]);
    expect(
      policyWidening({ confirmRequired: ["byob_action", "native_desktop_app"] }, without),
    ).toEqual({ confirmRequired: ["native_desktop_app"] });
    const withHook = ceil({});
    expect(
      policyWidening({ confirmRequired: ["navigate_off_allowlist", "byob_action"] }, withHook),
    ).toEqual({});
  });
});
