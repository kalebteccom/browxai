import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigWriteError, MAX_CONFIG_FILE_BYTES } from "./config-file-write.js";
import {
  ConfigStore,
  configOwnerAccepted,
  envLayer,
  isHeadlessEnv,
  resolvedToEnv,
  BUILTIN_DEFAULTS,
} from "./config-store.js";
import { resolveCapabilities } from "./capabilities.js";
import "../tools/tool-metadata.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "browx-cfg-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("ConfigStore precedence", () => {
  it("returns built-in defaults with no env and no file", () => {
    const s = new ConfigStore(dir, {});
    expect(s.resolve()).toEqual(BUILTIN_DEFAULTS);
  });

  it("user layer overrides env; project overrides user; session overrides project", () => {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        user: { testAttributes: ["data-u"] },
        project: { testAttributes: ["data-p"] },
      }),
    );
    const s = new ConfigStore(dir, { BROWX_TEST_ATTRIBUTES: "data-env" });
    expect(s.resolve().testAttributes).toEqual(["data-p"]); // project wins
    expect(s.resolve({ testAttributes: ["data-s"] }).testAttributes).toEqual(["data-s"]); // session wins
  });

  it("unstable.* shallow-merges across layers instead of replacing", () => {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        user: { unstable: { flagA: true, flagB: 1 } },
      }),
    );
    const s = new ConfigStore(dir, {});
    const r = s.resolve({ unstable: { flagB: 2, flagC: "x" } });
    expect(r.unstable).toEqual({ flagA: true, flagB: 2, flagC: "x" });
  });

  it("setLayer persists to config.json and is the only writer", () => {
    const s = new ConfigStore(dir, {});
    s.setLayer("user", { capabilities: ["read"] });
    const onDisk = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    expect(onDisk.user.capabilities).toEqual(["read"]);
    // a fresh store reads it back
    expect(new ConfigStore(dir, {}).resolve().capabilities).toEqual(["read"]);
  });

  it("setLayer merges into the existing layer (and unstable sub-merges)", () => {
    const s = new ConfigStore(dir, {});
    s.setLayer("project", { capabilities: ["read"], unstable: { a: 1 } });
    s.setLayer("project", { headless: true, unstable: { b: 2 } });
    const r = s.resolve();
    expect(r.capabilities).toEqual(["read"]);
    expect(r.headless).toBe(true);
    expect(r.unstable).toEqual({ a: 1, b: 2 });
  });

  it("resetLayer clears a persistent layer", () => {
    const s = new ConfigStore(dir, {});
    s.setLayer("user", { headless: true });
    s.resetLayer("user");
    expect(s.resolve().headless).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")).user).toBeUndefined();
  });

  it("a malformed config.json fails loudly instead of dropping saved restrictions", () => {
    writeFileSync(join(dir, "config.json"), "{ not valid json");
    expect(() => new ConfigStore(dir, {})).toThrow(/config\.json is malformed/);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: ["x"] }));
    expect(() => new ConfigStore(dir, {})).toThrow(/"user" is not an object/);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { allowedOrigins: "x" } }));
    expect(() => new ConfigStore(dir, {})).toThrow(/user\.allowedOrigins/);
    // The metadata collector's lenient mode still degrades to defaults.
    writeFileSync(join(dir, "config.json"), "{ not valid json");
    expect(new ConfigStore(dir, {}, { onMalformed: "ignore" }).resolve()).toEqual(BUILTIN_DEFAULTS);
  });

  it("rejects confirmRequired entries with commas or surrounding whitespace", () => {
    for (const bad of [
      " native_device_app",
      "native_device_app ",
      "byob_action,native_device_app",
    ]) {
      writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { confirmRequired: [bad] } }));
      expect(() => new ConfigStore(dir, {})).toThrow(/user\.confirmRequired/);
    }
  });

  it("validates non-list config keys in persisted layers", () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ headless: "true" }, /user\.headless/],
      [{ disableWebSecurity: "false" }, /user\.disableWebSecurity/],
      [{ unstable: ["nope"] }, /user\.unstable/],
      [{ unstable: "nope" }, /user\.unstable/],
      [{ unstable: null }, /user\.unstable/],
      [{ actionTimeoutMs: 0 }, /user\.actionTimeoutMs/],
      [{ actionTimeoutMs: 3_600_001 }, /user\.actionTimeoutMs/],
      [{ actionTimeoutMs: "5000" }, /user\.actionTimeoutMs/],
      [{ channel: 123 }, /user\.channel/],
      [{ defaultDevice: false }, /user\.defaultDevice/],
      [{ defaultViewport: { width: 0, height: 600 } }, /user\.defaultViewport/],
      [{ defaultViewport: { width: 800, height: 600.5 } }, /user\.defaultViewport/],
      [{ defaultViewport: "800x600" }, /user\.defaultViewport/],
    ];
    for (const [user, pattern] of cases) {
      writeFileSync(join(dir, "config.json"), JSON.stringify({ user }));
      expect(() => new ConfigStore(dir, {})).toThrow(pattern);
    }
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        user: {
          actionTimeoutMs: 5_000,
          defaultViewport: { width: 1280, height: 720 },
          channel: "chrome",
          defaultDevice: "iPhone 14",
        },
      }),
    );
    expect(new ConfigStore(dir, {}).resolve().defaultViewport).toEqual({
      width: 1280,
      height: 720,
    });
  });

  it("rejects non-regular files and files exceeding MAX_CONFIG_FILE_BYTES on load", () => {
    mkdirSync(join(dir, "config.json"));
    expect(() => new ConfigStore(dir, {})).toThrow(/not a regular file/);
    rmSync(join(dir, "config.json"), { recursive: true, force: true });
    writeFileSync(join(dir, "config.json"), Buffer.alloc(MAX_CONFIG_FILE_BYTES + 1, 0x20));
    expect(() => new ConfigStore(dir, {})).toThrow(/larger than/);
  });

  it("accepts a file of this user or root, and of the folder owner when it runs as root", () => {
    expect(configOwnerAccepted(501, 501, 501)).toBe(true);
    expect(configOwnerAccepted(0, 501, 501)).toBe(true);
    expect(configOwnerAccepted(1000, 1000, 0)).toBe(true);
    expect(configOwnerAccepted(1000, 0, 0)).toBe(false);
    expect(configOwnerAccepted(502, 501, 501)).toBe(false);
    expect(configOwnerAccepted(502, 502, 501)).toBe(false);
    expect(configOwnerAccepted(502, 501, undefined)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "starts on the saved file when the server runs as root over another user's workspace",
    () => {
      writeFileSync(
        join(dir, "config.json"),
        JSON.stringify({ user: { blockedOrigins: ["https://blocked.example"] } }),
      );
      const getuid = vi.spyOn(process, "getuid").mockReturnValue(0);
      try {
        expect(new ConfigStore(dir, {}).resolve().blockedOrigins).toEqual([
          "https://blocked.example",
        ]);
      } finally {
        getuid.mockRestore();
      }
    },
  );

  it("freezes BUILTIN_DEFAULTS and its nested arrays", () => {
    expect(Object.isFrozen(BUILTIN_DEFAULTS)).toBe(true);
    expect(Object.isFrozen(BUILTIN_DEFAULTS.capabilities)).toBe(true);
    expect(Object.isFrozen(BUILTIN_DEFAULTS.confirmRequired)).toBe(true);
    expect(Object.isFrozen(BUILTIN_DEFAULTS.unstable)).toBe(true);
    expect(() => {
      BUILTIN_DEFAULTS.capabilities.push("eval");
    }).toThrow(TypeError);
  });

  it("ignores non-plain unstable values in session patches", () => {
    const s = new ConfigStore(dir, {});
    const resolved = s.resolve({ unstable: "bad" as unknown as Record<string, unknown> });
    expect(resolved.unstable).toEqual({});
  });

  it("ignores unknown sections in config.json", () => {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        user: { headless: true },
        bogus: { capabilities: ["nope"] },
      }),
    );
    const s = new ConfigStore(dir, {});
    expect(s.resolve().headless).toBe(true);
    expect(s.resolve().capabilities).toEqual(BUILTIN_DEFAULTS.capabilities);
  });
});

