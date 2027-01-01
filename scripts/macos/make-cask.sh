#!/usr/bin/env bash
# Print the Homebrew cask for release zip(s) of the browxai macOS app, with the
# real SHA-256 computed from each zip file. Reads the template at
# packaging/homebrew/browxai.rb and writes the finished cask to standard output.
# No network, no Homebrew needed. See docs/rfcs/0012-signed-macos-app.md, section
# "Homebrew".
#
# Dual-arch release (preferred):
#   scripts/macos/make-cask.sh [--with-helper] <browxai-VERSION-macos-arm64.zip> <browxai-VERSION-macos-x64.zip> <VERSION> > browxai.rb
#
# Single-zip dev/legacy mode (arm64, x64, or universal):
#   scripts/macos/make-cask.sh [--with-helper] <browxai-VERSION-macos-ARCH.zip> <VERSION> > browxai.rb
#
# Each zip is a file release-app.sh wrote. Its name must be exactly
# browxai-VERSION-macos-ARCH.zip, where ARCH is arm64, x64 or universal, and VERSION
# must match the VERSION argument. In dual-arch mode, one zip must be arm64 and the
# other must be x64 (in either order). When release-app.sh's <zip>.sha256 file sits
# next to a zip, the digest in it must equal the one computed from the zip file here.
#
# --with-helper keeps the `browxai-cloud` binary stanza. Use it only when the app was
# built with the bundled cloud helper, because Homebrew fails on a link whose source
# is missing.
#
# Nothing is written to the repository. Redirect the output into your tap checkout.

set -euo pipefail

die() {
  printf 'make-cask: %s\n' "$1" >&2
  exit 1
}

usage() {
  printf 'usage:\n' >&2
  printf '  %s [--with-helper] <browxai-VERSION-macos-arm64.zip> <browxai-VERSION-macos-x64.zip> <VERSION>\n' "$0" >&2
  printf '  %s [--with-helper] <browxai-VERSION-macos-ARCH.zip> <VERSION>  (single-zip dev/legacy: arm64, x64, universal)\n' "$0" >&2
  exit 2
}

zip_arch() {
  local name="$1"
  local ARCH=""
  case "$name" in
    "browxai-$VERSION-macos-arm64.zip") ARCH="arm64" ;;
    "browxai-$VERSION-macos-x64.zip") ARCH="x64" ;;
    "browxai-$VERSION-macos-universal.zip") ARCH="universal" ;;
    *) die "zip name must be browxai-$VERSION-macos-<arm64|x64|universal>.zip, got '$name'" ;;
  esac
  printf '%s' "$ARCH"
}

compute_sha256() {
  local zip="$1"
  local sha=""
  if command -v shasum >/dev/null 2>&1; then
    sha="$(shasum -a 256 -- "$zip" | cut -d' ' -f1)"
  elif command -v sha256sum >/dev/null 2>&1; then
    sha="$(sha256sum -- "$zip" | cut -d' ' -f1)"
  else
    die "neither shasum nor sha256sum is available"
  fi
  case "$sha" in
    *[!0-9a-f]* | "") die "could not compute a SHA-256 for $zip" ;;
  esac
  [ "${#sha}" -eq 64 ] || die "the SHA-256 for $zip is not 64 hex digits"
  # release-app.sh writes "<hash>  <zip name>" next to the zip. Compare when it is there.
  if [ -f "$zip.sha256" ]; then
    local zip_base sidecar_lines sidecar_line recorded recorded_name
    zip_base="$(basename -- "$zip")"
    sidecar_lines="$(awk 'END { print NR }' <"$zip.sha256")"
    [ "$sidecar_lines" -eq 1 ] || die "$zip.sha256 must contain a single checksum line"
    sidecar_line="$(head -n 1 <"$zip.sha256")"
    case "$sidecar_line" in
      *"  "*)
        recorded="${sidecar_line%%  *}"
        recorded_name="${sidecar_line#*  }"
        ;;
      *)
        die "$zip.sha256 is malformed (expected '<sha256>  $zip_base')"
        ;;
    esac
    [ "$recorded_name" = "$zip_base" ] || die "$zip.sha256 names '$recorded_name', expected '$zip_base'"
    [ "$recorded" = "$sha" ] || die "$zip.sha256 says $recorded but the zip hashes to $sha"
  fi
  printf '%s' "$sha"
}

WITH_HELPER=0
parse_opts=1
args=()
for a in "$@"; do
  if [ "$parse_opts" -eq 1 ]; then
    case "$a" in
      --with-helper)
        WITH_HELPER=1
        continue
        ;;
      --)
        parse_opts=0
        continue
        ;;
      -*) usage ;;
    esac
  fi
  args+=("$a")
done

MODE=""
if [ "${#args[@]}" -eq 2 ]; then
  MODE="single"
  ZIP="${args[0]}"
  VERSION="${args[1]}"
elif [ "${#args[@]}" -eq 3 ]; then
  MODE="dual"
  ZIP1="${args[0]}"
  ZIP2="${args[1]}"
  VERSION="${args[2]}"
