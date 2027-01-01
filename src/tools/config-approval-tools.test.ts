import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { policyCeiling } from "../util/config-ceiling.js";
import { ConfigWriteError } from "../util/config-file-write.js";
import { BUILTIN_DEFAULTS, type ResolvedConfig } from "../util/config-store.js";
import { hasForbiddenPrototypeKey } from "./config-approval-helpers.js";
import { registerConfigApprovalTools } from "./config-approval-tools.js";
import type { ToolHost, ToolResponse } from "./host.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;
type RegisteredDef = {
  description?: string;
  inputSchema?: Record<string, z.ZodTypeAny>;
};

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browxai-cfg-tools-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function parseBody(res: ToolResponse): Record<string, unknown> {
  return JSON.parse((res.content[0] as { text: string }).text) as Record<string, unknown>;
}

function makeHost(opts: {
  enabledCaps?: string[];
  liveConfig?: Partial<ResolvedConfig>;
  resolvedConfig?: Partial<ResolvedConfig>;
  ceilingOverrides?: Partial<ReturnType<typeof policyCeiling>>;
  setLayer?: (scope: string, patch: unknown) => void;
  grant?: (scope: string, ttl: number) => void;
}) {
  const handlers = new Map<string, Handler>();
  const defs = new Map<string, RegisteredDef>();
  const baseLive: ResolvedConfig = { ...BUILTIN_DEFAULTS, unstable: {}, ...opts.liveConfig };
  const baseResolved: ResolvedConfig = {
    ...BUILTIN_DEFAULTS,
    unstable: {},
    ...opts.resolvedConfig,
  };
  const setLayer = vi.fn(opts.setLayer ?? (() => undefined));
  const grant = vi.fn(opts.grant ?? (() => undefined));
  const defaultCeiling = policyCeiling({}, BUILTIN_DEFAULTS);
  const ceiling = { ...defaultCeiling, ...opts.ceilingOverrides };

  const host = {
    z,
    register: (name: string, def: RegisteredDef, handler: Handler) => {
      defs.set(name, def);
      handlers.set(name, handler);
    },
    caps: {
      enabled: new Set(opts.enabledCaps ?? ["read", "navigation", "action", "human"]),
    },
    configStore: {
      readonly: false,
      resolve: () => baseResolved,
      ceiling: () => ceiling,
      getLayer: () => ({}),
      setLayer,
      resetLayer: () => undefined,
    },
    approvals: {
      grant,
      list: () => [],
    },
    gateCheck: () => null,
    workspace: { root },
    resolvedConfig: baseLive,
    pluginRecords: [],
  } as unknown as ToolHost;

  registerConfigApprovalTools(host);
  return { handlers, defs, setLayer, grant };
}

