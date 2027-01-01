#!/usr/bin/env bash
# Generate a macOS AppIcon.icns from a 1024x1024 PNG master using built-in
# macOS tools (sips + iconutil). No network access, no third-party dependencies.
#
# Usage:
#   scripts/macos/make-icon.sh <out-dir> [<source-png>]
#
# Defaults <source-png> to brand/browxai-glass-aurora-1024.png (the Apple HIG
# macOS squircle with dock margin). Writes <out-dir>/AppIcon.icns. Refuses to
# write inside the repository working tree so binaries are never committed.

set -euo pipefail

ICON_NAME="AppIcon.icns"

die() {
  printf 'make-icon: %s\n' "$*" >&2
  exit 1
}

abs_dir() {
  (cd -P "$1" 2>/dev/null && pwd -P)
}

usage() {
  printf 'usage: %s <out-dir> [<source-png>]\n' "$0"
  printf '  writes <out-dir>/%s using sips + iconutil (macOS built-ins)\n' "$ICON_NAME"
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi

[ "$(uname -s)" = "Darwin" ] || die "this script runs on macOS only"
[ "$#" -ge 1 ] && [ "$#" -le 2 ] || die "usage: $0 <out-dir> [<source-png>]"
OUT_REQ="$1"
[ -n "$OUT_REQ" ] || die "usage: $0 <out-dir> [<source-png>]"

for tool in sips iconutil file; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool not found on PATH"
done

SCRIPT_DIR="$(abs_dir "$(dirname "${BASH_SOURCE[0]}")")" || die "cannot locate script directory"
REPO_ROOT="$(abs_dir "$SCRIPT_DIR/../..")" || die "cannot locate repository root"

if [ "$#" -eq 2 ]; then
  SRC_PNG="$2"
else
  SRC_PNG="$REPO_ROOT/brand/browxai-glass-aurora-1024.png"
fi
[ -f "$SRC_PNG" ] || die "source PNG not found: $SRC_PNG"

# Validate source format and minimum resolution (1024x1024 for @2x 512pt slot).
src_info="$(sips -g format -g pixelWidth -g pixelHeight "$SRC_PNG" 2>/dev/null)" || die "sips could not read $SRC_PNG"
src_fmt="$(printf '%s\n' "$src_info" | awk '/format:/ { print $2 }')"
src_w="$(printf '%s\n' "$src_info" | awk '/pixelWidth:/ { print $2 }')"
src_h="$(printf '%s\n' "$src_info" | awk '/pixelHeight:/ { print $2 }')"
[ "$src_fmt" = "png" ] || die "source must be a PNG file, got '${src_fmt:-unknown}': $SRC_PNG"
[ -n "$src_w" ] && [ -n "$src_h" ] && [ "$src_w" -ge 1024 ] && [ "$src_h" -ge 1024 ] ||
  die "source PNG must be at least 1024x1024, got ${src_w:-?}x${src_h:-?}: $SRC_PNG"
[ "$src_w" -eq "$src_h" ] || die "source PNG must be square, got ${src_w}x${src_h}: $SRC_PNG"

# --- output directory: outside the repository tree ---------------------------

case "$OUT_REQ" in
  *..*) die "the output directory must not contain '..'" ;;
esac
probe="$OUT_REQ"
rest=""
while [ ! -e "$probe" ] && [ ! -L "$probe" ]; do
  rest="/$(basename "$probe")$rest"
  probe="$(dirname "$probe")"
done
[ -d "$probe" ] || die "the output directory sits under something that is not a directory: $OUT_REQ"
base="$(abs_dir "$probe")" || die "cannot resolve the output directory $OUT_REQ"
OUT_DIR="${base%/}$rest"
[ "$OUT_DIR" != "/" ] || die "refusing to use / as the output directory"
case "$OUT_DIR/" in
  "$REPO_ROOT"/*) die "the output directory is inside the repository tree. Generated .icns binaries must stay outside git." ;;
esac
case "$REPO_ROOT/" in
  "$OUT_DIR"/*) die "the output directory contains the repository. Use a separate directory." ;;
esac
if [ -e "$OUT_DIR" ]; then
  [ -d "$OUT_DIR" ] && [ ! -L "$OUT_DIR" ] || die "the output directory exists and is not a plain directory: $OUT_DIR"
fi

# --- build .iconset and pack .icns -------------------------------------------

TMPROOT="${TMPDIR:-/tmp}"
TMPROOT="${TMPROOT%/}"
WORK="$(mktemp -d "$TMPROOT/browxai-icon-build.XXXXXX")"
case "$WORK" in
  "$TMPROOT"/browxai-icon-build.*) ;;
  *) die "unexpected work directory '$WORK'" ;;
esac
[ -d "$WORK" ] || die "could not create a work directory"
cleanup() {
  rm -rf "${WORK:?}"
}
trap cleanup EXIT

ICONSET="$WORK/AppIcon.iconset"
mkdir -p "$ICONSET"

render_size() {
  local px="$1"
  local name="$2"
  sips -z "$px" "$px" -s format png "$SRC_PNG" --out "$ICONSET/$name" >/dev/null ||
    die "sips failed for $name (${px}x${px})"
}

render_size 16 "icon_16x16.png"
render_size 32 "icon_16x16@2x.png"
render_size 32 "icon_32x32.png"
render_size 64 "icon_32x32@2x.png"
render_size 128 "icon_128x128.png"
render_size 256 "icon_128x128@2x.png"
render_size 256 "icon_256x256.png"
render_size 512 "icon_256x256@2x.png"
render_size 512 "icon_512x512.png"
render_size 1024 "icon_512x512@2x.png"

STAGED="$WORK/$ICON_NAME"
iconutil -c icns "$ICONSET" -o "$STAGED" || die "iconutil failed to build $ICON_NAME"
[ -s "$STAGED" ] || die "iconutil produced an empty file"
file -b "$STAGED" | grep -qi 'icon' || die "unexpected output format from iconutil: $(file -b "$STAGED")"

mkdir -p "$OUT_DIR"
FINAL="$OUT_DIR/$ICON_NAME"
[ ! -L "$FINAL" ] || die "refusing to overwrite symlink: $FINAL"
cp "$STAGED" "$FINAL"
chmod 644 "$FINAL"

printf 'icon: %s (%s bytes)\n' "$FINAL" "$(wc -c <"$FINAL" | tr -d '[:space:]')"