describe("toolList", () => {
  it("defaults to enabled and the env layer sets it, ignoring case and spacing", () => {
    expect(new ConfigStore(dir, {}).resolve().toolList).toBe("enabled");
    expect(envLayer({ BROWX_TOOL_LIST: " Enabled " })).toEqual({ toolList: "enabled" });
    expect(envLayer({ BROWX_TOOL_LIST: "" })).toEqual({});
    expect(new ConfigStore(dir, { BROWX_TOOL_LIST: "all" }).resolve().toolList).toBe("all");
  });

  it("stops on an unknown env value and names the valid ones", () => {
    expect(() => envLayer({ BROWX_TOOL_LIST: "some" })).toThrow(
      /BROWX_TOOL_LIST: unknown value "some"\. Valid: all, enabled/,
    );
  });

  it("a saved layer overrides the env, and a bad saved value is a malformed file", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { toolList: "all" } }));
    expect(new ConfigStore(dir, { BROWX_TOOL_LIST: "enabled" }).resolve().toolList).toBe("all");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { toolList: "none" } }));
    expect(() => new ConfigStore(dir, {})).toThrow(/user\.toolList/);
  });
});

describe("toolProfile", () => {
  it("defaults to full and the env layer sets it, ignoring case and spacing", () => {
    expect(new ConfigStore(dir, {}).resolve().toolProfile).toBe("full");
    expect(envLayer({ BROWX_TOOL_PROFILE: " Core " })).toEqual({ toolProfile: "core" });
    expect(envLayer({ BROWX_TOOL_PROFILE: "" })).toEqual({});
    expect(new ConfigStore(dir, { BROWX_TOOL_PROFILE: "core" }).resolve().toolProfile).toBe("core");
  });

  it("stops on an unknown env value and names the valid ones", () => {
    expect(() => envLayer({ BROWX_TOOL_PROFILE: "lean" })).toThrow(
      /BROWX_TOOL_PROFILE: unknown value "lean"\. Valid: full, core/,
    );
  });

  it("a saved layer overrides the env, and a bad saved value is a malformed file", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { toolProfile: "full" } }));
    expect(new ConfigStore(dir, { BROWX_TOOL_PROFILE: "core" }).resolve().toolProfile).toBe("full");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { toolProfile: "lean" } }));
    expect(() => new ConfigStore(dir, {})).toThrow(/user\.toolProfile/);
  });

  it("round trips through setLayer and a fresh store", () => {
    const first = new ConfigStore(dir, {});
    first.setLayer("user", { toolProfile: "core" });
    const second = new ConfigStore(dir, {});
    expect(second.getLayer("user")).toEqual({ toolProfile: "core" });
    expect(second.resolve().toolProfile).toBe("core");
    second.resetLayer("user");
    expect(new ConfigStore(dir, {}).resolve().toolProfile).toBe("full");
  });
});

