// Unit tests for the server half of the native blind-secret gate: it exists
// only with `native-secrets`, `secrets` and `native-device` all on, it reads
// BROWX_NATIVE_SECRET_NAMES from the environment it is given, and its confirm
// goes through the `native_secret_type` hold with the session's own context.

import { describe, expect, it, vi } from "vitest";
import type { ConfirmContext } from "../policy/confirm.js";
import type { SessionEntry } from "../session/registry.js";
import type { Capability, CapabilityConfig } from "../util/capabilities.js";
import { SecretRegistry } from "../util/secrets.js";
import { nativeSecretsServerFor } from "./native-secret-hold.js";

const DEFAULTS: Capability[] = ["read", "navigation", "action", "human"];

function caps(extra: Capability[]): CapabilityConfig {
  return { enabled: new Set([...DEFAULTS, ...extra]), disabledTools: [], warnings: [] };
}

const confirmCtx = (): ConfirmContext => ({
  hooks: new Set(),
  policy: { allowed: [], blocked: [] },
  bridge: null,
  isByob: false,
});

describe("nativeSecretsServerFor", () => {
  it("is absent unless native-secrets, secrets and native-device are all on", () => {
    const env = { BROWX_NATIVE_SECRET_NAMES: "APP_PASSWORD" };
    expect(nativeSecretsServerFor(caps([]), confirmCtx, env)).toBeUndefined();
    expect(nativeSecretsServerFor(caps(["secrets", "native-device"]), confirmCtx, env)).toBe(
      undefined,
    );
    expect(
      nativeSecretsServerFor(caps(["native-secrets", "native-device"]), confirmCtx, env),
    ).toBeUndefined();
    expect(nativeSecretsServerFor(caps(["native-secrets", "secrets"]), confirmCtx, env)).toBe(
      undefined,
    );
  });

  it("reads the name list from the environment it is given, and refuses a bad one", () => {
    const all = caps(["native-secrets", "secrets", "native-device"]);
    const entry = { secrets: new SecretRegistry() } as unknown as SessionEntry;
    const empty = nativeSecretsServerFor(all, confirmCtx, {});
    expect(empty?.(entry)?.allowedNames.size).toBe(0);
    const listed = nativeSecretsServerFor(all, confirmCtx, {
      BROWX_NATIVE_SECRET_NAMES: "APP_PASSWORD,PIN_CODE",
    });
    const server = listed?.(entry);
    expect([...(server?.allowedNames ?? [])]).toEqual(["APP_PASSWORD", "PIN_CODE"]);
    expect(server?.registry).toBe((entry as unknown as { secrets: SecretRegistry }).secrets);
    expect(() =>
      nativeSecretsServerFor(all, confirmCtx, { BROWX_NATIVE_SECRET_NAMES: "app-password" }),
    ).toThrow(/BROWX_NATIVE_SECRET_NAMES/);
  });

  it("confirms through native_secret_type with the session's own context", async () => {
    const ctxFor = vi.fn(confirmCtx);
    const entry = { secrets: new SecretRegistry() } as unknown as SessionEntry;
    const server = nativeSecretsServerFor(
      caps(["native-secrets", "secrets", "native-device"]),
      ctxFor,
      {
        BROWX_NATIVE_SECRET_NAMES: "APP_PASSWORD",
      },
    )?.(entry);
    const emulator = await server?.confirm({
      alias: "<APP_PASSWORD>",
      appId: "com.acme.app",
      field: "e7",
      physical: false,
    });
    expect(emulator).toMatchObject({ ok: true, reason: "emulator; no hook" });
    const phone = await server?.confirm({
      alias: "<APP_PASSWORD>",
      appId: "com.acme.app",
      field: "e7",
      physical: true,
    });
    expect(phone?.ok).toBe(false);
    expect(phone?.reason).toContain("no human channel");
    expect(ctxFor).toHaveBeenCalledWith(entry);
  });
});
