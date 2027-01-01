// Pins two properties of the macOS release build that no CI lane compiles: the
// bundled Node is checked against the committed digest, and the desktop helper
// that ships has no unsigned-peer override. It reads the sources as text.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

/** The lines of a shell script that aren't comments. */
const shellCode = (text: string): string =>
  text
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");

describe("scripts/macos/build-app.sh", () => {
  const script = shellCode(read("scripts/macos/build-app.sh"));

  it("checks each Node tarball against packaging/node-pins.json before extracting it", () => {
    expect(script).toContain('NODE_PINS="$REPO_ROOT/packaging/node-pins.json"');
    const pin = script.indexOf('want="$(node_pin "tarballs.darwin-$narch.sha256")"');
    const check = script.indexOf('[ "$have" = "$want" ] || die');
    const extract = script.indexOf('tar -xzf "$DL/$tarball"');
    expect(pin).toBeGreaterThan(0);
    expect(check).toBeGreaterThan(pin);
    expect(extract).toBeGreaterThan(check);
  });

  it("never compiles the unsigned-peer override in", () => {
    expect(script).not.toContain("BROWXAI_DEV_UNSIGNED_PEER");
    expect(shellCode(read("scripts/macos/release-app.sh"))).not.toContain(
      "BROWXAI_DEV_UNSIGNED_PEER",
    );
  });
});

describe("scripts/macos/release-app.sh", () => {
  const script = shellCode(read("scripts/macos/release-app.sh"));

  it("hardens umask, input validation, symlink probes, signing verification, notarization, and zip checks", () => {
    expect(script).toMatch(/^umask 022$/m);
    expect(script).toContain("case \"$TEAM_ID\" in\n  *$'\\n'*)");
    expect(script).toContain("case \"$VERSION\" in\n  *$'\\n'*)");
    expect(script).toContain("case \"$HELPER_ID\" in\n  *$'\\n'*)");
    expect(script).toContain("grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'");
    expect(script).toContain(
      '[ -f "$APP_IN/Contents/Resources/bin/browxai-cloud" ] && [ -x "$APP_IN/Contents/Resources/bin/browxai-cloud" ]',
    );
    expect(script).toContain('while [ ! -e "$probe" ] && [ ! -L "$probe" ]; do');
    expect(script).toContain('WANT_ID="$want" awk');
    expect(script).toContain('ENVIRON["WANT_ID"]');
    expect(script).not.toContain('awk -v n="\\"$want\\""');
    expect(script).toContain("--wait --timeout 15m");
    const nestedStart = script.indexOf("Signing nested bundles, deepest first");
    const nestedEnd = script.indexOf("Signing the app");
    expect(nestedStart).toBeGreaterThan(0);
    expect(nestedEnd).toBeGreaterThan(nestedStart);
    expect(script.slice(nestedStart, nestedEnd)).toContain(
      'codesign --verify --strict --verbose=2 "$b"',
    );
    expect(script).toContain('unzip -tq "$OUT_DIR/$ZIP_NAME"');
    expect(script).toContain('shasum -a 256 -c "$ZIP_NAME.sha256"');
  });
});

describe("macos/desktop-helper", () => {
  it("honours the unsigned-peer override only in a dev build with no Team ID", () => {
    const peerAuth = read("macos/desktop-helper/peer-auth.swift");
    expect(peerAuth).toMatch(
      /#if BROWXAI_DEV_UNSIGNED_PEER\n\s+return true\n\s+#else\n[\s\S]*?return false\n\s+#endif/,
    );
    expect(peerAuth).toContain("if allowUnsignedPeer && teamID == nil {");
    expect(read("macos/desktop-helper/main.swift")).toContain(
      "let allowUnsigned = unsignedPeerOverride(env: env)",
    );
  });

  it("captures no other window of the app when a synthetic window id has no match", () => {
    expect(read("macos/desktop-helper/capture.swift")).not.toContain("isOnScreen");
  });
});