describe("chromiumSandbox", () => {
  it("defaults to auto and the env layer sets it, ignoring case and spacing", () => {
    expect(new ConfigStore(dir, {}).resolve().chromiumSandbox).toBe("auto");
    expect(envLayer({ BROWX_CHROMIUM_SANDBOX: " On " })).toEqual({ chromiumSandbox: "on" });
    expect(envLayer({ BROWX_CHROMIUM_SANDBOX: "" })).toEqual({});
    expect(new ConfigStore(dir, { BROWX_CHROMIUM_SANDBOX: "off" }).resolve().chromiumSandbox).toBe(
      "off",
    );
  });

  it("stops on an unknown env value and names the valid ones", () => {
    expect(() => envLayer({ BROWX_CHROMIUM_SANDBOX: "yes" })).toThrow(
      /BROWX_CHROMIUM_SANDBOX: unknown value "yes"\. Valid: auto, on, off/,
    );
    expect(() => new ConfigStore(dir, { BROWX_CHROMIUM_SANDBOX: "true" })).toThrow(
      /BROWX_CHROMIUM_SANDBOX/,
    );
  });

  it("a bad saved value is a malformed file", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { chromiumSandbox: "maybe" } }));
    expect(() => new ConfigStore(dir, {})).toThrow(/user\.chromiumSandbox/);
  });

  it("a saved layer can raise the level above the default and above the env", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { chromiumSandbox: "on" } }));
    expect(new ConfigStore(dir, {}).resolve().chromiumSandbox).toBe("on");
    expect(new ConfigStore(dir, { BROWX_CHROMIUM_SANDBOX: "off" }).resolve().chromiumSandbox).toBe(
      "on",
    );
  });

  it("a saved off cannot loosen the default or an env on, and the server is told", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { chromiumSandbox: "off" } }));
    const byDefault = new ConfigStore(dir, {});
    expect(byDefault.resolve().chromiumSandbox).toBe("auto");
    expect(byDefault.policyAdjustments()).toEqual(["chromiumSandbox"]);
    const underOn = new ConfigStore(dir, { BROWX_CHROMIUM_SANDBOX: "on" });
    expect(underOn.resolve().chromiumSandbox).toBe("on");
  });

  it("an env off lets a saved layer pick any level", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { chromiumSandbox: "auto" } }));
    const store = new ConfigStore(dir, { BROWX_CHROMIUM_SANDBOX: "off" });
    expect(store.resolve().chromiumSandbox).toBe("auto");
    expect(store.policyAdjustments()).toEqual([]);
  });

  it("round trips through setLayer and a fresh store", () => {
    const first = new ConfigStore(dir, {});
    first.setLayer("user", { chromiumSandbox: "on" });
    const second = new ConfigStore(dir, {});
    expect(second.getLayer("user")).toEqual({ chromiumSandbox: "on" });
    expect(second.resolve().chromiumSandbox).toBe("on");
    second.resetLayer("user");
    expect(new ConfigStore(dir, {}).resolve().chromiumSandbox).toBe("auto");
  });

  it("reports which layer the effective value came from", () => {
    expect(new ConfigStore(dir, {}).chromiumSandboxSource()).toBe("default");
    expect(new ConfigStore(dir, { BROWX_CHROMIUM_SANDBOX: "on" }).chromiumSandboxSource()).toBe(
      "env",
    );
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { chromiumSandbox: "on" } }));
    expect(new ConfigStore(dir, { BROWX_CHROMIUM_SANDBOX: "off" }).chromiumSandboxSource()).toBe(
      "user",
    );
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({ user: { chromiumSandbox: "on" }, project: { chromiumSandbox: "on" } }),
    );
    expect(new ConfigStore(dir, {}).chromiumSandboxSource()).toBe("project");
  });

  it("names the env when a saved value is clamped up to it", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { chromiumSandbox: "auto" } }));
    const store = new ConfigStore(dir, { BROWX_CHROMIUM_SANDBOX: "on" });
    expect(store.resolve().chromiumSandbox).toBe("on");
    expect(store.chromiumSandboxSource()).toBe("env");
  });

  it("a session patch below the ceiling is clamped back up", () => {
    const store = new ConfigStore(dir, {});
    expect(store.resolve({ chromiumSandbox: "off" }).chromiumSandbox).toBe("auto");
    expect(store.resolve({ chromiumSandbox: "on" }).chromiumSandbox).toBe("on");
  });
});

