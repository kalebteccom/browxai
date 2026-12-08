#!/usr/bin/env bash
# Stamp scripts/install.sh for one release (RFC 0026 section 4.3).
#
#   stage-installer.sh --version X.Y.Z --out DIR [--release-dir DIR] [--installer FILE]
#
# Writes DIR/install.sh and DIR/install.sh.sha256 (sha256sum format).
#
# The stamp sets DEFAULT_VERSION. With --release-dir, which must hold the
# browxai-<version>-linux-{x64,arm64}.tar.gz.sha256 files that build-tarball.sh
# wrote, it also sets DEFAULT_SHA256_X64 and DEFAULT_SHA256_ARM64, so the script
# pins its own artifacts and the installer skips the unpinned-checksum warning.
# The stamped script is then attested like the tarballs.

set -euo pipefail
export LC_ALL=C

SCRIPT_DIR="$(cd -P -- "$(dirname -- "$0")" && pwd -P)"
die() {
  printf 'stage-installer: %s\n' "$1" >&2
  exit 1
}

VERSION="" OUT="" RELEASE_DIR="" INSTALLER="$SCRIPT_DIR/../install.sh"
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || die "$1 needs a value"
  case "$1" in
    --version) VERSION="$2" ;;
    --out) OUT="$2" ;;
    --release-dir) RELEASE_DIR="$2" ;;
    --installer) INSTALLER="$2" ;;
    *) die "unknown argument: $1" ;;
  esac
  shift 2
done

printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || die "version '$VERSION' is not X.Y.Z. The installer only accepts strict X.Y.Z versions."
[ -n "$OUT" ] || die "--out is required"
[ -f "$INSTALLER" ] || die "no installer at $INSTALLER"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# One line that must appear exactly once, as written in the source script.
require_once() {
  local n
  n="$(grep -Ec "$1" "$INSTALLER" || true)"
  [ "$n" = 1 ] || die "expected exactly one line matching $1 in $INSTALLER, found $n"
}
require_once '^DEFAULT_VERSION="[0-9]+\.[0-9]+\.[0-9]+"$'
require_once '^DEFAULT_SHA256_X64=""$'
require_once '^DEFAULT_SHA256_ARM64=""$'

X64_SHA="" ARM64_SHA=""
if [ -n "$RELEASE_DIR" ]; then
  for arch in x64 arm64; do
    file="$RELEASE_DIR/browxai-${VERSION}-linux-${arch}.tar.gz.sha256"
    [ -f "$file" ] || die "missing $file"
    sum="$(awk 'NF > 0 { print $1; exit }' "$file")"
    name="$(awk 'NF > 0 { print $2; exit }' "$file")"
    printf '%s' "$sum" | grep -Eq '^[0-9a-f]{64}$' || die "$file does not start with a lowercase SHA-256"
    [ "$name" = "browxai-${VERSION}-linux-${arch}.tar.gz" ] || die "$file names '$name', not the ${arch} tarball"
    if [ "$arch" = x64 ]; then X64_SHA="$sum"; else ARM64_SHA="$sum"; fi
  done
fi

mkdir -p "$OUT"
awk -v ver="$VERSION" -v x64="$X64_SHA" -v arm="$ARM64_SHA" '
  /^DEFAULT_VERSION="[0-9]+\.[0-9]+\.[0-9]+"$/ { print "DEFAULT_VERSION=\"" ver "\""; next }
  /^DEFAULT_SHA256_X64=""$/ { print "DEFAULT_SHA256_X64=\"" x64 "\""; next }
  /^DEFAULT_SHA256_ARM64=""$/ { print "DEFAULT_SHA256_ARM64=\"" arm "\""; next }
  { print }
' "$INSTALLER" >"$OUT/install.sh"

sh -n "$OUT/install.sh" || die "the stamped script fails sh -n"
grep -q "^DEFAULT_VERSION=\"${VERSION}\"\$" "$OUT/install.sh" || die "DEFAULT_VERSION was not stamped"
grep -q "^DEFAULT_SHA256_X64=\"${X64_SHA}\"\$" "$OUT/install.sh" || die "DEFAULT_SHA256_X64 was not stamped"
grep -q "^DEFAULT_SHA256_ARM64=\"${ARM64_SHA}\"\$" "$OUT/install.sh" || die "DEFAULT_SHA256_ARM64 was not stamped"
chmod 755 "$OUT/install.sh"
printf '%s  install.sh\n' "$(sha256_of "$OUT/install.sh")" >"$OUT/install.sh.sha256"
printf 'stage-installer: wrote %s/install.sh for %s\n' "$OUT" "$VERSION" >&2