describe("set_config validation", () => {
  it.each([
    ["empty confirmRequired entry", { confirmRequired: [""] }],
    ["leading-space confirmRequired entry", { confirmRequired: [" byob_action"] }],
    ["trailing-space confirmRequired entry", { confirmRequired: ["byob_action "] }],
    ["comma-smuggled confirmRequired entry", { confirmRequired: ["byob_action,file_upload"] }],
    ["control-char confirmRequired entry", { confirmRequired: ["byob_action\n"] }],
    ["unknown confirmRequired hook", { confirmRequired: ["bogus_hook"] }],
    ["empty allowedOrigins entry", { allowedOrigins: [""] }],
    ["whitespace-padded allowedOrigins entry", { allowedOrigins: [" https://a.example"] }],
    ["control-char allowedOrigins entry", { allowedOrigins: ["https://a.example\r\n"] }],
    [
      "comma-smuggled allowedOrigins entry",
      { allowedOrigins: ["https://a.example,https://b.example"] },
    ],
    ["empty blockedOrigins entry", { blockedOrigins: [""] }],
    ["whitespace-padded blockedOrigins entry", { blockedOrigins: ["https://b.example "] }],
    ["control-char blockedOrigins entry", { blockedOrigins: ["https://b.example\x00"] }],
    [
      "comma-smuggled blockedOrigins entry",
      { blockedOrigins: ["https://a.example,https://b.example"] },
    ],
    ["empty testAttributes array", { testAttributes: [] }],
    ["empty testAttributes item", { testAttributes: [""] }],
    ["whitespace-padded testAttributes item", { testAttributes: [" data-testid"] }],
    ["comma-smuggled testAttributes item", { testAttributes: ["data-a,data-b"] }],
    ["control-char testAttributes item", { testAttributes: ["data-a\t"] }],
    ["empty channel", { channel: "" }],
    ["whitespace-padded channel", { channel: " chrome" }],
    ["control-char channel", { channel: "chrome\n" }],
    ["empty defaultDevice", { defaultDevice: "" }],
    ["whitespace-padded defaultDevice", { defaultDevice: "iPhone 14 " }],
    ["control-char defaultDevice", { defaultDevice: "iPhone\x7f14" }],
  ])("rejects %s with invalid-config-value without writing", async (_label, patch) => {
    const { handlers, setLayer } = makeHost({});
    const res = await handlers.get("set_config")!({ scope: "user", patch });
    const body = parseBody(res);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid-config-value");
    expect(setLayer).not.toHaveBeenCalled();
  });

  it("rejects empty capabilities array without writing", async () => {
    const { handlers, setLayer } = makeHost({});
    const res = await handlers.get("set_config")!({
      scope: "user",
      patch: { capabilities: [] },
    });
    const body = parseBody(res);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid-config-value");
    expect(body.key).toBe("capabilities");
    expect(setLayer).not.toHaveBeenCalled();
  });

  it("rejects empty confirmRequired array with invalid-config-value when ceiling allows removal", async () => {
    const { handlers, setLayer } = makeHost({
      ceilingOverrides: { confirmRequired: ["native_device_app"] },
    });
    const res = await handlers.get("set_config")!({
      scope: "user",
      patch: { confirmRequired: [] },
    });
    const body = parseBody(res);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("invalid-config-value");
    expect(body.key).toBe("confirmRequired");
    expect(setLayer).not.toHaveBeenCalled();
  });

  it("rejects __proto__, constructor, and prototype own keys in unstable", async () => {
    const { handlers, setLayer } = makeHost({});
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
    const ctorPayload = JSON.parse('{"nested":{"constructor":{"x":1}}}') as Record<string, unknown>;
    const prototypePayload = JSON.parse('{"arr":[{"prototype":{"y":2}}]}') as Record<
      string,
      unknown
    >;

    for (const [unstable, expectedKey] of [
      [protoPayload, "__proto__"],
      [ctorPayload, "constructor"],
      [prototypePayload, "prototype"],
    ] as const) {
      const res = await handlers.get("set_config")!({ scope: "user", patch: { unstable } });
      const body = parseBody(res);
      expect(body.ok).toBe(false);
      expect(body.error).toBe("invalid-config-value");
      expect(body.value).toBe(expectedKey);
    }
    expect(setLayer).not.toHaveBeenCalled();
  });

  it("rejects oversized, circular, and BigInt unstable patches", async () => {
    const { handlers, setLayer } = makeHost({});

    const huge = await handlers.get("set_config")!({
      scope: "user",
      patch: { unstable: { blob: "x".repeat(300 * 1024) } },
    });
    expect(parseBody(huge).ok).toBe(false);
    expect(parseBody(huge).error).toBe("invalid-config-value");

    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const cycRes = await handlers.get("set_config")!({
      scope: "user",
      patch: { unstable: cyclic },
    });
    expect(parseBody(cycRes).ok).toBe(false);
    expect(parseBody(cycRes).error).toBe("invalid-config-value");

    const bigRes = await handlers.get("set_config")!({
      scope: "user",
      patch: { unstable: { n: 1n } },
    });
    expect(parseBody(bigRes).ok).toBe(false);
    expect(parseBody(bigRes).error).toBe("invalid-config-value");
    expect(setLayer).not.toHaveBeenCalled();
  });

  it("handles deeply nested arrays, own prototype keys on arrays, and throwing getters without throwing", async () => {
    const { handlers, setLayer } = makeHost({});

    let deepWithProto: unknown = JSON.parse('{"__proto__":{"polluted":true}}');
    for (let i = 0; i < 5_000; i++) deepWithProto = [deepWithProto];
    const deepRes = await handlers.get("set_config")!({
      scope: "user",
      patch: { unstable: { deep: deepWithProto } },
    });
    expect(parseBody(deepRes).ok).toBe(false);
    expect(parseBody(deepRes).error).toBe("invalid-config-value");
    expect(parseBody(deepRes).value).toBe("__proto__");

    const arrWithProto: unknown[] = ["ok"];
    Object.defineProperty(arrWithProto, "__proto__", { value: { polluted: true } });
    const arrProtoRes = await handlers.get("set_config")!({
      scope: "user",
      patch: { unstable: { arr: arrWithProto } },
    });
    expect(parseBody(arrProtoRes).ok).toBe(false);
    expect(parseBody(arrProtoRes).error).toBe("invalid-config-value");
    expect(parseBody(arrProtoRes).value).toBe("__proto__");

    const arrWithCtor: unknown[] = ["ok"];
    Object.defineProperty(arrWithCtor, "constructor", { value: {} });
    const arrCtorRes = await handlers.get("set_config")!({
      scope: "user",
      patch: { unstable: { arr: arrWithCtor } },
    });
    expect(parseBody(arrCtorRes).ok).toBe(false);
    expect(parseBody(arrCtorRes).error).toBe("invalid-config-value");
    expect(parseBody(arrCtorRes).value).toBe("constructor");

    const throwingObj: Record<string, unknown> = {};
    Object.defineProperty(throwingObj, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter exploded");
      },
    });
    const throwRes = await handlers.get("set_config")!({
      scope: "user",
      patch: { unstable: throwingObj },
    });
    expect(parseBody(throwRes).ok).toBe(false);
    expect(parseBody(throwRes).error).toBe("invalid-config-value");
    expect(setLayer).not.toHaveBeenCalled();

    let deepClean: unknown = "leaf";
    for (let i = 0; i < 5_000; i++) deepClean = [deepClean];
    expect(hasForbiddenPrototypeKey(deepClean)).toBeUndefined();

    let deepSafe: unknown = "leaf";
    for (let i = 0; i < 500; i++) deepSafe = [deepSafe];
    const cleanRes = await handlers.get("set_config")!({
      scope: "user",
      patch: { unstable: { deep: deepSafe } },
    });
    expect(parseBody(cleanRes).ok).toBe(true);
    expect(setLayer).toHaveBeenCalledTimes(1);
  });

  it("rejects null-prototype __proto__ and huge sparse arrays, and accepts clean built-ins", async () => {
    const { handlers, setLayer } = makeHost({});

    const nullProtoBad = Object.create(null) as Record<string, unknown>;
    nullProtoBad.__proto__ = { polluted: true };
    const badRes = await handlers.get("set_config")!({
      scope: "user",
      patch: { unstable: { obj: nullProtoBad } },
    });
    expect(parseBody(badRes).ok).toBe(false);
    expect(parseBody(badRes).error).toBe("invalid-config-value");
    expect(parseBody(badRes).value).toBe("__proto__");

    const sparseRes = await handlers.get("set_config")!({
      scope: "user",
      patch: { unstable: { sparse: new Array(200_000) } },
    });
    expect(parseBody(sparseRes).ok).toBe(false);
    expect(parseBody(sparseRes).error).toBe("invalid-config-value");
    expect(setLayer).not.toHaveBeenCalled();

    const nullProtoClean = Object.create(null) as Record<string, unknown>;
    nullProtoClean.flag = true;
    const builtinsRes = await handlers.get("set_config")!({
      scope: "user",
      patch: {
        unstable: {
          nullProto: nullProtoClean,
          date: new Date("2027-01-01T00:00:00.000Z"),
          regex: /abc/i,
          map: new Map([["a", 1]]),
        },
      },
    });
    expect(parseBody(builtinsRes).ok).toBe(true);
    expect(setLayer).toHaveBeenCalledTimes(1);
  });

  it("caps defaultViewport dimensions, array lengths, and string lengths in schema", () => {
    const { defs } = makeHost({});
    const patchSchema = defs.get("set_config")!.inputSchema!.patch!;
    expect(patchSchema.safeParse({ defaultViewport: { width: 16385, height: 1000 } }).success).toBe(
      false,
    );
    expect(patchSchema.safeParse({ defaultViewport: { width: 1280, height: 16385 } }).success).toBe(
      false,
    );
    expect(patchSchema.safeParse({ hideOverlaySelectors: Array(257).fill(".x") }).success).toBe(
      false,
    );
    expect(patchSchema.safeParse({ channel: "a".repeat(2049) }).success).toBe(false);
    expect(patchSchema.safeParse({ defaultDevice: "d".repeat(2049) }).success).toBe(false);
  });

  it("redacts absolute path via workspaceFileLabel on ConfigWriteError", async () => {
    const secretAbsPath = join(root, "config.json");
    const { handlers } = makeHost({
      setLayer: () => {
        throw new ConfigWriteError(secretAbsPath, "it is a symbolic link", "symlink");
      },
    });
    const res = await handlers.get("set_config")!({
      scope: "user",
      patch: { headless: true },
    });
    const body = parseBody(res);
    expect(body.ok).toBe(false);
    expect(body.error).toBe("config-not-written");
    expect(body.path).toBe("$BROWX_WORKSPACE/config.json");
    expect(String(body.path)).not.toContain(root);
  });
});

