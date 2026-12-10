// Strict npm package-name validator shared by the settings registry and the
// plugin declaration/manifest loader. Leaf module (zero imports).
//
// Grammar: lowercase ASCII only, optional single `@scope/`, characters
// `[a-z0-9._~-]`, no leading `.` or `_` in either scope or name, no `.` or
// `..` segments, no extra slashes, total length 1..214.

export const MAX_NPM_PACKAGE_NAME_LENGTH = 214;

const NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;

export function isValidNpmPackageName(name: string): boolean {
  return (
    name.length > 0 && name.length <= MAX_NPM_PACKAGE_NAME_LENGTH && NPM_PACKAGE_NAME_RE.test(name)
  );
}
