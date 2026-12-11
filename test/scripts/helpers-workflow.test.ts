import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateHelpersWorkflow } from "../../scripts/check-helpers-workflow.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HELPERS_WORKFLOW = join(ROOT, ".github", "workflows", "helpers.yml");
const RELEASE_WORKFLOW = join(ROOT, ".github", "workflows", "release.yml");

describe("check-helpers-workflow", () => {
  const realYaml = readFileSync(HELPERS_WORKFLOW, "utf8");
  const releaseYaml = readFileSync(RELEASE_WORKFLOW, "utf8");

  it("accepts the repository .github/workflows/helpers.yml", () => {
    expect(validateHelpersWorkflow(realYaml)).toEqual([]);
  });

  it("pins every shared action to the exact same 40-char SHA as release.yml", () => {
    const extractPins = (yaml: string): Map<string, Set<string>> => {
      const map = new Map<string, Set<string>>();
      for (const line of yaml.split(/\r?\n/)) {
        const m = /^\s*(?:-\s+)?uses:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([0-9a-f]{40})\b/.exec(
          line,
        );
        if (!m) continue;
        const [, action, sha] = m;
        const set = map.get(action!) ?? new Set<string>();
        set.add(sha!);
        map.set(action!, set);
      }
      return map;
    };

    const helperPins = extractPins(realYaml);
    const releasePins = extractPins(releaseYaml);
    expect(helperPins.size).toBeGreaterThanOrEqual(5);

    for (const [action, shas] of helperPins.entries()) {
      expect(shas.size, `consistent SHA for ${action}`).toBe(1);
      const releaseShas = releasePins.get(action);
      expect(releaseShas, `${action} must also be pinned in release.yml`).toBeDefined();
      expect([...shas]).toEqual([...releaseShas!]);
    }
  });

  it("refuses pull_request triggers", () => {
    const mutated = realYaml.replace(
      '  push:\n    tags:\n      - "helpers-v*"',
      '  pull_request:\n  push:\n    tags:\n      - "helpers-v*"',
    );
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(/ONLY on push/);
  });

  it("refuses workflow_dispatch triggers", () => {
    const mutated = realYaml.replace(
      '  push:\n    tags:\n      - "helpers-v*"',
      '  workflow_dispatch:\n  push:\n    tags:\n      - "helpers-v*"',
    );
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(/ONLY on push/);
  });

  it("refuses non-helpers-v* tag patterns", () => {
    const mutated = realYaml.replace('"helpers-v*"', '"v*.*.*"');
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(/must start with "helpers-v"/);
  });

  it("refuses unpinned action tags", () => {
    const mutated = realYaml.replace(
      "actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0",
      "actions/checkout@v4",
    );
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(/not pinned by 40-hex SHA/);
  });

  it("refuses disallowed third-party actions", () => {
    const mutated = realYaml.replace(
      "actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0",
      "third-party/some-action@11d5960a326750d5838078e36cf38b85af677262 # v1.0.0",
    );
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(/disallowed action/);
  });

  it("refuses id-token: write on a build job", () => {
    const mutated = realYaml.replace(
      "  build-linux-x64:\n    runs-on: ubuntu-24.04\n    permissions:\n      contents: read",
      "  build-linux-x64:\n    runs-on: ubuntu-24.04\n    permissions:\n      contents: read\n      id-token: write",
    );
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(
      /id-token: write is allowed only on job "attest"/,
    );
  });

  it("refuses template expressions inside run blocks", () => {
    const mutated = realYaml.replace('tag="${GITHUB_REF_NAME}"', 'tag="${{ github.ref_name }}"');
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(/expression inside run block/);
  });

  it("refuses npm publish inside the helpers workflow", () => {
    const mutated = realYaml.replace("javac -version", "npm publish --provenance");
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(/must never run npm\/pnpm publish/);
  });

  it("refuses signing secrets, certificates, thumbprints, and signing tools", () => {
    const withSecret = realYaml.replace(
      "GH_TOKEN: ${{ github.token }}",
      "GH_TOKEN: ${{ secrets.SIGNING_KEY }}",
    );
    expect(validateHelpersWorkflow(withSecret).join("\n")).toMatch(/repository secrets/);

    const withPfx = realYaml.replace("cargo --version", "echo cert.pfx");
    expect(validateHelpersWorkflow(withPfx).join("\n")).toMatch(/signing certificate or key files/);

    const withCer = realYaml.replace("cargo --version", "echo cert.cer");
    expect(validateHelpersWorkflow(withCer).join("\n")).toMatch(/signing certificate or key files/);

    const withSigntool = realYaml.replace("cargo --version", "signtool sign /fd SHA256 helper.exe");
    expect(validateHelpersWorkflow(withSigntool).join("\n")).toMatch(/code-signing tools/);

    const withThumbprint = realYaml.replace("cargo --version", "echo $CERT_THUMBPRINT");
    expect(validateHelpersWorkflow(withThumbprint).join("\n")).toMatch(
      /signing credential or thumbprint/,
    );
  });

  it("refuses enabling BROWX_REQUIRE_LIVE_TPM=1 on GitHub-hosted runners", () => {
    const mutated = realYaml.replace(
      "Remove-Item Env:BROWX_REQUIRE_LIVE_TPM -ErrorAction SilentlyContinue",
      '$env:BROWX_REQUIRE_LIVE_TPM = "1"',
    );
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(/BROWX_REQUIRE_LIVE_TPM=1/);
  });

  it("refuses staging a non-unsigned win32-x64 binary from CI", () => {
    const mutated = realYaml.replace(
      "release-assets/browxai-desktop-helper-win32-x64-unsigned.exe",
      "release-assets/browxai-desktop-helper-win32-x64.exe",
    );
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(/only stage unsigned Windows/);
  });

  it("refuses enabling cache on actions/setup-node", () => {
    const mutated = realYaml.replace(
      "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0 # zizmor: ignore[cache-poisoning]\n        with:\n          node-version: 26",
      "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0 # zizmor: ignore[cache-poisoning]\n        with:\n          node-version: 26\n          cache: pnpm",
    );
    expect(validateHelpersWorkflow(mutated).join("\n")).toMatch(/must not enable cache/);
  });

  it("refuses removing the Windows unsigned build or pin-snippet generator step", () => {
    const noWinJob = realYaml.replace("  build-windows-x64:", "  build-windows-other:");
    expect(validateHelpersWorkflow(noWinJob).join("\n")).toMatch(
      /missing required job "build-windows-x64"/,
    );

    const noSnippet = realYaml.replaceAll("scripts/render-helper-pins-snippet.mjs", "echo noop");
    expect(validateHelpersWorkflow(noSnippet).join("\n")).toMatch(
      /scripts\/render-helper-pins-snippet\.mjs/,
    );
  });
});
