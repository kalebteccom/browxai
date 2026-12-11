// Exhaustive ASCII 0..127 and boundary tests for strict npm package names.

import { describe, expect, it } from "vitest";
import { isValidNpmPackageName, MAX_NPM_PACKAGE_NAME_LENGTH } from "./npm-package-name.js";

const ALLOWED_FIRST = new Set([..."abcdefghijklmnopqrstuvwxyz", ..."0123456789", "~", "-"]);

const ALLOWED_LATER = new Set([
  ..."abcdefghijklmnopqrstuvwxyz",
  ..."0123456789",
  ".",
  "_",
  "~",
  "-",
]);

describe("isValidNpmPackageName", () => {
  it("matches the independent character table across all 128 ASCII code points (first and later positions)", () => {
    for (let code = 0; code <= 127; code++) {
      const ch = String.fromCharCode(code);
      const wantFirst = ALLOWED_FIRST.has(ch);
      const wantLater = ALLOWED_LATER.has(ch);

      // Bare name: first char and later char
      expect(isValidNpmPackageName(`${ch}a`), `bare first U+${code.toString(16)}`).toBe(wantFirst);
      expect(isValidNpmPackageName(`a${ch}`), `bare later U+${code.toString(16)}`).toBe(wantLater);

      // Scoped name: scope first/later and package first/later
      expect(isValidNpmPackageName(`@${ch}a/pkg`), `scope first U+${code.toString(16)}`).toBe(
        wantFirst,
      );
      expect(isValidNpmPackageName(`@a${ch}/pkg`), `scope later U+${code.toString(16)}`).toBe(
        wantLater,
      );
      expect(isValidNpmPackageName(`@scope/${ch}a`), `name first U+${code.toString(16)}`).toBe(
        wantFirst,
      );
      expect(isValidNpmPackageName(`@scope/a${ch}`), `name later U+${code.toString(16)}`).toBe(
        wantLater,
      );
    }
  });

  it("accepts valid bare, scoped, and boundary-length (214 chars) npm package names", () => {
    const valid = [
      "a",
      "acme-audit",
      "@browxai/plugin-demo",
      "my_pkg.v2",
      "@scope-1/sub_pkg.0~beta",
      "~tilde-start",
      "-dash-start",
      "a".repeat(MAX_NPM_PACKAGE_NAME_LENGTH),
    ];
    for (const name of valid) {
      expect(isValidNpmPackageName(name), name).toBe(true);
    }
  });

  it("refuses backslash traversal, dot segments, uppercase, colons, extra slashes, empty, and >214 chars", () => {
    const invalid = [
      "",
      "\\..",
      "..",
      ".",
      "_x",
      ".hidden",
      "Foo",
      "@scope/Foo",
      "@Scope/foo",
      "a/b",
      "@a/b/c",
      "a:b",
      "file:x",
      "file:../local",
      "git+https://x",
      "https://example.com/pkg.tgz",
      "../../downloads/helper",
      "../../../../../../tmp/x",
      "/etc/passwd",
      "..\\..\\evil",
      "@scope/.bad",
      "@.bad/pkg",
      "@scope/_bad",
      "@_bad/pkg",
      "@/pkg",
      "@scope/",
      "a".repeat(MAX_NPM_PACKAGE_NAME_LENGTH + 1),
      "caf\u00e9",
    ];
    for (const name of invalid) {
      expect(isValidNpmPackageName(name), JSON.stringify(name)).toBe(false);
    }
  });
});
