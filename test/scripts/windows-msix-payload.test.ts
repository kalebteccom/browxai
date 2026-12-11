import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  auditAppxManifestXml,
  auditStagedMsixTree,
  generatePayloadManifest,
  verifyPayloadManifest,
} from "../../scripts/windows/verify-msix-payload.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const VERIFIER_CLI = join(ROOT, "scripts", "windows", "verify-msix-payload.mjs");
const TEMPLATE_MANIFEST = join(ROOT, "packaging", "windows", "Package.appxmanifest.template");
const ASSETS_DIR = join(ROOT, "packaging", "windows", "Assets");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createValidStagedTree(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-msix-stage-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "Assets"), { recursive: true });
  mkdirSync(join(dir, "Resources", "node"), { recursive: true });
  mkdirSync(join(dir, "Resources", "app", "dist"), { recursive: true });
  mkdirSync(join(dir, "Resources", "app", "node_modules", "zod"), { recursive: true });
  mkdirSync(join(dir, "Resources", "bin"), { recursive: true });

  copyFileSync(TEMPLATE_MANIFEST, join(dir, "AppxManifest.xml"));
  copyFileSync(join(ASSETS_DIR, "Square44x44Logo.png"), join(dir, "Assets", "Square44x44Logo.png"));
  copyFileSync(
    join(ASSETS_DIR, "Square150x150Logo.png"),
    join(dir, "Assets", "Square150x150Logo.png"),
  );
  copyFileSync(join(ASSETS_DIR, "StoreLogo.png"), join(dir, "Assets", "StoreLogo.png"));

  writeFileSync(join(dir, "Browxai.App.exe"), "MZ-app-binary");
  writeFileSync(join(dir, "Resources", "node", "node.exe"), "MZ-node-binary");
  writeFileSync(join(dir, "Resources", "node", "node-LICENSE"), "MIT");
  writeFileSync(
    join(dir, "Resources", "app", "package.json"),
    JSON.stringify({ name: "browxai", version: "0.29.1", scripts: { build: "tsc" } }),
  );
  writeFileSync(join(dir, "Resources", "app", "dist", "cli.js"), "console.log('ok');\n");
  writeFileSync(join(dir, "Resources", "app", "node_modules", "zod", "index.js"), "export {};\n");
  writeFileSync(join(dir, "Resources", "bin", "browxai.exe"), "MZ-cli-shim");
  writeFileSync(join(dir, "Resources", "THIRD_PARTY_NOTICES.md"), "# Notices\n");
  writeFileSync(join(dir, "Resources", "sbom.cdx.json"), '{"bomFormat":"CycloneDX"}\n');
  return dir;
}

