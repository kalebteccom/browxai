import { BlockList, isIP } from "node:net";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { emitNavigationGuard } from "./compile-mcp-guard.js";
import { compileFlowToMcp } from "./compile-mcp.js";
import { compileFlowToTs } from "./compile-ts.js";
import type { FlowDocument } from "./schema.js";

const FLOW: FlowDocument = {
  name: "open-flow",
  inputs: { url: { type: "string", required: true } },
  steps: [{ id: "open_1", action: "navigate", value: "{{ url }}" }],
};

/** The emitted helpers, run with a stubbed resolver. */
function guard(resolves: Record<string, string>): (url: string) => Promise<void> {
  const js = ts.transpileModule(emitNavigationGuard().join("\n"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const lookup = async (host: string) => [{ address: resolves[host] ?? "93.184.216.34" }];
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function("BlockList", "isIP", "lookup", `${js}; return assertAllowedUrl;`)(
    BlockList,
    isIP,
    lookup,
  ) as (url: string) => Promise<void>;
}

describe("navigation check in generated MCP servers", () => {
  it("guards navigate in the server and leaves the library runner as it is", () => {
    expect(compileFlowToMcp(FLOW).code).toContain(
      "await openAllowedUrl(page, String(resolvedInputs.url));",
    );
    expect(compileFlowToTs(FLOW).code).toContain("await page.goto(String(resolvedInputs.url));");
  });

  it.each([
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,x",
    "http://169.254.169.254/latest/meta-data",
    "http://2852039166/",
    "http://[::ffff:169.254.169.254]/",
    "http://[fe80::1]/",
    "http://metadata.google.internal./",
    "http://rebound.example/",
    "http://siit.example/",
    "http://nat64-v4.example/",
    "http://[::a9fe:a9fe]/",
    "http://[::ffff:0:169.254.169.254]/",
    "http://[64:ff9b::100.100.100.200]/",
    "http://[64:ff9b:1::a9fe:a9fe]/",
    "http://[64:ff9b:1:a9fe:a9:fe00::]/",
    "http://[2002:6464:64c8::]/",
    "http://[2001:0:a9fe:a9fe::]/",
    "http://[2001:0::5601:5601]/",
  ])("refuses %s", async (url) => {
    await expect(
      guard({
        "rebound.example": "169.254.169.254",
        "siit.example": "::ffff:0:169.254.169.254",
        "nat64-v4.example": "64:ff9b::100.100.100.200",
      })(url),
    ).rejects.toThrow("navigation refused");
  });

  it.each([
    "https://example.com/a",
    "http://127.0.0.1:3000/",
    "http://10.0.0.1/",
    "http://[64:ff9b::10.0.0.1]/",
    "http://[64:ff9b:1::1]/",
  ])("opens %s", async (url) => {
    await expect(guard({})(url)).resolves.toBeUndefined();
  });
});
