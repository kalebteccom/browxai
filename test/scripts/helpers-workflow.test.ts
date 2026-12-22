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

  it("requires check-workflow guard job and every other job to depend on it", () => {
    const missingCheck = realYaml.replace("  check-workflow:", "  lint-other:");
    expect(validateHelpersWorkflow(missingCheck).join("\n")).toMatch(
      /missing required guard job "check-workflow"/,
    );

    const noGuardCmd = realYaml.replace(
      "node scripts/check-helpers-workflow.mjs",
      "echo skipped-guard",
    );
    expect(validateHelpersWorkflow(noGuardCmd).join("\n")).toMatch(
      /must run `node scripts\/check-helpers-workflow\.mjs`/,
    );

    const detachedJob = realYaml.replace(
      "  build-linux-x64:\n    needs: [check-workflow]",
      "  build-linux-x64:",
    );
    expect(validateHelpersWorkflow(detachedJob).join("\n")).toMatch(
      /job "build-linux-x64" must depend on "check-workflow"/,
    );
  });

  it("requires the release environment on the job that signs provenance", () => {
    const attestJob = realYaml.indexOf("\n  attest:\n");
    expect(attestJob).toBeGreaterThan(0);
    const noEnvironment =
      realYaml.slice(0, attestJob) +
      realYaml.slice(attestJob).replace("    environment: release\n", "");
    expect(validateHelpersWorkflow(noEnvironment).join("\n")).toMatch(
      /job "attest" must target `environment: release`/,
    );
  });

  it("prints a verify command bound to this workflow and the tag", () => {
    expect(realYaml).toContain(
      "--signer-workflow ${GITHUB_REPOSITORY}/.github/workflows/helpers.yml --source-ref refs/tags/${tag}",
    );
  });

  it("refuses pull_request, workflow_dispatch, and non-helpers-v* triggers", () => {
    const withPr = realYaml.replace(
      '  push:\n    tags:\n      - "helpers-v*"',
      '  pull_request:\n  push:\n    tags:\n      - "helpers-v*"',
    );
    expect(validateHelpersWorkflow(withPr).join("\n")).toMatch(/ONLY on push/);

    const withDispatch = realYaml.replace(
      '  push:\n    tags:\n      - "helpers-v*"',
      '  workflow_dispatch:\n  push:\n    tags:\n      - "helpers-v*"',
    );
    expect(validateHelpersWorkflow(withDispatch).join("\n")).toMatch(/ONLY on push/);

    const badTag = realYaml.replace('"helpers-v*"', '"v*.*.*"');
    expect(validateHelpersWorkflow(badTag).join("\n")).toMatch(/must start with "helpers-v"/);
  });

  it("refuses unpinned actions, disallowed actions, and setup-node cache (including flow/anchored)", () => {
    const unpinned = realYaml.replace(
      "actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0",
      "actions/checkout@v4",
    );
    expect(validateHelpersWorkflow(unpinned).join("\n")).toMatch(/not pinned by 40-hex SHA/);

    const thirdParty = realYaml.replace(
      "actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4.4.0",
      "third-party/some-action@11d5960a326750d5838078e36cf38b85af677262 # v1.0.0",
    );
    expect(validateHelpersWorkflow(thirdParty).join("\n")).toMatch(/disallowed action/);

    const withCache = realYaml.replace(
      "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0 # zizmor: ignore[cache-poisoning]\n        with:\n          node-version: 26",
      "      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0 # zizmor: ignore[cache-poisoning]\n        with: { node-version: 26, cache: pnpm }",
    );
    expect(validateHelpersWorkflow(withCache).join("\n")).toMatch(/must not enable cache/);

    const badCheckout = realYaml.replace("persist-credentials: false", "persist-credentials: true");
    expect(validateHelpersWorkflow(badCheckout).join("\n")).toMatch(/persist-credentials: false/);
  });

  it("refuses permissions escalation via block, flow-mapping, YAML anchors/aliases, and merge keys", () => {
    const blockIdToken = realYaml.replace(
      "  build-linux-x64:\n    needs: [check-workflow]\n    runs-on: ubuntu-24.04\n    permissions:\n      contents: read",
      "  build-linux-x64:\n    needs: [check-workflow]\n    runs-on: ubuntu-24.04\n    permissions:\n      contents: read\n      id-token: write",
    );
    expect(validateHelpersWorkflow(blockIdToken).join("\n")).toMatch(
      /id-token: write is allowed only on job "attest"/,
    );

    const flowWrite = realYaml.replace(
      "  build-linux-x64:\n    needs: [check-workflow]\n    runs-on: ubuntu-24.04\n    permissions:\n      contents: read",
      "  build-linux-x64:\n    needs: [check-workflow]\n    runs-on: ubuntu-24.04\n    permissions: { contents: write }",
    );
    expect(validateHelpersWorkflow(flowWrite).join("\n")).toMatch(
      /contents: write is allowed only on job "publish-release"/,
    );

    const anchorAlias = realYaml
      .replace(
        "\npermissions: {}\n",
        "\npermissions: {}\n\nx-perms: &bad_perms\n  contents: write\n",
      )
      .replace(
        "  build-linux-x64:\n    needs: [check-workflow]\n    runs-on: ubuntu-24.04\n    permissions:\n      contents: read",
        "  build-linux-x64:\n    needs: [check-workflow]\n    runs-on: ubuntu-24.04\n    permissions: *bad_perms",
      );
    expect(validateHelpersWorkflow(anchorAlias).join("\n")).toMatch(
      /contents: write is allowed only on job "publish-release"/,
    );

    const mergeKey = realYaml
      .replace(
        "\npermissions: {}\n",
        "\npermissions: {}\n\nx-perms: &bad_perms\n  contents: write\n",
      )
      .replace(
        "  build-linux-x64:\n    needs: [check-workflow]\n    runs-on: ubuntu-24.04\n    permissions:\n      contents: read",
        "  build-linux-x64:\n    needs: [check-workflow]\n    runs-on: ubuntu-24.04\n    permissions:\n      <<: *bad_perms",
      );
    expect(validateHelpersWorkflow(mergeKey).join("\n")).toMatch(
      /contents: write is allowed only on job "publish-release"/,
    );

    const topLevelPerm = realYaml.replace(
      "\npermissions: {}\n",
      "\npermissions: { contents: read }\n",
    );
    expect(validateHelpersWorkflow(topLevelPerm).join("\n")).toMatch(
      /top-level `permissions: \{\}`/,
    );

    const duplicatePermKey = realYaml.replace(
      "\npermissions: {}\n",
      "\npermissions: {}\npermissions: { contents: write }\n",
    );
    expect(validateHelpersWorkflow(duplicatePermKey).join("\n")).toMatch(/YAML parse error/);
  });

  it("refuses template expressions inside run blocks and npm/pnpm publish", () => {
    const withExpr = realYaml.replace('tag="${GITHUB_REF_NAME}"', 'tag="${{ github.ref_name }}"');
    expect(validateHelpersWorkflow(withExpr).join("\n")).toMatch(/expression inside run block/);

    const withPublish = realYaml.replace("javac -version", "npm publish --provenance");
    expect(validateHelpersWorkflow(withPublish).join("\n")).toMatch(
      /must never run npm\/pnpm publish/,
    );
  });

  it("refuses all secrets and vars bypass forms plus signing certificates, tools, and thumbprints", () => {
    const secretDot = realYaml.replace(
      "GH_TOKEN: ${{ github.token }}",
      "GH_TOKEN: ${{ secrets.SIGNING_KEY }}",
    );
    expect(validateHelpersWorkflow(secretDot).join("\n")).toMatch(/repository secrets/);

    const secretBracket = realYaml.replace(
      "GH_TOKEN: ${{ github.token }}",
      "GH_TOKEN: ${{ secrets['SIGNING_KEY'] }}",
    );
    expect(validateHelpersWorkflow(secretBracket).join("\n")).toMatch(/repository secrets/);

    const secretToJson = realYaml.replace(
      "GH_TOKEN: ${{ github.token }}",
      "GH_TOKEN: ${{ toJSON(secrets) }}",
    );
    expect(validateHelpersWorkflow(secretToJson).join("\n")).toMatch(/repository secrets/);

    const secretInherit = realYaml.replace(
      "  build-linux-x64:",
      "  build-linux-x64:\n    secrets: inherit",
    );
    expect(validateHelpersWorkflow(secretInherit).join("\n")).toMatch(/secrets/);

    const varsDot = realYaml.replace(
      "GH_TOKEN: ${{ github.token }}",
      "GH_TOKEN: ${{ vars.SIGNING_ENDPOINT }}",
    );
    expect(validateHelpersWorkflow(varsDot).join("\n")).toMatch(/vars/);

    const varsBracket = realYaml.replace(
      "GH_TOKEN: ${{ github.token }}",
      "GH_TOKEN: ${{ vars['SIGNING_ENDPOINT'] }}",
    );
    expect(validateHelpersWorkflow(varsBracket).join("\n")).toMatch(/vars/);

    const varsToJson = realYaml.replace(
      "GH_TOKEN: ${{ github.token }}",
      "GH_TOKEN: ${{ toJSON(vars) }}",
    );
    expect(validateHelpersWorkflow(varsToJson).join("\n")).toMatch(/vars/);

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

  it("refuses enabling BROWX_REQUIRE_LIVE_TPM in any script or YAML env form", () => {
    const pwshOne = realYaml.replace(
      "Remove-Item Env:BROWX_REQUIRE_LIVE_TPM -ErrorAction SilentlyContinue",
      '$env:BROWX_REQUIRE_LIVE_TPM = "1"',
    );
    expect(validateHelpersWorkflow(pwshOne).join("\n")).toMatch(/BROWX_REQUIRE_LIVE_TPM/);

    const pwshTrue = realYaml.replace(
      "Remove-Item Env:BROWX_REQUIRE_LIVE_TPM -ErrorAction SilentlyContinue",
      "$env:BROWX_REQUIRE_LIVE_TPM = $true",
    );
    expect(validateHelpersWorkflow(pwshTrue).join("\n")).toMatch(/BROWX_REQUIRE_LIVE_TPM/);

    const dotnetSetEnv = realYaml.replace(
      "Remove-Item Env:BROWX_REQUIRE_LIVE_TPM -ErrorAction SilentlyContinue",
      "[Environment]::SetEnvironmentVariable('BROWX_REQUIRE_LIVE_TPM','1')",
    );
    expect(validateHelpersWorkflow(dotnetSetEnv).join("\n")).toMatch(/BROWX_REQUIRE_LIVE_TPM/);

    const shellExport = realYaml.replace(
      "javac -version",
      "export BROWX_REQUIRE_LIVE_TPM=true\n          javac -version",
    );
    expect(validateHelpersWorkflow(shellExport).join("\n")).toMatch(/BROWX_REQUIRE_LIVE_TPM/);

    const workflowEnv = realYaml.replace(
      "\npermissions: {}\n",
      '\npermissions: {}\n\nenv:\n  BROWX_REQUIRE_LIVE_TPM: "1"\n',
    );
    expect(validateHelpersWorkflow(workflowEnv).join("\n")).toMatch(/env\.BROWX_REQUIRE_LIVE_TPM/);

    const jobEnvBool = realYaml.replace(
      "  build-windows-x64:",
      "  build-windows-x64:\n    env:\n      BROWX_REQUIRE_LIVE_TPM: true",
    );
    expect(validateHelpersWorkflow(jobEnvBool).join("\n")).toMatch(/env\.BROWX_REQUIRE_LIVE_TPM/);

    const stepEnvAnchor = realYaml
      .replace(
        "\npermissions: {}\n",
        "\npermissions: {}\n\nx-tpm: &tpm_env\n  BROWX_REQUIRE_LIVE_TPM: 1\n",
      )
      .replace(
        "      - name: Verify pinned Rust toolchain, clippy, and Windows tests",
        "      - name: Verify pinned Rust toolchain, clippy, and Windows tests\n        env: *tpm_env",
      );
    expect(validateHelpersWorkflow(stepEnvAnchor).join("\n")).toMatch(
      /env\.BROWX_REQUIRE_LIVE_TPM/,
    );
  });

  it("refuses any *.exe glob, non-unsigned .exe staging, or unsigned Windows files in public releases", () => {
    const releaseAssetsSignedExe = realYaml.replace(
      "release-assets/browxai-desktop-helper-linux-x64",
      "release-assets/browxai-desktop-helper-win32-x64.exe",
    );
    expect(validateHelpersWorkflow(releaseAssetsSignedExe).join("\n")).toMatch(
      /non-unsigned browxai-desktop-helper-win32-x64\.exe|never stage any \.exe under release-assets/,
    );

    const releaseAssetsUnsignedExe = realYaml.replace(
      "release-assets/browxai-pinch.dex",
      "release-assets/browxai-desktop-helper-win32-x64-unsigned.exe",
    );
    expect(validateHelpersWorkflow(releaseAssetsUnsignedExe).join("\n")).toMatch(
      /never stage any \.exe under release-assets/,
    );

    const releaseAssetsGlob = realYaml.replace(
      "release-assets/browxai-pinch.dex",
      "release-assets/*.exe",
    );
    expect(validateHelpersWorkflow(releaseAssetsGlob).join("\n")).toMatch(/wildcard \*\.exe globs/);

    const distHelpersGlob = realYaml.replace(
      "dist-helpers/browxai-desktop-helper-win32-x64-unsigned.exe",
      "dist-helpers/*.exe",
    );
    expect(validateHelpersWorkflow(distHelpersGlob).join("\n")).toMatch(/wildcard \*\.exe globs/);

    const distHelpersWin32Glob = realYaml.replace(
      "dist-helpers/browxai-desktop-helper-win32-x64-unsigned.exe",
      "dist-helpers/*win32*.exe",
    );
    expect(validateHelpersWorkflow(distHelpersWin32Glob).join("\n")).toMatch(
      /wildcard \*\.exe globs/,
    );

    const bareGlob = realYaml.replace("javac -version", "cp *.exe dist-helpers/");
    expect(validateHelpersWorkflow(bareGlob).join("\n")).toMatch(/wildcard \*\.exe globs/);

    const distNonUnsigned = realYaml.replace(
      "dist-helpers/browxai-desktop-helper-win32-x64-unsigned.exe",
      "dist-helpers/browxai-desktop-helper-win32-x64.exe",
    );
    expect(validateHelpersWorkflow(distNonUnsigned).join("\n")).toMatch(
      /non-unsigned browxai-desktop-helper-win32-x64\.exe|dist-helpers may only stage/,
    );

    const pubMarker = "      - name: Compute digests, release notes, and pin-table snippet";
    const publishDownloadsUnsigned = realYaml.replace(
      `      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0\n        with:\n          name: helper-android-pinch\n          path: release-assets\n${pubMarker}`,
      `      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0\n        with:\n          name: helper-win32-x64-unsigned\n          path: unsigned-stage\n${pubMarker}`,
    );
    expect(validateHelpersWorkflow(publishDownloadsUnsigned).join("\n")).toMatch(
      /publish-release.*may download only Linux\/Android artifacts/,
    );

    const publishMergeAll = realYaml.replace(
      `      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0\n        with:\n          name: helper-android-pinch\n          path: release-assets\n${pubMarker}`,
      `      - uses: actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093 # v4.3.0\n        with:\n          merge-multiple: true\n          path: release-assets\n${pubMarker}`,
    );
    expect(validateHelpersWorkflow(publishMergeAll).join("\n")).toMatch(
      /publish-release.*may download only Linux\/Android artifacts/,
    );

    const attestIntoReleaseAssets = realYaml.replace(
      "          name: helper-win32-x64-unsigned\n          path: unsigned-win32",
      "          name: helper-win32-x64-unsigned\n          path: release-assets",
    );
    expect(validateHelpersWorkflow(attestIntoReleaseAssets).join("\n")).toMatch(
      /download `helper-win32-x64-unsigned` outside `release-assets`/,
    );

    const publishNotDraft = realYaml.replace("draft: true", "draft: false");
    expect(validateHelpersWorkflow(publishNotDraft).join("\n")).toMatch(/draft: true/);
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