describe("verify-msix-payload audit and manifest verification", () => {
  it("passes on a valid staged MSIX tree and round-trips payload-manifest.sha256", () => {
    const stage = createValidStagedTree();
    const audit = auditStagedMsixTree(stage, { requirePlaceholderIdentity: true });
    expect(audit.ok).toBe(true);
    expect(audit.errors).toEqual([]);
    expect(audit.fileCount).toBeGreaterThanOrEqual(13);

    const manifest1 = generatePayloadManifest(stage);
    const manifest2 = generatePayloadManifest(stage);
    expect(manifest1).toBe(manifest2);
    expect(verifyPayloadManifest(stage, manifest1)).toEqual({ ok: true, errors: [] });

    const outManifest = join(mkdtempSync(join(tmpdir(), "browxai-msix-out-")), "payload.sha256");
    tempDirs.push(dirname(outManifest));
    const stdout = execFileSync(
      process.execPath,
      [
        VERIFIER_CLI,
        "--stage",
        stage,
        "--require-placeholder-identity",
        "--write-manifest",
        outManifest,
      ],
      { encoding: "utf8" },
    );
    expect(stdout).toContain("verify-msix-payload: ok");
    expect(readFileSync(outManifest, "utf8")).toBe(manifest1);

    const verifyOut = execFileSync(
      process.execPath,
      [VERIFIER_CLI, "--stage", stage, "--verify-manifest", outManifest],
      { encoding: "utf8" },
    );
    expect(verifyOut).toContain("verify-msix-payload: ok");
  });

  it("fails closed on WebView2 files anywhere in the staged tree", () => {
    const stage = createValidStagedTree();
    writeFileSync(join(stage, "WebView2Loader.dll"), "forbidden");
    writeFileSync(join(stage, "Microsoft.Web.WebView2.Core.dll"), "forbidden");

    const audit = auditStagedMsixTree(stage);
    expect(audit.ok).toBe(false);
    expect(audit.errors.some((e) => e.includes("WebView2Loader.dll"))).toBe(true);
    expect(audit.errors.some((e) => e.includes("Microsoft.Web.WebView2.Core.dll"))).toBe(true);
  });

  it("fails closed on symlinks inside Resources/app/node_modules", () => {
    const stage = createValidStagedTree();
    const target = join(stage, "Resources", "app", "node_modules", "zod", "index.js");
    symlinkSync(target, join(stage, "Resources", "app", "node_modules", "zod", "link.js"));

    const audit = auditStagedMsixTree(stage);
    expect(audit.ok).toBe(false);
    expect(audit.errors.some((e) => e.includes("symlink / reparse point forbidden"))).toBe(true);
    expect(() => generatePayloadManifest(stage)).toThrow(/symlinks/);
  });

  it("fails closed on signing, certificate, or secret-shaped files", () => {
    const stage = createValidStagedTree();
    writeFileSync(join(stage, "test-cert.pfx"), "secret");
    writeFileSync(join(stage, "Resources", "app", ".env"), "SECRET=1");

    const audit = auditStagedMsixTree(stage);
    expect(audit.ok).toBe(false);
    expect(audit.errors.some((e) => e.includes("test-cert.pfx"))).toBe(true);
    expect(audit.errors.some((e) => e.includes(".env"))).toBe(true);
  });

  it("fails closed on unhoisted .pnpm stores, dist sourcemaps, and lifecycle scripts", () => {
    const stage = createValidStagedTree();
    mkdirSync(join(stage, "Resources", "app", "node_modules", ".pnpm"), { recursive: true });
    writeFileSync(join(stage, "Resources", "app", "dist", "cli.js.map"), "{}");
    writeFileSync(
      join(stage, "Resources", "app", "package.json"),
      JSON.stringify({ name: "browxai", version: "0.29.1", scripts: { postinstall: "evil" } }),
    );

    const audit = auditStagedMsixTree(stage);
    expect(audit.ok).toBe(false);
    expect(audit.errors.some((e) => e.includes(".pnpm"))).toBe(true);
    expect(audit.errors.some((e) => e.includes("cli.js.map"))).toBe(true);
    expect(audit.errors.some((e) => e.includes("postinstall"))).toBe(true);
  });

  it("fails closed on missing required files and manifest capability widening", () => {
    const stage = createValidStagedTree();
    rmSync(join(stage, "Resources", "bin", "browxai.exe"));

    const widenedManifest = readFileSync(TEMPLATE_MANIFEST, "utf8").replace(
      '<rescap:Capability Name="runFullTrust" />',
      '<rescap:Capability Name="runFullTrust" />\n    <rescap:Capability Name="broadFileSystemAccess" />',
    );
    writeFileSync(join(stage, "AppxManifest.xml"), widenedManifest);

    const audit = auditStagedMsixTree(stage);
    expect(audit.ok).toBe(false);
    expect(audit.errors.some((e) => e.includes("Resources/bin/browxai.exe"))).toBe(true);
    expect(audit.errors.some((e) => e.includes("broadFileSystemAccess"))).toBe(true);

    const badWebView = readFileSync(TEMPLATE_MANIFEST, "utf8").replace(
      "</Properties>",
      "<WebView2 /></Properties>",
    );
    expect(auditAppxManifestXml(badWebView).some((e) => e.includes("WebView2"))).toBe(true);
  });

  it("detects modified, missing, and extra files during payload-manifest verification", () => {
    const stage = createValidStagedTree();
    const manifest = generatePayloadManifest(stage);

    // 1. Modified file
    writeFileSync(join(stage, "Browxai.App.exe"), "tampered-binary");
    const modRes = verifyPayloadManifest(stage, manifest);
    expect(modRes.ok).toBe(false);
    expect(modRes.errors.some((e) => e.includes("SHA-256 mismatch for Browxai.App.exe"))).toBe(
      true,
    );

    // 2. Restore and add extra file
    writeFileSync(join(stage, "Browxai.App.exe"), "MZ-app-binary");
    writeFileSync(join(stage, "injected.dll"), "extra");
    const extraRes = verifyPayloadManifest(stage, manifest);
    expect(extraRes.ok).toBe(false);
    expect(extraRes.errors.some((e) => e.includes("unexpected extra file"))).toBe(true);

    // 3. Remove extra file and delete a required file
    rmSync(join(stage, "injected.dll"));
    rmSync(join(stage, "Resources", "node", "node-LICENSE"));
    const missRes = verifyPayloadManifest(stage, manifest);
    expect(missRes.ok).toBe(false);
    expect(missRes.errors.some((e) => e.includes("missing file listed in manifest"))).toBe(true);
  });
});
