// Verify custom ESLint path allowlists match Windows backslash filenames as
// well as POSIX forward-slash filenames.

import { beforeAll, describe, expect, it } from "vitest";
import { Linter } from "eslint";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const TEST_CWD = process.platform === "win32" ? "C:\\repo" : "/repo";

let localPlugins: Linter.Config["plugins"];

beforeAll(async () => {
  const mod = (await import(pathToFileURL(join(ROOT, "eslint.config.js")).href)) as {
    default: Linter.Config[];
  };
  const entry = mod.default.find((c) => c.plugins && "browxai-local" in c.plugins);
  if (!entry?.plugins) throw new Error("browxai-local plugin not found in eslint.config.js");
  localPlugins = { "browxai-local": entry.plugins["browxai-local"]! };
}, 20_000);

function verifyRule(rule: string, code: string, filename: string): Array<string | null> {
  const linter = new Linter({ configType: "flat", cwd: TEST_CWD });
  const messages = linter.verify(
    code,
    [
      {
        files: [() => true],
        plugins: localPlugins,
        rules: { [rule]: "error" },
      },
    ],
    { filename },
  );
  return messages.map((m) => m.ruleId);
}

describe("eslint custom rules normalize Windows paths", () => {
  it.each([
    ["C:\\repo\\src\\engine\\registry.ts", 0],
    ["C:\\repo\\src\\engine\\select.ts", 0],
    ["C:\\repo\\src\\engine\\capabilities.ts", 0],
    ["C:\\repo\\src\\engine\\adapters\\chromium.engine.ts", 0],
    ["C:\\repo\\src\\session\\launch-options.ts", 0],
    ["/repo/src/engine/registry.ts", 0],
    ["C:\\repo\\src\\tools\\action-tools.ts", 1],
    ["/repo/src/tools/action-tools.ts", 1],
  ])("no-engine-literal-branches on %s reports %i error(s)", (filename, expected) => {
    const rule = "browxai-local/no-engine-literal-branches";
    const rules = verifyRule(rule, 'const ok = engine === "chromium";', filename);
    expect(rules).toEqual(Array<string>(expected).fill(rule));
  });

  it.each([
    ["C:\\repo\\src\\tools\\host.ts", 0],
    ["C:\\repo\\src\\tools\\host-build.ts", 0],
    ["C:\\repo\\src\\util\\capabilities.ts", 0],
    ["C:\\repo\\src\\engine\\tool-gate.ts", 0],
    ["C:\\repo\\src\\engine\\sub-interface.ts", 0],
    ["/repo/src/tools/host.ts", 0],
    ["C:\\repo\\src\\tools\\action-tools.ts", 2],
    ["/repo/src/tools/action-tools.ts", 2],
  ])("no-inlined-capability-checks on %s reports %i error(s)", (filename, expected) => {
    const rule = "browxai-local/no-inlined-capability-checks";
    const rules = verifyRule(
      rule,
      'const ok = caps.enabled.has("read") && TOOL_CAPABILITY;',
      filename,
    );
    expect(rules).toEqual(Array<string>(expected).fill(rule));
  });
});
