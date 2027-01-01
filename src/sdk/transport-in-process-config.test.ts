import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBrowxai } from "./index.js";

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browxai-sdk-config-"));
  vi.stubEnv("BROWX_WORKSPACE", root);
  vi.stubEnv("BROWX_CAPABILITIES", "read,human");
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("in-process `config` option", () => {
  it("applies the patch, bounded by the environment's ceiling", async () => {
    const client = await createBrowxai({
      config: { actionTimeoutMs: 1234, capabilities: ["read", "eval"] },
    });
    try {
      const shown = await client.callTool<Record<string, unknown>>("get_config", {
        scope: "session",
      });
      expect(JSON.stringify(shown)).toContain("1234");
      const resolved = JSON.stringify(await client.callTool("get_config", {}));
      expect(resolved).toContain('"actionTimeoutMs":1234');
      expect(resolved).not.toContain('"eval"');
    } finally {
      await client.close();
    }
  });

  it.each([[{ nope: true }], [{ headless: "yes" }], [{ allowedOrigins: ["a,b"] }]])(
    "rejects %j",
    async (config) => {
      await expect(createBrowxai({ config })).rejects.toThrow(/invalid `config` option/);
    },
  );
});
