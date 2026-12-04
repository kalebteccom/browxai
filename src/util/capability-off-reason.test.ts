import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
// `resolveCapabilities` reads the derived tool map, so load the tools-layer bootstrap.
import "../tools/tool-metadata.js";
import { capabilityOffReason, resolveCapabilities, type CapabilityConfig } from "./capabilities.js";
import { ConfigStore, resolvedToEnv } from "./config-store.js";
import { workspaceFileLabel } from "./workspace.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "browx-cap-off-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const save = (layers: object): void =>
  writeFileSync(join(dir, "config.json"), JSON.stringify(layers));

/** The capability set the server builds at start, from `dir` and `env`. */
function startCaps(env: NodeJS.ProcessEnv): CapabilityConfig {
  const store = new ConfigStore(dir, env);
  return {
    ...resolveCapabilities(resolvedToEnv(store.resolve())),
    sources: store.capabilitySources(),
  };
}

const ENV_WITH_DESKTOP = {
  BROWX_CAPABILITIES: "read,navigation,action,human,native-desktop",
};

describe("capabilityOffReason", () => {
  it("names the saved config file and key when a saved list narrows BROWX_CAPABILITIES", () => {
    save({ user: { capabilities: ["read", "navigation", "action", "human", "eval"] } });
    const caps = startCaps(ENV_WITH_DESKTOP);
    expect(caps.enabled.has("native-desktop")).toBe(false);
    const why = capabilityOffReason("native-desktop", caps);
    expect(why?.cause).toBe("saved-config");
    expect(why?.detail).toContain('"native-desktop" is in BROWX_CAPABILITIES');
    expect(why?.detail).toContain("$BROWX_WORKSPACE/config.json");
    expect(why?.detail).toContain("user.capabilities");
    expect(why?.detail).toContain('reset_config({scope:"user"})');
    expect(why?.detail).not.toContain(dir);
  });

  it("names the project layer when it is the saved list that wins", () => {
    save({
      user: { capabilities: ["read", "native-desktop"] },
      project: { capabilities: ["read"] },
    });
    const why = capabilityOffReason("native-desktop", startCaps(ENV_WITH_DESKTOP));
    expect(why?.cause).toBe("saved-config");
    expect(why?.detail).toContain("project.capabilities");
  });

  it("says the capability was never requested when neither the env nor a saved list names it", () => {
    const caps = startCaps({ BROWX_CAPABILITIES: "read,navigation,action,human" });
    const why = capabilityOffReason("eval", caps);
    expect(why?.cause).toBe("not-requested");
    expect(why?.detail).toContain('"eval" is not in BROWX_CAPABILITIES');
    expect(why?.detail).toContain("BROWX_CAPABILITIES=read,navigation,action,human,eval");
    expect(why?.detail).not.toContain("config.json");
  });

  it("says the capability is off by default when BROWX_CAPABILITIES is unset", () => {
    const why = capabilityOffReason("eval", startCaps({}));
    expect(why?.cause).toBe("not-requested");
    expect(why?.detail).toContain("off by default and BROWX_CAPABILITIES is not set");
  });

  it("says the start-time ceiling denies a capability only the saved list asks for", () => {
    save({ user: { capabilities: ["read", "navigation", "action", "human", "native-desktop"] } });
    const caps = startCaps({ BROWX_CAPABILITIES: "read,navigation,action,human" });
    const why = capabilityOffReason("native-desktop", caps);
    expect(why?.cause).toBe("ceiling");
    expect(why?.detail).toContain("operator's ceiling");
    expect(why?.detail).toContain("BROWX_CAPABILITIES=read,navigation,action,human,native-desktop");
  });

  it("is undefined for an enabled capability and for a set with no sources", () => {
    const caps = startCaps(ENV_WITH_DESKTOP);
    expect(capabilityOffReason("native-desktop", caps)).toBeUndefined();
    const { sources: _dropped, ...bare } = startCaps({});
    expect(capabilityOffReason("eval", bare)).toBeUndefined();
  });
});

describe("workspaceFileLabel", () => {
  it("prints ~/.browxai for the default workspace and $BROWX_WORKSPACE otherwise", () => {
    expect(workspaceFileLabel(join(homedir(), ".browxai"), "config.json")).toBe(
      "~/.browxai/config.json",
    );
    expect(workspaceFileLabel(dir, "config.json")).toBe("$BROWX_WORKSPACE/config.json");
  });
});
