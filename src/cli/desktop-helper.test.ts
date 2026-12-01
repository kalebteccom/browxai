// CLI tests for `browxai desktop helper install|status`.

import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDesktopHelper } from "./desktop-helper.js";
import type { HelperLayoutContext } from "../engine/adapters/desktop/helper-layout.js";

const temps: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-cli-helper-"));
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  temps.push(dir);
  return dir;
}

function testUid(): number | undefined {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return uid === 0 ? undefined : uid;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("browxai desktop helper", () => {
  it("reports desktop-helper-not-published on install when pin table is empty", async () => {
    const home = makeTempDir();
    const ctx: HelperLayoutContext = {
      env: {},
      home,
      platform: "linux",
      uid: testUid(),
    };
    let out = "";
    const code = await runDesktopHelper(["install", "--json"], {
      ctx,
      arch: "x64",
      stdout: (s) => {
        out += s;
      },
    });
    expect(code).toBe(1);
    const parsed = JSON.parse(out) as { ok: boolean; error: string };
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/^desktop-helper-not-published: /);
  });

  it("prints status JSON and returns 0 when helper is absent", async () => {
    const home = makeTempDir();
    const ctx: HelperLayoutContext = {
      env: {},
      home,
      platform: "linux",
      uid: testUid(),
    };
    let out = "";
    const code = await runDesktopHelper(["status", "--json"], {
      ctx,
      arch: "x64",
      stdout: (s) => {
        out += s;
      },
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { source: string; pinned: boolean; digestState: string };
    expect(parsed.source).toBe("missing");
    expect(parsed.pinned).toBe(false);
    expect(parsed.digestState).toBe("missing");
  });

  it("exits 2 on unknown verb or unknown flag", async () => {
    let err = "";
    const code = await runDesktopHelper(["bogus"], {
      stderr: (s) => {
        err += s;
      },
    });
    expect(code).toBe(2);
    expect(err).toContain("unknown desktop helper verb");
  });
});
