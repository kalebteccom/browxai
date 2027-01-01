import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
  parseXmlStrict,
  STAGED_DESKTOP_HELPER_REL_PATH,
  verifyPayloadManifest,
} from "../../scripts/windows/verify-msix-payload.mjs";
import { PACKAGED_WINDOWS_HELPER_REL_PATH } from "../../src/util/windows-pipe-client.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const VERIFIER_CLI = join(ROOT, "scripts", "windows", "verify-msix-payload.mjs");
const TEMPLATE_MANIFEST = join(ROOT, "packaging", "windows", "Package.appxmanifest.template");
const BUILD_SCRIPT = join(ROOT, "scripts", "windows", "build-msix-unsigned.ps1");
const ASSETS_DIR = join(ROOT, "packaging", "windows", "Assets");

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function readTemplate(): string {
  return readFileSync(TEMPLATE_MANIFEST, "utf8");
}

function makeReleaseManifest(xml: string = readTemplate()): string {
  return xml
    .replace('Name="Kalebtec.Browxai.Placeholder"', 'Name="Kalebtec.Browxai"')
    .replace(
      'Publisher="CN=PlaceholderPublisher"',
      'Publisher="CN=12345678-1234-1234-1234-1234567890AB"',
    )
    .replace('Version="0.0.0.0"', 'Version="0.29.1.0"')
    .replace(
      "<PublisherDisplayName>Kalebtec (Placeholder)</PublisherDisplayName>",
      "<PublisherDisplayName>Kalebtec</PublisherDisplayName>",
    );
}

function createValidStagedTree(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-msix-stage-"));
  tempDirs.push(dir);
  mkdirSync(join(dir, "Assets"), { recursive: true });
  mkdirSync(join(dir, "es-ES"), { recursive: true });
  mkdirSync(join(dir, "Resources", "node"), { recursive: true });
  mkdirSync(join(dir, "Resources", "app", "dist"), { recursive: true });
  mkdirSync(join(dir, "Resources", "app", "node_modules", "zod"), { recursive: true });
  mkdirSync(join(dir, "Resources", "bin"), { recursive: true });
  mkdirSync(join(dir, "Resources", "helpers"), { recursive: true });

  copyFileSync(TEMPLATE_MANIFEST, join(dir, "AppxManifest.xml"));
  copyFileSync(join(ASSETS_DIR, "Square44x44Logo.png"), join(dir, "Assets", "Square44x44Logo.png"));
  copyFileSync(
    join(ASSETS_DIR, "Square150x150Logo.png"),
    join(dir, "Assets", "Square150x150Logo.png"),
  );
  copyFileSync(join(ASSETS_DIR, "StoreLogo.png"), join(dir, "Assets", "StoreLogo.png"));

  writeFileSync(join(dir, "Browxai.App.exe"), "MZ-app-binary");
  writeFileSync(join(dir, "Browxai.App.dll"), "MZ-app-dll");
  writeFileSync(join(dir, "Browxai.Core.dll"), "MZ-core-dll");
  writeFileSync(join(dir, "WinRT.Runtime.dll"), "MZ-winrt-dll");
  writeFileSync(join(dir, "es-ES", "Browxai.App.resources.dll"), "MZ-es-res-dll");
  writeFileSync(join(dir, "Resources", "node", "node.exe"), "MZ-node-binary");
  writeFileSync(join(dir, "Resources", "node", "node-LICENSE"), "MIT");
  writeFileSync(
    join(dir, "Resources", "app", "package.json"),
    JSON.stringify({ name: "browxai", version: "0.29.1", scripts: { build: "tsc" } }),
  );
  writeFileSync(join(dir, "Resources", "app", "dist", "cli.js"), "console.log('ok');\n");
  writeFileSync(join(dir, "Resources", "app", "node_modules", "zod", "index.js"), "export {};\n");
  writeFileSync(join(dir, "Resources", "bin", "browxai.exe"), "MZ-cli-shim");
  const helperBytes = Buffer.from("MZ-desktop-helper-binary");
  const helperSha256 = createHash("sha256").update(helperBytes).digest("hex");
  writeFileSync(join(dir, ...STAGED_DESKTOP_HELPER_REL_PATH.split("/")), helperBytes);
  writeFileSync(
    join(dir, "Resources", "helpers", "helper-pin.txt"),
    `${helperSha256}\n${helperBytes.byteLength}\n`,
    "ascii",
  );
  writeFileSync(join(dir, "Resources", "THIRD_PARTY_NOTICES.md"), "# Notices\n");
  writeFileSync(join(dir, "Resources", "sbom.cdx.json"), '{"bomFormat":"CycloneDX"}\n');
  return dir;
}