else
  usage
fi

# The version goes into a sed replacement and into a URL, so accept only a plain
# semver (with an optional pre-release part).
case "$VERSION" in
  *$'\n'*) die "version must not contain a newline" ;;
esac
LC_ALL=C printf '%s' "$VERSION" | LC_ALL=C grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$' ||
  die "version must look like 1.2.3 (or 1.2.3-rc.1), got '$VERSION'"

TEMPLATE="$(cd "$(dirname "$0")/../../packaging/homebrew" && pwd -P)/browxai.rb"
[ -f "$TEMPLATE" ] || die "template not found: $TEMPLATE"

sed_args=(
  -e '/^# template:/d'
  -e "s|__VERSION__|$VERSION|g"
)

if [ "$MODE" = "dual" ]; then
  [ -f "$ZIP1" ] || die "no such file: $ZIP1"
  [ -f "$ZIP2" ] || die "no such file: $ZIP2"
  NAME1="$(basename -- "$ZIP1")"
  NAME2="$(basename -- "$ZIP2")"
  ARCH1="$(zip_arch "$NAME1")"
  ARCH2="$(zip_arch "$NAME2")"
  [ "$ARCH1" != "$ARCH2" ] || die "duplicate architecture '$ARCH1': pass one arm64 zip and one x64 zip"
  if [ "$ARCH1" = "arm64" ] && [ "$ARCH2" = "x64" ]; then
    ARM_ZIP="$ZIP1"
    X64_ZIP="$ZIP2"
  elif [ "$ARCH1" = "x64" ] && [ "$ARCH2" = "arm64" ]; then
    ARM_ZIP="$ZIP2"
    X64_ZIP="$ZIP1"
  else
    die "dual-arch mode requires one arm64 zip and one x64 zip, got '$ARCH1' and '$ARCH2'"
  fi

  SHA256_ARM64="$(compute_sha256 "$ARM_ZIP")"
  SHA256_X64="$(compute_sha256 "$X64_ZIP")"
  [ "$SHA256_ARM64" != "$SHA256_X64" ] || die "arm64 and x64 zips have identical SHA-256 ($SHA256_ARM64); refusing to emit a dual-arch cask with duplicated archives"

  sed_args+=(
    -e '/ # single-arch-only$/d'
    -e 's|^# dual-arch-blank$||'
    -e 's| # dual-arch-only$||'
    -e "s|__SHA256_ARM64__|$SHA256_ARM64|g"
    -e "s|__SHA256_X64__|$SHA256_X64|g"
    -e 's|__ARCH__|#{arch}|g'
    -e '/^  depends_on arch:/d'
  )
else
  [ -f "$ZIP" ] || die "no such file: $ZIP"
  NAME="$(basename -- "$ZIP")"
  ARCH="$(zip_arch "$NAME")"

  case "$ARCH" in
    arm64) ARCH_SYMBOL="arm64" ;;
    x64) ARCH_SYMBOL="x86_64" ;;
    universal) ARCH_SYMBOL="" ;;
  esac

  SHA256="$(compute_sha256 "$ZIP")"

  sed_args+=(
    -e '/ # dual-arch-only$/d'
    -e '/^# dual-arch-blank$/d'
    -e 's| # single-arch-only$||'
    -e "s|__SHA256__|$SHA256|g"
    -e "s|__ARCH__|$ARCH|g"
  )
  if [ -z "$ARCH_SYMBOL" ]; then
    # A universal app runs on both architectures, so no architecture requirement. The
    # template keeps the arch line ahead of the macos line, the order brew style wants.
    sed_args+=(-e '/^  depends_on arch:/d')
  else
    sed_args+=(-e "s|__ARCH_SYMBOL__|$ARCH_SYMBOL|g")
  fi
fi

if [ "$WITH_HELPER" -eq 1 ]; then
  sed_args+=(-e 's| # helper-only$||')
else
  sed_args+=(-e '/ # helper-only$/d')
fi

CASK="$(sed "${sed_args[@]}" "$TEMPLATE")"

# A placeholder or template marker that survives means the template and this script disagree.
if printf '%s\n' "$CASK" | grep -q '__[A-Z0-9_]*__'; then
  die "the template still holds a placeholder after filling it"
fi
if printf '%s\n' "$CASK" | grep -Eq '# (dual|single)-arch-(only|blank)|# helper-only'; then
  die "the template still holds a marker comment after filling it"
fi

printf '%s\n' "$CASK"
if [ "$MODE" = "dual" ]; then
  printf 'make-cask: %s (%s) + %s (%s), version %s\n' \
    "$(basename -- "$ARM_ZIP")" "$SHA256_ARM64" "$(basename -- "$X64_ZIP")" "$SHA256_X64" "$VERSION" >&2
else
  printf 'make-cask: %s, version %s, sha256 %s\n' "$NAME" "$VERSION" "$SHA256" >&2
fi
