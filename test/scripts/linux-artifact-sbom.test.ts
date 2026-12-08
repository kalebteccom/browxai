// scripts/linux/gen-artifact-sbom.mjs: the per-artifact CycloneDX SBOM (RFC 0026
// section 7). Hermetic: it reads a throwaway app tree and writes one JSON file.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SPAWN_TEST_TIMEOUT } from "./_guard-tree.js";
import { REPO } from "./_linux-artifact-fixture.js";

const SCRIPT = join(REPO, "scripts/linux/gen-artifact-sbom.mjs");
const NODE_SHA = "a".repeat(64);
const TARBALL_SHA = "b".repeat(64);

function put(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

function run(app: string, out: string, overrides: Record<string, string> = {}) {
  const args: Record<string, string> = {
    "--app": app,
    "--arch": "arm64",
    "--node-version": "26.13.1",
    "--node-file": "node-v26.13.1-linux-arm64.tar.xz",
    "--node-sha256": NODE_SHA,
    "--node-tarball-sha256": TARBALL_SHA,
    "--source-date-epoch": "1700000000",
    "--out": out,
    ...overrides,
  };
  return spawnSync("node", [SCRIPT, ...Object.entries(args).flat()], { encoding: "utf8" });
}

describe("gen-artifact-sbom.mjs", { timeout: SPAWN_TEST_TIMEOUT }, () => {
  let dir: string;
  let app: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "browxai-sbom-"));
    app = join(dir, "app");
    put(join(app, "package.json"), '{"name":"browxai","version":"1.2.3"}');
    const nm = join(app, "node_modules");
    put(join(nm, "zod/package.json"), '{"name":"zod","version":"4.6.7","license":"MIT"}');
    put(
      join(nm, "@scope/pkg/package.json"),
      '{"name":"@scope/pkg","version":"2.0.0","license":"(MIT OR Apache-2.0)"}',
    );
    put(
      join(nm, "dual/package.json"),
      '{"name":"dual","version":"1.0.0","license":"Apache-2.0 OR MIT"}',
    );
    put(
      join(nm, "odd/package.json"),
      '{"name":"odd","version":"0.1.0","license":"SEE LICENSE IN FILE"}',
    );
    put(join(nm, "nolicense/package.json"), '{"name":"nolicense","version":"0.0.1"}');
    // The same package nested under another one is listed once.
    put(
      join(nm, "dual/node_modules/zod/package.json"),
      '{"name":"zod","version":"4.6.7","license":"MIT"}',
    );
    // A different version nested is its own component.
    put(join(nm, "dual/node_modules/zod-old/package.json"), '{"name":"zod-old","version":"1.0.0"}');
    // Dot directories and folders without a package.json are skipped.
    put(join(nm, ".pnpm/lock.yaml"), "x");
    put(join(nm, "plain-folder/readme.md"), "x");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("lists production packages sorted by purl, then the bundled Node", () => {
    const out = join(dir, "sbom.json");
    const r = run(app, out);
    expect(r.status, r.stderr).toBe(0);
    const sbom = JSON.parse(readFileSync(out, "utf8"));
    expect(sbom.bomFormat).toBe("CycloneDX");
    expect(sbom.specVersion).toBe("1.5");
    expect(sbom).not.toHaveProperty("serialNumber");
    const purls = sbom.components.map((c: { purl: string }) => c.purl);
    expect(purls).toEqual([...purls].sort());
    expect(purls).toEqual([
      "pkg:generic/nodejs@26.13.1?os=linux&arch=arm64",
      "pkg:npm/%40scope/pkg@2.0.0",
      "pkg:npm/dual@1.0.0",
      "pkg:npm/nolicense@0.0.1",
      "pkg:npm/odd@0.1.0",
      "pkg:npm/zod-old@1.0.0",
      "pkg:npm/zod@4.6.7",
    ]);
    expect(sbom.metadata.component.purl).toBe("pkg:npm/browxai@1.2.3");
  });

  it("describes the Node component with the hashes it was given", () => {
    const out = join(dir, "sbom-node.json");
    run(app, out);
    const sbom = JSON.parse(readFileSync(out, "utf8"));
    const node = sbom.components.find((c: { name: string }) => c.name === "node");
    expect(node.type).toBe("application");
    expect(node.version).toBe("26.13.1");
    expect(node.hashes).toEqual([{ alg: "SHA-256", content: NODE_SHA }]);
    expect(node.licenses).toEqual([{ license: { id: "MIT" } }]);
    expect(node.externalReferences[0].url).toBe(
      "https://nodejs.org/dist/v26.13.1/node-v26.13.1-linux-arm64.tar.xz",
    );
    expect(node.externalReferences[0].hashes).toEqual([{ alg: "SHA-256", content: TARBALL_SHA }]);
  });

  it("maps licenses to ids, expressions or names, and omits a missing one", () => {
    const out = join(dir, "sbom-lic.json");
    run(app, out);
    const sbom = JSON.parse(readFileSync(out, "utf8"));
    const byName = (n: string) => sbom.components.find((c: { name: string }) => c.name === n);
    expect(byName("zod").licenses).toEqual([{ license: { id: "MIT" } }]);
    expect(byName("@scope/pkg").licenses).toEqual([{ expression: "(MIT OR Apache-2.0)" }]);
    expect(byName("dual").licenses).toEqual([{ expression: "Apache-2.0 OR MIT" }]);
    expect(byName("odd").licenses).toEqual([{ license: { name: "SEE LICENSE IN FILE" } }]);
    expect(byName("nolicense")).not.toHaveProperty("licenses");
  });

  it("takes its timestamp from the source date epoch and is byte-identical across runs", () => {
    const a = join(dir, "a.json");
    const b = join(dir, "b.json");
    run(app, a);
    run(app, b);
    expect(readFileSync(a).equals(readFileSync(b))).toBe(true);
    expect(JSON.parse(readFileSync(a, "utf8")).metadata.timestamp).toBe("2023-11-14T22:13:20.000Z");
    const later = join(dir, "later.json");
    run(app, later, { "--source-date-epoch": "1700000001" });
    expect(readFileSync(later, "utf8")).not.toBe(readFileSync(a, "utf8"));
  });

  it("rejects a malformed digest and a missing argument", () => {
    expect(run(app, join(dir, "x.json"), { "--node-sha256": "ABC" }).status).toBe(1);
    const missing = spawnSync("node", [SCRIPT, "--app", app], { encoding: "utf8" });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("missing --arch");
  });
});
