import test from "node:test";
import assert from "node:assert/strict";
import { CATALOG } from "../src/missions/catalog.js";
import { validateCatalog } from "../src/missions/schema.js";
import { NATIVE_TOOLS } from "../../src/harness/manifest.js";

test("catalog covers the manifest and registered surfaces", () => {
  const result = validateCatalog(CATALOG);
  assert.equal(result.manifestTools.length, 202);
  assert.ok(CATALOG.some((mission) => mission.id === "extensions-browser"));
  assert.ok(result.rowlessCapabilities.includes("byob-attach"));
});

test("the manifest holds no native tool", () => {
  const inManifest = new Set(validateCatalog(CATALOG).manifestTools);
  assert.deepEqual(
    NATIVE_TOOLS.filter((tool) => inManifest.has(tool)),
    [],
  );
  assert.equal(inManifest.size + NATIVE_TOOLS.length, 219);
});