describe("approve_actions", () => {
  it("deduplicates scopes and caps the scopes array at 16", async () => {
    const { handlers, defs, grant } = makeHost({
      enabledCaps: ["read", "navigation", "action", "human", "self-approval"],
    });
    const res = await handlers.get("approve_actions")!({
      scopes: ["byob_action", "file_upload", "byob_action", "file_upload"],
      ttlSeconds: 60,
    });
    const body = parseBody(res);
    expect(body.ok).toBe(true);
    expect(body.granted).toEqual(["byob_action", "file_upload"]);
    expect(grant).toHaveBeenCalledTimes(2);
    expect(grant).toHaveBeenNthCalledWith(1, "byob_action", 60);
    expect(grant).toHaveBeenNthCalledWith(2, "file_upload", 60);

    const scopesSchema = defs.get("approve_actions")!.inputSchema!.scopes!;
    expect(scopesSchema.safeParse(Array(17).fill("byob_action")).success).toBe(false);
    expect(scopesSchema.safeParse(Array(16).fill("byob_action")).success).toBe(true);
  });
});

describe("get_config start-time-only keys", () => {
  it("reports live host.resolvedConfig values and emits pending-restart notices", async () => {
    const { handlers } = makeHost({
      liveConfig: {
        allowedOrigins: ["https://live.example"],
        blockedOrigins: [],
        confirmRequired: ["navigate_off_allowlist", "byob_action"],
        testAttributes: ["data-testid"],
        headless: false,
        defaultDevice: undefined,
        defaultViewport: { width: 1280, height: 720 },
      },
      resolvedConfig: {
        allowedOrigins: ["https://next.example"],
        blockedOrigins: ["https://blocked.example"],
        confirmRequired: ["navigate_off_allowlist", "byob_action", "file_upload"],
        testAttributes: ["data-cy"],
        headless: true,
        defaultDevice: "iPhone 14",
        defaultViewport: { width: 390, height: 844 },
      },
    });
    const res = await handlers.get("get_config")!({ scope: "resolved" });
    const body = parseBody(res);
    const cfg = body.config as Record<string, unknown>;
    expect(cfg.allowedOrigins).toEqual(["https://live.example"]);
    expect(cfg.blockedOrigins).toEqual([]);
    expect(cfg.confirmRequired).toEqual(["navigate_off_allowlist", "byob_action"]);
    expect(cfg.testAttributes).toEqual(["data-testid"]);
    expect(cfg.headless).toBe(false);
    expect(cfg.defaultDevice).toBeUndefined();
    expect(cfg.defaultViewport).toEqual({ width: 1280, height: 720 });

    expect(body.allowedOriginsPendingRestart).toMatchObject({
      active: ["https://live.example"],
      persisted: ["https://next.example"],
    });
    expect(body.blockedOriginsPendingRestart).toMatchObject({
      active: [],
      persisted: ["https://blocked.example"],
    });
    expect(body.confirmRequiredPendingRestart).toMatchObject({
      active: ["navigate_off_allowlist", "byob_action"],
      persisted: ["navigate_off_allowlist", "byob_action", "file_upload"],
    });
    expect(body.testAttributesPendingRestart).toMatchObject({
      active: ["data-testid"],
      persisted: ["data-cy"],
    });
    expect(body.headlessPendingRestart).toMatchObject({ active: false, persisted: true });
    expect(body.defaultDevicePendingRestart).toMatchObject({
      active: null,
      persisted: "iPhone 14",
    });
    expect(body.defaultViewportPendingRestart).toMatchObject({
      active: { width: 1280, height: 720 },
      persisted: { width: 390, height: 844 },
    });
  });
});
