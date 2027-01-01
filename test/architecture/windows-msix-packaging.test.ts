// Architecture fitness tests for Windows unsigned MSIX packaging and Microsoft Store
// submission templates (RFC 0028 Slice W5, sections 7.1, 7.2, 8.1 to 8.5, 9, 11.1).
//
// Enforces:
// 1. Package.appxmanifest.template has zero WebView2 references, minimal capabilities
//    (strictly rescap:runFullTrust only), placeholder publisher/identity only,
//    no FileSystemWriteVirtualization bypass or unvirtualizedResources, matching
//    StartupTask id, and valid PNG assets.
// 2. packaging/windows/, scripts/windows/, and .github/workflows/ hold zero certificates,
//    zero signing secrets, zero signtool invocations, zero Partner Center credentials,
//    and zero synthetic Microsoft package family suffixes.
// 3. build-msix-unsigned.ps1 performs zero PATH lookups for MakeAppx.exe or node.exe,
//    requires browxai-desktop-helper.exe at the canonical staged path, and supports
//    -ReleaseMode and -PackFromStaged.
// 4. packaging/node-pins.json holds a valid 64-hex win-x64 SHA-256 entry matching the
//    pinned Node version.
// 5. docs/threat-model.md includes all nine Windows native app threat rows.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  auditAppxManifestXml,
  parseXmlStrict,
  STAGED_DESKTOP_HELPER_REL_PATH,
} from "../../scripts/windows/verify-msix-payload.mjs";
import { PACKAGED_WINDOWS_HELPER_REL_PATH } from "../../src/util/windows-pipe-client.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

function walkFiles(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, acc);
    else acc.push(full);
  }
  return acc;
}

