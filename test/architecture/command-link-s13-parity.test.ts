// Architecture parity guard for RFC 0024 Slice S13 ("Command line tool" in Browxai.app).
// CI builds no Swift, so this test verifies that:
// - test/fixtures/command-link/cases.json holds all 20 S5 goldens (L1..L20);
// - status-command-link-check.swift loads cases.json and is wired into status-model-check.swift;
// - scripts/macos/build-app.sh includes status-command-link-model.swift and
//   status-command-link-io.swift in both its source check and LAUNCHER_SOURCES, and
//   never includes any *-check.swift file;
// - status-command-link-io.swift enforces the descriptor-checked writer, login-shell
//   timeout SIGKILL, and st_nlink > 1 reader guard.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function readRepoFile(relPath: string): string {
  return readFileSync(join(ROOT, relPath), "utf8");
}

function extractLauncherSources(buildScript: string): string[] {
  const match = buildScript.match(/LAUNCHER_SOURCES=\(([\s\S]*?)\n\)/);
  if (!match) return [];
  return [...match[1].matchAll(/"\$MACOS_DIR\/([^"]+)"/g)].map((m) => m[1]);
}

describe("RFC 0024 S13 command-link Swift parity and wiring", () => {
  it("loads all 20 S5 goldens from test/fixtures/command-link/cases.json in the Swift check", () => {
    const casesDoc = JSON.parse(readRepoFile("test/fixtures/command-link/cases.json")) as {
      cases: Array<{ id: string }>;
    };
    expect(casesDoc.cases.map((c) => c.id)).toEqual(
      Array.from({ length: 20 }, (_, i) => `L${i + 1}`),
    );

    const checkSwift = readRepoFile("macos/launcher/status-command-link-check.swift");
    expect(checkSwift).toContain("test/fixtures/command-link/cases.json");
    expect(checkSwift).toContain("decideCommandLink");

    const modelCheckSwift = readRepoFile("macos/launcher/status-model-check.swift");
    expect(modelCheckSwift).toContain("checkCommandLink()");
    expect(modelCheckSwift).toContain("macos/launcher/status-command-link-model.swift");
    expect(modelCheckSwift).toContain("macos/launcher/status-command-link-io.swift");
    expect(modelCheckSwift).toContain("macos/launcher/status-command-link-check.swift");
  });

  it("wires status-command-link model and io into build-app.sh with zero check files", () => {
    const buildScript = readRepoFile("scripts/macos/build-app.sh");
    const sources = extractLauncherSources(buildScript);
    expect(sources.length).toBeGreaterThan(20);
    expect(sources).toContain("launcher/status-command-link-model.swift");
    expect(sources).toContain("launcher/status-command-link-io.swift");
    expect(sources.filter((s) => s.endsWith("-check.swift"))).toEqual([]);

    // Also verify the precondition file-existence loop lists both files.
    expect(buildScript).toMatch(/for f in [^\n]*launcher\/status-command-link-model\.swift/);
    expect(buildScript).toMatch(/for f in [^\n]*launcher\/status-command-link-io\.swift/);
  });

  it("keeps the critical security primitives in status-command-link-io.swift", () => {
    const ioSwift = readRepoFile("macos/launcher/status-command-link-io.swift");
    expect(ioSwift).toContain("O_DIRECTORY");
    expect(ioSwift).toContain("O_NOFOLLOW");
    expect(ioSwift).toContain("O_CLOEXEC");
    expect(ioSwift).toContain("fstat(");
    expect(ioSwift).toContain("fstatat(");
    expect(ioSwift).toContain("symlinkat(");
    expect(ioSwift).toContain("renameat(");
    expect(ioSwift).toContain("faccessat(");
    expect(ioSwift).toContain("POSIX_SPAWN_SETPGROUP");
    expect(ioSwift).toContain("killpg(");
    expect(ioSwift).toContain("NSLock");
    expect(ioSwift).toContain("SIGKILL");
    expect(ioSwift).toContain("st_nlink > 1");
    expect(ioSwift).toContain("/etc/shells");
    expect(ioSwift).toContain("resolveInstalledAppCommandTarget");
  });
});
