// Pins two properties of the macOS release build that no CI lane compiles: the
// bundled Node is checked against the committed digest, and the desktop helper
// that ships has no unsigned-peer override. It reads the sources as text. The entitlement
// reader of verify-app.sh runs against a stub `codesign`.

import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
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
    expect(script).toContain(
      "single_line_matches \"$HELPER_ID\" '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'",
    );
    expect(script).toContain(
      '[ -f "$APP_IN/Contents/Resources/bin/browxai-cloud" ] && [ -x "$APP_IN/Contents/Resources/bin/browxai-cloud" ]',
    );
    expect(script).toContain('case "$WORK" in\n  "$TMP_BASE"/browxai-macos-work.*) ;;');
    expect(script).toContain('while [ ! -e "$probe" ] && [ ! -L "$probe" ]; do');
    expect(script).toContain('WANT_NAME="\\"$want\\"" TEAM_PAR="($TEAM_ID)" awk');
    expect(script).toContain('ENVIRON["WANT_NAME"]');
    expect(script).not.toContain('awk -v n="\\"$want\\""');
    expect(script).toContain('xattr -cr "$APP"');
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

describe("scripts/macos release hardening guards", () => {
  it("guards helper id, cert type, desktop helper bundle id, and notary SUB_ID in release-app.sh", () => {
    const release = shellCode(read("scripts/macos/release-app.sh"));
    const dieDef = release.indexOf("die() {");
    const firstDieCall = release.search(/\bdie "/);
    expect(dieDef).toBeGreaterThanOrEqual(0);
    expect(firstDieCall).toBeGreaterThan(dieDef);
    expect(release).toContain('HELPER_ID="${BROWXAI_CLOUD_HELPER_IDENTIFIER:-');
    expect(release).toContain("BROWXAI_CLOUD_HELPER_IDENTIFIER contains invalid characters");
    expect(release).toContain("single_line_matches()");
    expect(release).toContain('single_line_matches "$SUB_ID"');
    expect(release).toContain('single_line_matches "$TEAM_ID"');
    expect(release).toContain('single_line_matches "$VERSION"');
    expect(release).toContain('single_line_matches "$HELPER_SHA"');
    expect(release).toContain(
      '/"Developer ID Application:/ && index($0, ENVIRON["WANT_NAME"]) && index($0, ENVIRON["TEAM_PAR"])',
    );
    expect(release).toContain('[ "$dh_plist_id" = "$DESKTOP_HELPER_ID" ] || die');
  });

  it("enforces spctl exit status, DR stability, and entitlement parsing in verify-app.sh", () => {
    const verify = shellCode(read("scripts/macos/verify-app.sh"));
    expect(verify).toContain('[ "$spctl_rc" -eq 0 ]');
    expect(verify).toContain('check_dr_stability "app" "$dr" "$BUNDLE_ID" "$team"');
    expect(verify).toContain(
      'check_dr_stability "desktop helper" "$dh_dr" "$DESKTOP_HELPER_ID" "$team"',
    );
    expect(verify).toContain('grep -Fq -- "identifier \\"$expected_id\\""');
    expect(verify).toContain('JIT_KEY_ESC="${JIT_KEY//./\\\\.}"');
    expect(verify).toContain('plutil -type "$JIT_KEY_ESC" -');
    expect(verify).toContain('[ "$jit_type" != "bool" ] || [ "$jit_val" != "true" ]');
    expect(verify).toContain('[ "$hteam" != "not set" ] && [ "$hteam" = "$team" ]');
    expect(verify).toContain('[ "$dhteam" != "not set" ] && [ "$dhteam" = "$team" ]');
    expect(verify).toContain("lipo cannot read desktop helper architectures for entitlement check");
    expect(verify).toContain("plutil -extract helpers.0.version raw -o -");
    expect(verify).toContain("plutil -extract helpers.0.sourceSha256 raw -o -");
  });

  it("rejects duplicated dual-arch zips and leftover markers in make-cask.sh", () => {
    const makeCask = shellCode(read("scripts/macos/make-cask.sh"));
    expect(makeCask).toContain('[ "$SHA256_ARM64" != "$SHA256_X64" ] || die');
    expect(makeCask).toContain("# (dual|single)-arch-(only|blank)|# helper-only");
    expect(makeCask).toContain('[ "$recorded_name" = "$zip_base" ] || die');
    expect(makeCask).toContain('basename -- "$zip"');
    expect(makeCask).toContain('shasum -a 256 -- "$zip"');
    expect(makeCask).toContain("awk 'END { print NR }' <\"$zip.sha256\"");
    expect(makeCask).toContain('head -n 1 <"$zip.sha256"');
  });
});

describe.skipIf(process.platform === "win32")("scripts/macos/verify-app.sh entitlements", () => {
  const script = read("scripts/macos/verify-app.sh");
  const reader = /^entitlement_keys\(\) \{\n[\s\S]*?^\}$/m.exec(script)?.[0];

  /** Run the reader with a `codesign` that has this body. */
  function keysWith(codesign: string, ...args: string[]): { status: number; out: string } {
    const dir = mkdtempSync(join(tmpdir(), "browxai-verify-app-"));
    try {
      const stubs = { codesign, plutil: `cat >/dev/null; printf '{\n  "a.key" => true\n}\n'` };
      for (const [name, body] of Object.entries(stubs)) {
        writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(dir, name), 0o755);
      }
      const out = execFileSync(
        "bash",
        ["-c", `set -uo pipefail\n${reader}\nentitlement_keys "$@"; echo "rc=$?"`, "sh", ...args],
        {
          encoding: "utf8",
          env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}` },
        },
      );
      const status = Number(/rc=(\d+)\n$/.exec(out)?.[1]);
      return { status, out: out.replace(/rc=\d+\n$/, "") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.each([[["app"]], [["app", "arm64"]]])("fails when codesign cannot read %j", (args) => {
    expect(keysWith("exit 1", ...args).status).not.toBe(0);
    expect(keysWith("echo '<plist/>'; exit 1", ...args).status).not.toBe(0);
  });

  it("lists the keys, and nothing for a file that has none", () => {
    expect(keysWith("exit 0", "app")).toEqual({ status: 0, out: "" });
    expect(keysWith("echo '<plist/>'", "app", "arm64")).toEqual({ status: 0, out: "a.key\n" });
  });
});