function pngDimensions(filePath: string): { width: number; height: number } {
  const buf = readFileSync(filePath);
  const magic = buf.subarray(0, 8);
  expect(magic.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe("Windows MSIX manifest template and visual assets", () => {
  const manifestText = read("packaging/windows/Package.appxmanifest.template");

  it("passes all AppxManifest security invariants with placeholder identity only", () => {
    expect(auditAppxManifestXml(manifestText, { requirePlaceholderIdentity: true })).toEqual([]);
    expect(manifestText).not.toMatch(/webview2/i);
    expect(manifestText).not.toMatch(/8wekyb3d8bbwe/i);
    expect(manifestText).not.toContain("xmlns:desktop6");
    expect(manifestText).not.toContain("<desktop6:FileSystemWriteVirtualization>");
    expect(manifestText).toContain('Version="0.0.0.0"');
    expect(manifestText).toContain(
      "<PublisherDisplayName>Kalebtec (Placeholder)</PublisherDisplayName>",
    );
  });

  it("declares the Windows App Runtime 1.8 PackageDependency matching Browxai.App.csproj", () => {
    const csproj = read("windows/Browxai.App/Browxai.App.csproj");
    expect(csproj).toContain("<WindowsAppSDKSelfContained>false</WindowsAppSDKSelfContained>");
    expect(csproj).toMatch(/Microsoft\.WindowsAppSDK\.Runtime"\s+Version="\[1\.8\.\d+\]"/);

    const root = parseXmlStrict(manifestText);
    const depsBlock = root.children.find((c) => c.localName === "Dependencies");
    expect(depsBlock).toBeDefined();
    const runtimeDeps =
      depsBlock?.children.filter(
        (c) =>
          c.localName === "PackageDependency" && c.attrs.Name === "Microsoft.WindowsAppRuntime.1.8",
      ) ?? [];
    expect(runtimeDeps).toHaveLength(1);
    expect(runtimeDeps[0]?.attrs.MinVersion).toMatch(/^8000\.\d+\.\d+\.0$/);
    expect(runtimeDeps[0]?.attrs.Publisher).toBe(
      "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US",
    );
  });

  it("keeps build-msix-unsigned.ps1 free of PATH lookups, requires helper, and aligns helper path", () => {
    const ps1 = read("scripts/windows/build-msix-unsigned.ps1");
    expect(ps1).not.toMatch(/Get-Command\s+MakeAppx/i);
    expect(ps1).not.toMatch(/&\s+node\s+@verifyArgs/i);
    expect(ps1).toContain("& $nodeExeSrc @verifyArgs");
    expect(ps1).toContain("[switch]$ReleaseMode");
    expect(ps1).toContain("[switch]$PackFromStaged");
    expect(ps1).toContain("Resources\\helpers\\browxai-desktop-helper.exe");
    expect(STAGED_DESKTOP_HELPER_REL_PATH).toBe(PACKAGED_WINDOWS_HELPER_REL_PATH);
    expect(read("windows/Browxai.App/Host/HostCoordinator.cs")).toContain(
      'Path.Combine(baseDir, "Resources", "helpers", HelperBinaryVerifier.HelperExecutableFileName)',
    );
    expect(read("helpers/desktop/crates/bin/src/cli_shim.rs")).toContain(
      STAGED_DESKTOP_HELPER_REL_PATH,
    );
  });

  it("keeps StartupTask TaskId in sync with StartupTaskModel.MsixStartupTaskId", () => {
    const model = read("windows/Browxai.Core/StartupTaskModel.cs");
    const match = /MsixStartupTaskId\s*=\s*"([^"]+)"/.exec(model);
    expect(match?.[1]).toBe("BrowxaiStartupTask");
    expect(manifestText).toContain(`TaskId="${match?.[1]}"`);
  });

  it("ships valid PNG visual assets matching the manifest paths and standard MSIX dimensions", () => {
    const expected: Record<string, { width: number; height: number }> = {
      "packaging/windows/Assets/Square44x44Logo.png": { width: 44, height: 44 },
      "packaging/windows/Assets/Square150x150Logo.png": { width: 150, height: 150 },
      "packaging/windows/Assets/StoreLogo.png": { width: 50, height: 50 },
    };
    for (const [relPath, dims] of Object.entries(expected)) {
      const full = join(ROOT, relPath);
      expect(existsSync(full), relPath).toBe(true);
      expect(pngDimensions(full), relPath).toEqual(dims);
    }
  });
});

describe("zero signing secrets, certificates, or Partner Center credentials", () => {
  const FORBIDDEN_FILE_EXT_RE = /\.(pfx|cer|p12|snk|spc|pvk|crt|key|pem)$/i;
  const FORBIDDEN_SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
    ["signtool invocation", /\bsigntool(\.exe)?\b/i],
    [
      "PFX signing secret",
      /\b(PFX_PASSWORD|SIGNING_CERT|CERT_THUMBPRINT|CODESIGN_PFX|AZURE_SIGNING)\b/i,
    ],
    [
      "Partner Center credentials",
      /\b(PARTNER_CENTER_SECRET|PARTNER_CENTER_TOKEN|STORE_CLIENT_SECRET|MS_STORE_TENANT_ID)\b/i,
    ],
    ["synthetic Microsoft PFN suffix", /8wekyb3d8bbwe/i],
  ];

  it("contains zero certificate files or signing secrets across packaging/windows, scripts/windows, and .github/workflows", () => {
    const dirs = [
      join(ROOT, "packaging", "windows"),
      join(ROOT, "scripts", "windows"),
      join(ROOT, ".github", "workflows"),
    ];
    const files = dirs.flatMap((d) => walkFiles(d));
    expect(files.length).toBeGreaterThan(0);

    for (const full of files) {
      const relPath = relative(ROOT, full).split("\\").join("/");
      expect(FORBIDDEN_FILE_EXT_RE.test(relPath), `forbidden cert/key file: ${relPath}`).toBe(
        false,
      );
      if (relPath.endsWith(".png")) continue;
      const text = readFileSync(full, "utf8");
      for (const [label, re] of FORBIDDEN_SECRET_PATTERNS) {
        if (
          relPath === "scripts/windows/verify-msix-manifest.mjs" &&
          label === "synthetic Microsoft PFN suffix"
        ) {
          continue;
        }
        // Off-CI operator-workstation Authenticode signing script (RFC 0027 Slice HS1);
        // never invoked in CI, still scanned for all secret/PFX/Partner Center patterns.
        if (relPath === "scripts/windows/release-helper.ps1" && label === "signtool invocation") {
          continue;
        }
        expect(text, `${label} found in ${relPath}`).not.toMatch(re);
      }
    }
  });

  it("keeps winget templates strictly placeholder-only", () => {
    const installer = read("packaging/windows/winget/Kalebtec.Browxai.installer.yaml");
    const version = read("packaging/windows/winget/Kalebtec.Browxai.yaml");
    const localeEn = read("packaging/windows/winget/Kalebtec.Browxai.locale.en-US.yaml");
    const localeEs = read("packaging/windows/winget/Kalebtec.Browxai.locale.es-ES.yaml");
    expect(version).toContain("PackageIdentifier: Kalebtec.Browxai.Placeholder");
    expect(version).toContain("PackageVersion: 0.0.0-placeholder");
    expect(version).toContain("DefaultLocale: en-US");
    expect(version).toContain("ManifestVersion: 1.6.0");
    expect(installer).toContain("InstallerType: msstore");
    expect(installer).toContain('MSStoreProductIdentifier: "000000000000"');
    expect(installer).toContain("PackageFamilyName: Kalebtec.Browxai.Placeholder_0000000000000");
    expect(installer).not.toContain("InstallerSha256");
    expect(installer).toContain("ManifestVersion: 1.6.0");
    expect(localeEn).toContain("PackageIdentifier: Kalebtec.Browxai.Placeholder");
    expect(localeEn).toContain("PackageVersion: 0.0.0-placeholder");
    expect(localeEn).toContain("PackageLocale: en-US");
    expect(localeEn).toContain("ManifestType: defaultLocale");
    expect(localeEn).toContain("ManifestVersion: 1.6.0");
    expect(localeEs).toContain("PackageIdentifier: Kalebtec.Browxai.Placeholder");
    expect(localeEs).toContain("PackageVersion: 0.0.0-placeholder");
    expect(localeEs).toContain("PackageLocale: es-ES");
    expect(localeEs).toContain("ManifestType: locale");
    expect(localeEs).toContain("ManifestVersion: 1.6.0");
    expect(localeEs).toContain("PackageName: Browxai");
    expect(localeEs).toContain("PrivacyUrl: https://browxai.com/privacy");
    expect(localeEs).toContain("License: MIT");
  });
});

describe("packaging/node-pins.json win-x64 pin and W5 documentation", () => {
  it("pins a valid lowercase 64-hex win-x64 Node zip matching the pinned version", () => {
    const pins = JSON.parse(read("packaging/node-pins.json")) as {
      version: string;
      tarballs: Record<string, { filename: string; sha256: string }>;
    };
    const macVersion = read("macos/node-version.txt").trim();
    expect(pins.version).toBe(macVersion);
    const win = pins.tarballs["win-x64"];
    expect(win).toBeDefined();
    expect(win?.filename).toBe(`node-v${pins.version}-win-x64.zip`);
    expect(win?.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("documents W-T1 through W-T9 in docs/threat-model.md and includes W5 runbooks", () => {
    const threatModel = read("docs/threat-model.md");
    for (let i = 1; i <= 9; i += 1) {
      expect(threatModel).toContain(`| W-T${i} |`);
    }
    expect(existsSync(join(ROOT, "docs", "windows-store-submission.md"))).toBe(true);
    expect(
      existsSync(join(ROOT, "docs", "ai-context", "testing", "windows-manual-checks.md")),
    ).toBe(true);
  });
});