describe("envLayer", () => {
  it("parses comma lists and the boolean headless flag", () => {
    expect(
      envLayer({ BROWX_TEST_ATTRIBUTES: "data-testid, data-x ", BROWX_HEADLESS: "1" }),
    ).toEqual({ testAttributes: ["data-testid", "data-x"], headless: true });
  });
  it("isHeadlessEnv accepts '1' and 'true' in any case, nothing else", () => {
    for (const v of ["1", "true", "TRUE", "True", " 1 "]) expect(isHeadlessEnv(v)).toBe(true);
    for (const v of [undefined, "", "0", "false", "yes", "on"])
      expect(isHeadlessEnv(v)).toBe(false);
    expect(envLayer({ BROWX_HEADLESS: "TRUE" }).headless).toBe(true);
  });

  it("disableWebSecurity maps only from the exact BROWX_DISABLE_WEB_SECURITY opt-in", () => {
    // The env is the operator's channel; `set_config` is the agent's. SOP-off is
    // the operator's call, so only the env can turn it on, and only by this name.
    expect(envLayer({ BROWX_DISABLE_WEB_SECURITY: "1" }).disableWebSecurity).toBe(true);
    const l = envLayer({ BROWX_DISABLEWEBSECURITY: "true", BROWX_INSECURE: "1" });
    expect(l.disableWebSecurity).toBeUndefined();
    expect(envLayer({ BROWX_DISABLE_WEB_SECURITY: "0" }).disableWebSecurity).toBeUndefined();
  });

  it("maps BROWX_CHANNEL onto `channel`, and omits it when blank", () => {
    expect(envLayer({ BROWX_CHANNEL: " chrome " }).channel).toBe("chrome");
    expect(envLayer({ BROWX_CHANNEL: "" }).channel).toBeUndefined();
    expect(envLayer({}).channel).toBeUndefined();
  });

  it("treats comma-only list env vars as unset instead of empty lists", () => {
    expect(envLayer({ BROWX_CONFIRM_REQUIRED: "," }).confirmRequired).toBeUndefined();
    expect(envLayer({ BROWX_CONFIRM_REQUIRED: " , , " }).confirmRequired).toBeUndefined();
    expect(envLayer({ BROWX_TEST_ATTRIBUTES: "," }).testAttributes).toBeUndefined();
  });
});

