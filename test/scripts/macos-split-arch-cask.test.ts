// Guards split-arch macOS Homebrew cask generation in scripts/macos/make-cask.sh
// and packaging/homebrew/browxai.rb: dual-arch (arm64 + x64), single-zip dev/legacy
// modes (arm64, x64, universal), --with-helper, Ruby syntax, and failure cases.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MAKE_CASK = join(ROOT, "scripts/macos/make-cask.sh");

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeZipFixture(
  dir: string,
  version: string,
  arch: "arm64" | "x64" | "universal",
  payload: string,
  opts?: { sidecarDigest?: string; omitSidecar?: boolean },
): { path: string; sha256: string } {
  const name = `browxai-${version}-macos-${arch}.zip`;
  const path = join(dir, name);
  const body = Buffer.from(payload);
  const sha256 = sha256Hex(body);
  writeFileSync(path, body);
  if (!opts?.omitSidecar) {
    writeFileSync(`${path}.sha256`, `${opts?.sidecarDigest ?? sha256}  ${name}\n`);
  }
  return { path, sha256 };
}

function runMakeCask(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync("bash", [MAKE_CASK, ...args], { encoding: "utf8" });
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function checkRubySyntax(source: string): void {
  const probe = spawnSync("ruby", ["-v"], { encoding: "utf8" });
  if (probe.status !== 0) return;
  const res = spawnSync("ruby", ["-c", "-"], { input: source, encoding: "utf8" });
  expect(res.status, `ruby -c failed: ${res.stderr}`).toBe(0);
  expect(res.stdout).toContain("Syntax OK");
}

describe.skipIf(process.platform === "win32")(
  "macOS split-arch Homebrew cask (make-cask.sh)",
  () => {
    it("generates a deterministic dual-arch cask from arm64 + x64 zips in either order", () => {
      const dir = mkdtempSync(join(tmpdir(), "browxai-cask-dual-"));
      try {
        const version = "0.29.0";
        const arm = makeZipFixture(dir, version, "arm64", "arm64 zip fixture payload");
        const x64 = makeZipFixture(dir, version, "x64", "x64 zip fixture payload");

        const out1 = execFileSync("bash", [MAKE_CASK, arm.path, x64.path, version], {
          encoding: "utf8",
        });
        const out2 = execFileSync("bash", [MAKE_CASK, x64.path, arm.path, version], {
          encoding: "utf8",
        });

        expect(out1).toBe(out2);
        expect(out1).toContain('  arch arm: "arm64", intel: "x64"\n\n  version "0.29.0"');
        expect(out1).toContain(`  sha256 arm:   "${arm.sha256}",\n         intel: "${x64.sha256}"`);
        expect(out1).toContain(
          '  url "https://github.com/kalebteccom/browxai/releases/download/v#{version}/browxai-#{version}-macos-#{arch}.zip",',
        );
        expect(out1).toContain('      verified: "github.com/kalebteccom/browxai/"');
        expect(out1).toContain("  livecheck do\n    url :url\n    strategy :github_latest\n  end");
        expect(out1).not.toContain("depends_on arch:");
        expect(out1).toContain("  depends_on macos: :ventura");
        expect(out1).toContain('  app "Browxai.app"');
        expect(out1).toContain('  binary "#{appdir}/Browxai.app/Contents/Resources/bin/browxai"');
        expect(out1).not.toContain("browxai-cloud");
        expect(out1).toContain('  uninstall launchctl: "com.kalebtec.browxai.agent",');
        expect(out1).toContain("  zap trash: [");
        checkRubySyntax(out1);

        const withHelper = execFileSync(
          "bash",
          [MAKE_CASK, "--with-helper", arm.path, x64.path, version],
          { encoding: "utf8" },
        );
        expect(withHelper).toContain(
          '  binary "#{appdir}/Browxai.app/Contents/Resources/bin/browxai-cloud"',
        );
        expect(withHelper).not.toContain("# helper-only");
        checkRubySyntax(withHelper);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("computes SHA-256 directly from zip files even when .sha256 sidecars are absent", () => {
      const dir = mkdtempSync(join(tmpdir(), "browxai-cask-nosidecar-"));
      try {
        const version = "0.29.0";
        const arm = makeZipFixture(dir, version, "arm64", "raw arm64 bytes", { omitSidecar: true });
        const x64 = makeZipFixture(dir, version, "x64", "raw x64 bytes", { omitSidecar: true });

        const out = execFileSync("bash", [MAKE_CASK, arm.path, x64.path, version], {
          encoding: "utf8",
        });
        expect(out).toContain(`sha256 arm:   "${arm.sha256}",`);
        expect(out).toContain(`       intel: "${x64.sha256}"`);
        checkRubySyntax(out);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("preserves single-zip dev/legacy modes for arm64, x64, and universal", () => {
      const dir = mkdtempSync(join(tmpdir(), "browxai-cask-single-"));
      try {
        const version = "0.29.0";
        const arm = makeZipFixture(dir, version, "arm64", "single arm64");
        const x64 = makeZipFixture(dir, version, "x64", "single x64");
        const uni = makeZipFixture(dir, version, "universal", "single universal");

        const armOut = execFileSync("bash", [MAKE_CASK, arm.path, version], { encoding: "utf8" });
        expect(armOut).not.toContain("arch arm:");
        expect(armOut).toContain(`  sha256 "${arm.sha256}"`);
        expect(armOut).toContain("browxai-#{version}-macos-arm64.zip");
        expect(armOut).toContain("  depends_on arch: :arm64");
        checkRubySyntax(armOut);

        const x64Out = execFileSync("bash", [MAKE_CASK, x64.path, version], { encoding: "utf8" });
        expect(x64Out).not.toContain("arch arm:");
        expect(x64Out).toContain(`  sha256 "${x64.sha256}"`);
        expect(x64Out).toContain("browxai-#{version}-macos-x64.zip");
        expect(x64Out).toContain("  depends_on arch: :x86_64");
        checkRubySyntax(x64Out);

        const uniOut = execFileSync("bash", [MAKE_CASK, uni.path, version], { encoding: "utf8" });
        expect(uniOut).not.toContain("arch arm:");
        expect(uniOut).toContain(`  sha256 "${uni.sha256}"`);
        expect(uniOut).toContain("browxai-#{version}-macos-universal.zip");
        expect(uniOut).not.toContain("depends_on arch:");
        checkRubySyntax(uniOut);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("refuses mismatched versions, wrong names, duplicate archs, universal in 2-zip mode, and tampered sidecars", () => {
      const dir = mkdtempSync(join(tmpdir(), "browxai-cask-fail-"));
      try {
        const arm = makeZipFixture(dir, "0.29.0", "arm64", "arm64");
        const x64 = makeZipFixture(dir, "0.29.0", "x64", "x64");
        const x64Old = makeZipFixture(dir, "0.28.1", "x64", "x64 old");
        const uni = makeZipFixture(dir, "0.29.0", "universal", "uni");

        const wrongName = join(dir, "browxai-0.29.0-darwin-arm64.zip");
        writeFileSync(wrongName, Buffer.from("bad name"));

        // Mismatched version on second zip
        const mismatch = runMakeCask([arm.path, x64Old.path, "0.29.0"]);
        expect(mismatch.status).toBe(1);
        expect(mismatch.stderr).toContain("zip name must be browxai-0.29.0-macos-");

        // Wrong zip name
        const badName = runMakeCask([wrongName, x64.path, "0.29.0"]);
        expect(badName.status).toBe(1);
        expect(badName.stderr).toContain("zip name must be browxai-0.29.0-macos-");

        // Duplicate architecture
        const dupArm = runMakeCask([arm.path, arm.path, "0.29.0"]);
        expect(dupArm.status).toBe(1);
        expect(dupArm.stderr).toContain("duplicate architecture 'arm64'");

        const dupX64 = runMakeCask([x64.path, x64.path, "0.29.0"]);
        expect(dupX64.status).toBe(1);
        expect(dupX64.stderr).toContain("duplicate architecture 'x64'");

        // Universal zip passed in dual-arch mode
        const uniDual = runMakeCask([arm.path, uni.path, "0.29.0"]);
        expect(uniDual.status).toBe(1);
        expect(uniDual.stderr).toContain("dual-arch mode requires one arm64 zip and one x64 zip");

        // Tampered arm64 .sha256 sidecar
        const badArmDir = mkdtempSync(join(dir, "bad-arm-"));
        const badArm = makeZipFixture(badArmDir, "0.29.0", "arm64", "real arm64", {
          sidecarDigest: "0".repeat(64),
        });
        const tamperedArm = runMakeCask([badArm.path, x64.path, "0.29.0"]);
        expect(tamperedArm.status).toBe(1);
        expect(tamperedArm.stderr).toContain("but the zip hashes to");

        // Tampered x64 .sha256 sidecar
        const badX64Dir = mkdtempSync(join(dir, "bad-x64-"));
        const badX64 = makeZipFixture(badX64Dir, "0.29.0", "x64", "real x64", {
          sidecarDigest: "f".repeat(64),
        });
        const tamperedX64 = runMakeCask([arm.path, badX64.path, "0.29.0"]);
        expect(tamperedX64.status).toBe(1);
        expect(tamperedX64.stderr).toContain("but the zip hashes to");

        // Bad arg count prints usage (exit 2)
        const badArgs = runMakeCask([arm.path]);
        expect(badArgs.status).toBe(2);
        expect(badArgs.stderr).toContain("single-zip dev/legacy");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
