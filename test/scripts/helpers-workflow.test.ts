import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateHelpersWorkflow } from "../../scripts/check-helpers-workflow.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const HELPERS_WORKFLOW = join(ROOT, ".github", "workflows", "helpers.yml");

describe("check-helpers-workflow", () => {
  const realYaml = readFileSync(HELPERS_WORKFLOW, "utf8");

  it("accepts the repository .github/workflows/helpers.yml", () => {
    expect(validateHelpersWorkflow(realYaml)).toEqual([]);
  });

  it("refuses pull_request triggers", () => {
    const mutated = realYaml.replace(
      '  push:\n    tags:\n      - "helpers-v*"',
      '  pull_request:\n  push:\n    tags:\n      - "helpers-v*"',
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
});