describe("ConfigStore capability ceiling", () => {
  it("a list that resolves to nothing stays empty through resolvedToEnv", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { capabilities: ["eval"] } }));
    const env = resolvedToEnv(new ConfigStore(dir, { BROWX_CAPABILITIES: "read" }).resolve());
    expect([...resolveCapabilities(env).enabled]).toEqual([]);
  });

  it("a saved list narrows the env set but never widens it", () => {
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        user: { capabilities: ["read", "navigation", "eval", "self-approval"] },
        project: { capabilities: ["read", "eval", "byob-attach"] },
      }),
    );
    const s = new ConfigStore(dir, { BROWX_CAPABILITIES: "read,navigation,eval" });
    // project wins the precedence, then the ceiling drops byob-attach.
    expect(s.resolve().capabilities).toEqual(["read", "eval"]);
    expect(s.droppedCapabilities().sort()).toEqual(["byob-attach", "self-approval"]);
  });

  it("with no BROWX_CAPABILITIES the ceiling is the built-in default set", () => {
    const s = new ConfigStore(dir, {});
    s.setLayer("user", { capabilities: ["read", "eval", "network-body"] });
    const fresh = new ConfigStore(dir, {});
    expect(fresh.resolve().capabilities).toEqual(["read"]);
    expect(fresh.capabilityCeiling()).toEqual(BUILTIN_DEFAULTS.capabilities);
    expect(fresh.droppedCapabilities().sort()).toEqual(["eval", "network-body"]);
  });

  it("a session patch cannot widen either", () => {
    const s = new ConfigStore(dir, { BROWX_CAPABILITIES: "read" });
    expect(s.resolve({ capabilities: ["read", "eval"] }).capabilities).toEqual(["read"]);
  });

  it("an unknown name in a saved list is dropped, so it cannot fail the next start", () => {
    const s = new ConfigStore(dir, {});
    s.setLayer("user", { capabilities: ["read", "not-a-capability"] });
    expect(new ConfigStore(dir, {}).resolve().capabilities).toEqual(["read"]);
  });
});

describe("ConfigStore BROWX_CONFIG_READONLY", () => {
  it("refuses setLayer and resetLayer and leaves config.json untouched", () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ user: { headless: true } }));
    const before = readFileSync(join(dir, "config.json"), "utf8");
    const s = new ConfigStore(dir, { BROWX_CONFIG_READONLY: "1" });
    expect(s.readonly).toBe(true);
    expect(() => s.setLayer("user", { headless: false })).toThrow(/^config-readonly/);
    expect(() => s.resetLayer("user")).toThrow(/^config-readonly/);
    expect(readFileSync(join(dir, "config.json"), "utf8")).toBe(before);
    // Reads still resolve the persisted layers.
    expect(s.resolve().headless).toBe(true);
  });
});

