// Guards the universal macOS app default across build-app.sh, verify-app.sh,
// make-cask.sh, and the release docs.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

function readRepo(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

describe("macOS universal app default", () => {
  it("defaults BROWXAI_ARCHS to universal in build-app.sh while keeping arm64 override", () => {
    const script = readRepo("scripts/macos/build-app.sh");
    expect(script).toContain('ARCH_REQ="${BROWXAI_ARCHS:-universal}"');
    expect(script).toContain('[ "$ARCH_REQ" != "universal" ] || ARCH_REQ="arm64 x86_64"');
    expect(script).toContain("BROWXAI_ARCHS=arm64");
  });

  it("checks architecture parity and per-slice signatures and entitlements in verify-app.sh", () => {
    const script = readRepo("scripts/macos/verify-app.sh");
    expect(script).toContain("for tool in codesign spctl plutil file lipo perl; do");
    expect(script).toContain('step "Architectures"');
    expect(script).toContain('codesign -dv --arch="$arch" --verbose=4 "$f"');
    expect(script).toContain('codesign -d --arch="$arch" --entitlements - --xml "$f"');
  });

  it("maps universal zips cleanly in release-app.sh and documents split-arch zips in docs", () => {
    const release = readRepo("scripts/macos/release-app.sh");
    expect(release).toContain('"arm64 x86_64") ARCH="universal" ;;');

    const releasing = readRepo("RELEASING.md");
    expect(releasing).toContain("BROWXAI_ARCHS=arm64 scripts/macos/build-app.sh");
    expect(releasing).toContain("BROWXAI_ARCHS=x86_64 scripts/macos/build-app.sh");
    expect(releasing).toContain("browxai-X.Y.Z-macos-arm64.zip");
    expect(releasing).toContain("browxai-X.Y.Z-macos-x64.zip");

    for (const doc of [
      "README.md",
      "website/src/content/docs/getting-started.md",
      "website/src/content/docs/es/getting-started.md",
    ]) {
      const content = readRepo(doc);
      expect(content).toContain("browxai-<version>-macos-arm64.zip");
      expect(content).toContain("browxai-<version>-macos-x64.zip");
      expect(content).toContain("uname -m");
    }
  });

  it.skipIf(process.platform === "win32")(
    "renders a universal Homebrew cask without depends_on arch via make-cask.sh",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "browxai-cask-universal-"));
      try {
        const version = "0.29.0";
        const body = Buffer.from("dummy universal zip payload");
        const digest = createHash("sha256").update(body).digest("hex");

        const uniZip = join(dir, `browxai-${version}-macos-universal.zip`);
        writeFileSync(uniZip, body);
        writeFileSync(`${uniZip}.sha256`, `${digest}  browxai-${version}-macos-universal.zip\n`);

        const uniCask = execFileSync(
          "bash",
          [join(ROOT, "scripts/macos/make-cask.sh"), uniZip, version],
          { encoding: "utf8" },
        );
        expect(uniCask).toContain(`version "${version}"`);
        expect(uniCask).toContain(`sha256 "${digest}"`);
        expect(uniCask).toContain("browxai-#{version}-macos-universal.zip");
        expect(uniCask).not.toContain("depends_on arch:");
        expect(uniCask).toContain("depends_on macos: :ventura");

        const armZip = join(dir, `browxai-${version}-macos-arm64.zip`);
        writeFileSync(armZip, body);
        writeFileSync(`${armZip}.sha256`, `${digest}  browxai-${version}-macos-arm64.zip\n`);

        const armCask = execFileSync(
          "bash",
          [join(ROOT, "scripts/macos/make-cask.sh"), armZip, version],
          { encoding: "utf8" },
        );
        expect(armCask).toContain("browxai-#{version}-macos-arm64.zip");
        expect(armCask).toContain("depends_on arch: :arm64");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
