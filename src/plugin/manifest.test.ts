// Manifest parser + semver helpers.

import { describe, it, expect } from "vitest";
import {
  isApiVersionCompatible,
  parseManifestField,
  RESERVED_NAMESPACES,
  satisfiesRange,
} from "./manifest.js";

describe("parseManifestField", () => {
  it("accepts a minimal valid manifest", () => {
    const m = parseManifestField({
      apiVersion: "1.0.0",
      namespace: "demo",
      register: "dist/index.js",
    });
    expect(m.namespace).toBe("demo");
    expect(m.capabilities).toEqual([]);
    expect(m.dependsOn).toEqual([]);
  });

  const base = { apiVersion: "1.0.0", register: "dist/index.js" };
  it.each([
    { label: "an empty namespace", manifests: [{ ...base, namespace: "" }], error: /namespace/ },
    {
      label: "an invalid namespace shape",
      manifests: [{ ...base, namespace: "Bad-NS!" }],
      error: /namespace/,
    },
    {
      label: "a reserved namespace",
      manifests: [...RESERVED_NAMESPACES].map((namespace) => ({ ...base, namespace })),
      error: /reserved/,
    },
    {
      label: "a dependsOn entry without plugin/version",
      manifests: [{ ...base, namespace: "demo", dependsOn: [{ plugin: "" }] }],
      error: /./,
    },
    {
      label: "a whitespace-only dependsOn version",
      manifests: [{ ...base, namespace: "demo", dependsOn: [{ plugin: "dep", version: "   " }] }],
      error: /dependsOn\[\]\.version/,
    },
    {
      label: "an overlong namespace (> 64 chars)",
      manifests: [{ ...base, namespace: "a".repeat(65) }],
      error: /64/,
    },
    {
      label: "invalid capability names",
      manifests: [
        { ...base, namespace: "demo", capabilities: ["BAD"] },
        { ...base, namespace: "demo", capabilities: ["read write"] },
        { ...base, namespace: "demo", capabilities: ["1read"] },
      ],
      error: /capabilities/,
    },
  ])("rejects $label", ({ manifests, error }) => {
    for (const m of manifests) expect(() => parseManifestField(m)).toThrow(error);
  });
});

describe("isApiVersionCompatible", () => {
  it.each([
    ["1.0.0", "1.5.0", true],
    ["1.5.0", "1.0.0", false],
    ["2.0.0", "1.0.0", false],
    ["^1.0.0", "1.0.0", true],
    ["<1.0.0", "1.0.0", false],
    ["<=1.0.0", "1.0.0", false],
    [">1.0.0", "1.0.0", false],
    ["1.0.0garbage", "1.0.0", false],
    ["   ", "1.0.0", false],
    ["1.0.0", "1.0.0bad", false],
  ])("plugin %s on runtime %s is compatible: %s", (plugin, runtime, expected) => {
    expect(isApiVersionCompatible(plugin, runtime)).toBe(expected);
  });
});

describe("satisfiesRange", () => {
  it.each([
    ["0.0.1", "*", true],
    ["1.0.0", "", false],
    ["1.0.0", "   ", false],
    ["1.2.3", "^1.0.0", true],
    ["1.0.0", "^1.0.0", true],
    ["2.0.0", "^1.0.0", false],
    ["0.1.2", "^0.1.0", true],
    ["0.2.0", "^0.1.0", false],
    ["0.0.1", "^0.0.1", true],
    ["0.0.2", "^0.0.1", false],
    ["1.0.5", "~1.0.0", true],
    ["1.1.0", "~1.0.0", false],
    ["2.0.0", ">=1.5.0", true],
    ["1.0.0", ">=1.5.0", false],
    ["1.4.9", "<1.5.0", true],
    ["1.5.0", "<1.5.0", false],
    ["1.5.0", "<=1.5.0", true],
    ["1.5.1", "<=1.5.0", false],
    ["1.5.1", ">1.5.0", true],
    ["1.5.0", ">1.5.0", false],
    ["1.2.3", "=1.2.3", true],
    ["1.2.4", "=1.2.3", false],
    ["1.2.3", "1.2.3", true],
    ["1.2.4", "1.2.3", false],
    ["1.2.3-alpha", ">=1.0.0", false],
    ["1.2.3", "^1.0.0junk", false],
  ])("version %s against range %s: %s", (version, range, expected) => {
    expect(satisfiesRange(version, range)).toBe(expected);
  });

  it("returns false for non-string version or range", () => {
    for (const bad of [undefined, null, 123, {}]) {
      expect(satisfiesRange(bad as string, "^1.0.0")).toBe(false);
      expect(satisfiesRange("1.0.0", bad as string)).toBe(false);
    }
  });
});