describe("ConfigStore writes against the file on disk", () => {
  const cfg = () => join(dir, "config.json");
  const onDisk = () => JSON.parse(readFileSync(cfg(), "utf8")) as Record<string, unknown>;

  it("keeps unknown keys at the top level and inside a layer", () => {
    writeFileSync(
      cfg(),
      JSON.stringify({
        user: { capabilities: ["read"], futureKey: { a: [1, 2] } },
        appNote: "kept",
        "x-nested": { deep: { list: [true, null, 1.5] } },
      }),
    );
    const s = new ConfigStore(dir, {});
    s.setLayer("user", { headless: true });
    expect(onDisk()).toEqual({
      user: { capabilities: ["read"], futureKey: { a: [1, 2] }, headless: true },
      appNote: "kept",
      "x-nested": { deep: { list: [true, null, 1.5] } },
    });
    s.resetLayer("user");
    expect(onDisk()).toEqual({
      appNote: "kept",
      "x-nested": { deep: { list: [true, null, 1.5] } },
    });
  });

  it("does not undo an edit another writer made after this server started", () => {
    writeFileSync(cfg(), JSON.stringify({ user: { capabilities: ["read"] } }));
    const s = new ConfigStore(dir, { BROWX_CAPABILITIES: "read,navigation,native-desktop" });
    // The Browxai.app pane adds back the names the saved list left out.
    writeFileSync(
      cfg(),
      JSON.stringify({
        user: { capabilities: ["read", "navigation", "native-desktop"] },
        project: { blockedOrigins: ["https://blocked.example"] },
      }),
    );
    s.setLayer("user", { headless: true });
    expect(onDisk()).toEqual({
      user: { capabilities: ["read", "navigation", "native-desktop"], headless: true },
      project: { blockedOrigins: ["https://blocked.example"] },
    });
    s.resetLayer("user");
    expect(onDisk()).toEqual({ project: { blockedOrigins: ["https://blocked.example"] } });
  });

  it("never widens what the running server resolves from a re-read", () => {
    writeFileSync(cfg(), JSON.stringify({ user: { capabilities: ["read"] } }));
    const s = new ConfigStore(dir, { BROWX_CAPABILITIES: "read,navigation,eval" });
    expect(s.resolve().capabilities).toEqual(["read"]);
    // Another writer removes the narrowing and loosens an origin list on disk.
    writeFileSync(cfg(), JSON.stringify({ user: { allowedOrigins: [] } }));
    s.setLayer("user", { headless: true });
    expect(onDisk()).toEqual({ user: { allowedOrigins: [], headless: true } });
    // The store's own view is what it read at start plus its own patch.
    expect(s.resolve().capabilities).toEqual(["read"]);
    expect(s.getLayer("user")).toEqual({ capabilities: ["read"], headless: true });
    // The next start reads the file.
    expect(
      new ConfigStore(dir, { BROWX_CAPABILITIES: "read,navigation,eval" }).resolve().capabilities,
    ).toEqual(["read", "navigation", "eval"]);
  });

  it("merges an unstable patch onto the unstable keys on disk", () => {
    writeFileSync(cfg(), JSON.stringify({ user: { unstable: { a: 1, b: 2 } } }));
    const s = new ConfigStore(dir, {});
    writeFileSync(cfg(), JSON.stringify({ user: { unstable: { a: 1, c: 3 } } }));
    s.setLayer("user", { unstable: { b: 4 } });
    expect(onDisk()).toEqual({ user: { unstable: { a: 1, c: 3, b: 4 } } });
    expect(s.getLayer("user")).toEqual({ unstable: { a: 1, b: 4 } });
  });

  it("refuses to overwrite a file that became malformed, and keeps its own copy as it was", () => {
    writeFileSync(cfg(), JSON.stringify({ user: { capabilities: ["read"] } }));
    const s = new ConfigStore(dir, {});
    for (const broken of ["{ half", JSON.stringify({ user: { capabilities: "read" } }), "[]"]) {
      writeFileSync(cfg(), broken);
      expect(() => s.setLayer("user", { headless: true })).toThrow(ConfigWriteError);
      expect(() => s.resetLayer("user")).toThrow(/malformed.*left as it is/);
      expect(readFileSync(cfg(), "utf8")).toBe(broken);
      expect(s.getLayer("user")).toEqual({ capabilities: ["read"] });
    }
  });

  it.runIf(process.platform !== "win32")("refuses a config.json that is a symlink", () => {
    const target = join(dir, "elsewhere.json");
    writeFileSync(target, JSON.stringify({ user: { capabilities: ["read"] } }));
    symlinkSync(target, cfg());
    // The start-time read follows the link; only a write refuses it.
    const s = new ConfigStore(dir, {});
    expect(() => s.setLayer("user", { headless: true })).toThrow(/symbolic link/);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ user: { capabilities: ["read"] } });
    expect(lstatSync(cfg()).isSymbolicLink()).toBe(true);
  });

  it.runIf(process.platform !== "win32")("writes the file at 0600 and leaves no temp file", () => {
    const s = new ConfigStore(dir, {});
    s.setLayer("project", { headless: false });
    expect(statSync(cfg()).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("refuses a config.json path that is a directory", () => {
    mkdirSync(cfg());
    expect(() => new ConfigStore(dir, {})).toThrow("config file is not a regular file");
  });
});

describe("resolvedToEnv adapter", () => {
  it("round-trips through the env-shaped resolvers", () => {
    const env = resolvedToEnv({
      testAttributes: ["data-testid"],
      capabilities: ["read", "navigation"],
      confirmRequired: ["byob_action"],
      allowedOrigins: ["https://a.com"],
      blockedOrigins: [],
      headless: true,
      hideOverlaySelectors: [],
      plugins: [],
      unstable: {},
    });
    expect(env.BROWX_CAPABILITIES).toBe("read,navigation");
    expect(env.BROWX_HEADLESS).toBe("1");
    expect(env.BROWX_BLOCKED_ORIGINS).toBe("");
  });
});

// Sanity: config file path lands in the workspace root, not cwd (no-trace).