describe("verify-msix-payload audit and manifest verification", () => {
  it("aligns staged desktop helper relative path across verifier, build script, and pipe client", () => {
    expect(STAGED_DESKTOP_HELPER_REL_PATH).toBe("Resources/helpers/browxai-desktop-helper.exe");
    expect(PACKAGED_WINDOWS_HELPER_REL_PATH).toBe(STAGED_DESKTOP_HELPER_REL_PATH);
    const ps1 = readFileSync(BUILD_SCRIPT, "utf8");
    expect(ps1).toContain("Resources\\helpers\\browxai-desktop-helper.exe");
  });

  it("passes on a valid staged MSIX tree and round-trips payload-manifest.sha256", () => {
    const stage = createValidStagedTree();
    const audit = auditStagedMsixTree(stage, { requirePlaceholderIdentity: true });
    expect(audit.ok).toBe(true);
    expect(audit.errors).toEqual([]);
    expect(audit.fileCount).toBeGreaterThanOrEqual(14);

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

  it("fails closed when the required desktop helper binary is missing", () => {
    const stage = createValidStagedTree();
    rmSync(join(stage, ...STAGED_DESKTOP_HELPER_REL_PATH.split("/")));

    const audit = auditStagedMsixTree(stage);
    expect(audit.ok).toBe(false);
    expect(audit.errors.some((e) => e.includes(STAGED_DESKTOP_HELPER_REL_PATH))).toBe(true);
  });

  it("fails closed on WebView2 files and unallowlisted .exe, .node, or .dll binaries", () => {
    const stage = createValidStagedTree();
    writeFileSync(join(stage, "WebView2Loader.dll"), "forbidden");
    writeFileSync(join(stage, "Microsoft.Web.WebView2.Core.dll"), "forbidden");
    writeFileSync(join(stage, "rogue.exe"), "MZ-rogue");
    writeFileSync(join(stage, "Resources", "app", "node_modules", "zod", "addon.node"), "MZ-addon");
    writeFileSync(join(stage, "injected.dll"), "MZ-injected");
    writeFileSync(join(stage, "Resources", "app", "node_modules", "zod", "native.dll"), "MZ-bad");

    const audit = auditStagedMsixTree(stage);
    expect(audit.ok).toBe(false);
    expect(audit.errors.some((e) => e.includes("WebView2Loader.dll"))).toBe(true);
    expect(audit.errors.some((e) => e.includes("Microsoft.Web.WebView2.Core.dll"))).toBe(true);
    expect(audit.errors.some((e) => e.includes("unexpected .exe") && e.includes("rogue.exe"))).toBe(
      true,
    );
    expect(
      audit.errors.some((e) => e.includes("unexpected .node") && e.includes("addon.node")),
    ).toBe(true);
    expect(
      audit.errors.some((e) => e.includes("unexpected .dll") && e.includes("injected.dll")),
    ).toBe(true);
    expect(
      audit.errors.some((e) => e.includes("unexpected .dll") && e.includes("native.dll")),
    ).toBe(true);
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

  it("rejects XML DTD, ENTITY declarations, unknown entities, and malformed XML", () => {
    expect(() =>
      parseXmlStrict('<?xml version="1.0"?><!DOCTYPE Package [<!ENTITY x "y">]><Package/>'),
    ).toThrow(/DTD, ENTITY/);
    expect(() => parseXmlStrict('<Package attr="&custom;" />')).toThrow(/disallowed or unknown/);
    expect(() => parseXmlStrict("<Package><Child></Other></Package>")).toThrow(/mismatched/);

    const dtdManifest = readTemplate().replace(
      "<Package",
      '<!DOCTYPE Package [<!ENTITY xxe "evil">]>\n<Package',
    );
    expect(auditAppxManifestXml(dtdManifest).some((e) => e.includes("parse error"))).toBe(true);
  });

  it("rejects disallowed extensions (protocol, fullTrustProcess, comServer, appExtension)", () => {
    const base = readTemplate();

    const cases: Array<[string, string]> = [
      [
        "windows.protocol",
        '<uap:Extension Category="windows.protocol"><uap:Protocol Name="browxai" /></uap:Extension>',
      ],
      [
        "windows.fullTrustProcess",
        '<desktop:Extension Category="windows.fullTrustProcess" Executable="Browxai.App.exe" />',
      ],
      [
        "windows.comServer",
        '<desktop:Extension Category="windows.comServer"><desktop:ComServer /></desktop:Extension>',
      ],
      [
        "windows.appExtension",
        '<uap:Extension Category="windows.appExtension"><uap:AppExtension Name="ext" Id="id" DisplayName="Ext" /></uap:Extension>',
      ],
    ];

    for (const [category, snippet] of cases) {
      const xml = base.replace("</Extensions>", `        ${snippet}\n      </Extensions>`);
      const errs = auditAppxManifestXml(xml);
      expect(errs.length, category).toBeGreaterThan(0);
      expect(
        errs.some((e) => e.includes("disallowed Extension Category") && e.includes(category)),
        `${category}: ${errs.join("; ")}`,
      ).toBe(true);
    }
  });

  it("rejects non-self-closing extra capabilities, unvirtualizedResources, allowElevation, and FileSystemWriteVirtualization", () => {
    const base = readTemplate();

    // Non-self-closing extra capability (regexes that only check `/>` miss this!)
    const nonSelfClosingCap = base.replace(
      '<rescap:Capability Name="runFullTrust" />',
      '<rescap:Capability Name="runFullTrust" />\n    <rescap:Capability Name="broadFileSystemAccess"></rescap:Capability>',
    );
    expect(
      auditAppxManifestXml(nonSelfClosingCap).some((e) => e.includes("broadFileSystemAccess")),
    ).toBe(true);

    // unvirtualizedResources capability
    const unvirtCap = base.replace(
      '<rescap:Capability Name="runFullTrust" />',
      '<rescap:Capability Name="runFullTrust" />\n    <rescap:Capability Name="unvirtualizedResources" />',
    );
    const unvirtErrs = auditAppxManifestXml(unvirtCap);
    expect(unvirtErrs.some((e) => e.includes("unvirtualizedResources"))).toBe(true);

    // allowElevation capability
    const allowElev = base.replace(
      '<rescap:Capability Name="runFullTrust" />',
      '<rescap:Capability Name="runFullTrust" />\n    <rescap:Capability Name="allowElevation" />',
    );
    expect(auditAppxManifestXml(allowElev).some((e) => e.includes("allowElevation"))).toBe(true);

    // FileSystemWriteVirtualization bypass declared
    const virtBypass = base
      .replace(
        'xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"',
        'xmlns:desktop6="http://schemas.microsoft.com/appx/manifest/desktop/windows10/6"\n  xmlns:rescap="http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities"',
      )
      .replace(
        "</Properties>",
        "    <desktop6:FileSystemWriteVirtualization>disabled</desktop6:FileSystemWriteVirtualization>\n  </Properties>",
      );
    expect(
      auditAppxManifestXml(virtBypass).some((e) => e.includes("FileSystemWriteVirtualization")),
    ).toBe(true);

    // WebView2 reference
    const badWebView = base.replace("</Properties>", "<WebView2 /></Properties>");
    expect(auditAppxManifestXml(badWebView).some((e) => e.includes("WebView2"))).toBe(true);
  });

  it("rejects StartupTask Enabled=true and retargeted AppExecutionAlias executables", () => {
    const base = readTemplate();

    const enabledStartup = base.replace('Enabled="false"', 'Enabled="true"');
    expect(auditAppxManifestXml(enabledStartup).some((e) => e.includes('Enabled="false"'))).toBe(
      true,
    );

    const retargetedAlias = base.replace(
      'Executable="Resources\\bin\\browxai.exe"',
      'Executable="Resources\\node\\node.exe"',
    );
    expect(
      auditAppxManifestXml(retargetedAlias).some(
        (e) => e.includes("AppExecutionAlias") && e.includes("Resources\\bin\\browxai.exe"),
      ),
    ).toBe(true);
  });

  it("refuses mixed placeholder/release identities and refuses placeholders in release mode", () => {
    const base = readTemplate();

    // Mixed: real Name + placeholder Publisher
    const realNamePlaceholderPub = base.replace(
      'Name="Kalebtec.Browxai.Placeholder"',
      'Name="Kalebtec.Browxai"',
    );
    expect(
      auditAppxManifestXml(realNamePlaceholderPub).some((e) =>
        e.includes("mixed placeholder and release Identity"),
      ),
    ).toBe(true);

    // Mixed: placeholder Name + real Publisher
    const placeholderNameRealPub = base.replace(
      'Publisher="CN=PlaceholderPublisher"',
      'Publisher="CN=12345678-1234-1234-1234-1234567890AB"',
    );
    expect(
      auditAppxManifestXml(placeholderNameRealPub).some((e) =>
        e.includes("mixed placeholder and release Identity"),
      ),
    ).toBe(true);

    // Mixed: real Identity + placeholder PublisherDisplayName
    const realIdPlaceholderDisplay = base
      .replace('Name="Kalebtec.Browxai.Placeholder"', 'Name="Kalebtec.Browxai"')
      .replace(
        'Publisher="CN=PlaceholderPublisher"',
        'Publisher="CN=12345678-1234-1234-1234-1234567890AB"',
      )
      .replace('Version="0.0.0.0"', 'Version="0.29.1.0"');
    expect(
      auditAppxManifestXml(realIdPlaceholderDisplay).some((e) =>
        e.includes("placeholder PublisherDisplayName"),
      ),
    ).toBe(true);

    // --release-mode refuses placeholder identity and 0.0.0.0 version
    const releaseErrsOnPlaceholder = auditAppxManifestXml(base, { releaseMode: true });
    expect(releaseErrsOnPlaceholder.some((e) => e.includes("placeholder Identity Name"))).toBe(
      true,
    );
    expect(releaseErrsOnPlaceholder.some((e) => e.includes("placeholder Identity Publisher"))).toBe(
      true,
    );
    expect(releaseErrsOnPlaceholder.some((e) => e.includes('Version "0.0.0.0"'))).toBe(true);

    const releaseWithZeroVersion = makeReleaseManifest(base).replace(
      'Version="0.29.1.0"',
      'Version="0.0.0.0"',
    );
    expect(
      auditAppxManifestXml(releaseWithZeroVersion, { releaseMode: true }).some((e) =>
        e.includes('Version "0.0.0.0"'),
      ),
    ).toBe(true);

    // Valid release manifest passes --release-mode (both API and CLI)
    const validRelease = makeReleaseManifest(base);
    expect(auditAppxManifestXml(validRelease, { releaseMode: true })).toEqual([]);

    const stage = createValidStagedTree();
    expect(() =>
      execFileSync(process.execPath, [VERIFIER_CLI, "--stage", stage, "--release-mode"], {
        encoding: "utf8",
        stdio: "pipe",
      }),
    ).toThrow();

    writeFileSync(join(stage, "AppxManifest.xml"), validRelease);
    const cliReleaseOut = execFileSync(
      process.execPath,
      [VERIFIER_CLI, "--stage", stage, "--release-mode"],
      { encoding: "utf8" },
    );
    expect(cliReleaseOut).toContain("verify-msix-payload: ok");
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
