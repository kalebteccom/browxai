#!/usr/bin/env bash
# Assemble an ad-hoc signed macOS AppKit fixture bundle for the manual desktop
# keystone test (test/keystone/macos-app.keystone.test.ts).
#
# Usage:
#   scripts/macos/build-fixture-app.sh <out-dir>
#
# Optional environment:
#   BROWXAI_ARCHS
#       Space-separated list from {arm64, x86_64}, or "universal" for both.
#       Default: arm64.
#   BROWXAI_KEEP_WORK
#       Set to anything to keep the temporary build directory on exit.
#
# Compiles test/fixtures/desktop/macos/main.swift with plain swiftc at macOS
# 14.0 target, writes Contents/Info.plist with CFBundleIdentifier
# com.kalebtec.fixture-macos, and ad-hoc signs the bundle (`codesign
# --force --sign -`). No network access, no real signing identity, no secrets.

set -euo pipefail

APP_NAME="BrowxaiFixture"
EXECUTABLE="browxai-fixture-macos"
BUNDLE_ID="com.kalebtec.fixture-macos"
MACOS_TARGET="14.0"
BUNDLE_SHORT_VERSION="1.0.0"
BUNDLE_VERSION="1"

die() {
  printf 'build-fixture-app: %s\n' "$*" >&2
  exit 1
}

step() {
  printf '\n== %s ==\n' "$*"
}

abs_dir() {
  (cd -P "$1" 2>/dev/null && pwd -P)
}

usage() {
  printf 'usage: %s <out-dir>\n' "$0"
  printf '  builds <out-dir>/%s.app with bundle id %s (ad-hoc signed)\n' "$APP_NAME" "$BUNDLE_ID"
  printf '  optional: BROWXAI_ARCHS="arm64" | "x86_64" | "arm64 x86_64" | "universal"\n'
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
  usage
  exit 0
fi

[ "$(uname -s)" = "Darwin" ] || die "this script runs on macOS"
[ "$#" -eq 1 ] || die "usage: $0 <out-dir>"
OUT_REQ="$1"
[ -n "$OUT_REQ" ] || die "usage: $0 <out-dir>"

SCRIPT_DIR="$(abs_dir "$(dirname "${BASH_SOURCE[0]}")")" || die "cannot locate script directory"
REPO_ROOT="$(abs_dir "$SCRIPT_DIR/../..")" || die "cannot locate repository root"
SRC_SWIFT="$REPO_ROOT/test/fixtures/desktop/macos/main.swift"
ICON_SCRIPT="$SCRIPT_DIR/make-icon.sh"
[ -f "$SRC_SWIFT" ] || die "fixture source not found: $SRC_SWIFT"
[ -x "$ICON_SCRIPT" ] || die "icon script not found or not executable: $ICON_SCRIPT"

# --- architectures -----------------------------------------------------------

ARCH_REQ="${BROWXAI_ARCHS:-arm64}"
[ "$ARCH_REQ" != "universal" ] || ARCH_REQ="arm64 x86_64"
ARCH_LIST=""
for a in $ARCH_REQ; do
  case "$a" in
    arm64 | x86_64) ;;
    *) die "BROWXAI_ARCHS holds '$a'. Use arm64, x86_64, 'arm64 x86_64', or universal." ;;
  esac
  case " $ARCH_LIST " in
    *" $a "*) die "BROWXAI_ARCHS lists $a twice" ;;
  esac
  ARCH_LIST="$ARCH_LIST $a"
done
ARCH_LIST="${ARCH_LIST# }"
[ -n "$ARCH_LIST" ] || die "BROWXAI_ARCHS is empty"
case "$ARCH_LIST" in
  *" "*) LIPO_NEEDED=1 ;;
  *) LIPO_NEEDED=0 ;;
esac

# --- required tools ----------------------------------------------------------

need_tools=(swiftc plutil codesign ditto xattr sips iconutil)
if [ "$LIPO_NEEDED" -eq 1 ]; then
  need_tools+=(lipo)
fi
for t in "${need_tools[@]}"; do
  command -v "$t" >/dev/null 2>&1 || die "$t is not on PATH (install Xcode Command Line Tools)"
done

# --- output directory: new or empty, and apart from the repository -----------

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
  "$REPO_ROOT"/*) die "the output directory is the repository or inside it. The build never writes into the working tree." ;;
esac
case "$REPO_ROOT/" in
  "$OUT_DIR"/*) die "the output directory contains the repository. Use a separate directory." ;;
esac
if [ -e "$OUT_DIR" ]; then
  [ -d "$OUT_DIR" ] && [ ! -L "$OUT_DIR" ] || die "the output directory exists and is not a plain directory: $OUT_DIR"
  [ -z "$(ls -A "$OUT_DIR")" ] || die "the output directory is not empty: $OUT_DIR. Use a new or empty directory."
fi

# --- work directory, removed on exit -----------------------------------------

TMPROOT="${TMPDIR:-/tmp}"
TMPROOT="${TMPROOT%/}"
WORK="$(mktemp -d "$TMPROOT/browxai-fixture-build.XXXXXX")"
case "$WORK" in
  "$TMPROOT"/browxai-fixture-build.*) ;;
  *) die "unexpected work directory '$WORK'" ;;
esac
[ -d "$WORK" ] || die "could not create a work directory"
cleanup() {
  if [ -n "${BROWXAI_KEEP_WORK:-}" ]; then
    printf 'build-fixture-app: work directory kept: %s\n' "$WORK" >&2
  else
    rm -rf "${WORK:?}"
  fi
}
trap cleanup EXIT

APP="$WORK/stage/$APP_NAME.app"
CONTENTS="$APP/Contents"
mkdir -p "$CONTENTS/MacOS" "$CONTENTS/Resources"

printf 'bundle id:      %s\n' "$BUNDLE_ID"
printf 'source:         %s\n' "$SRC_SWIFT"
printf 'architectures:  %s\n' "$ARCH_LIST"

# --- compile fixture binary --------------------------------------------------

step "Compiling $EXECUTABLE with swiftc (macOS $MACOS_TARGET)"
BIN_INPUTS=()
for arch in $ARCH_LIST; do
  (
    cd "$WORK" && swiftc -O -target "$arch-apple-macos$MACOS_TARGET" \
      -module-cache-path "$WORK/swift-module-cache" \
      -o "$WORK/$EXECUTABLE-$arch" "$SRC_SWIFT"
  ) || die "swiftc failed for $arch"
  BIN_INPUTS+=("$WORK/$EXECUTABLE-$arch")
done
if [ "$LIPO_NEEDED" -eq 1 ]; then
  lipo -create "${BIN_INPUTS[@]}" -output "$CONTENTS/MacOS/$EXECUTABLE"
else
  cp "$WORK/$EXECUTABLE-$ARCH_LIST" "$CONTENTS/MacOS/$EXECUTABLE"
fi
chmod 755 "$CONTENTS/MacOS/$EXECUTABLE"

# --- app icon and Info.plist -------------------------------------------------

step "Building Contents/Resources/AppIcon.icns"
"$ICON_SCRIPT" "$CONTENTS/Resources" || die "make-icon.sh failed"
[ -f "$CONTENTS/Resources/AppIcon.icns" ] || die "AppIcon.icns was not created"

step "Writing and validating Contents/Info.plist"
cat >"$CONTENTS/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>$APP_NAME</string>
  <key>CFBundleExecutable</key>
  <string>$EXECUTABLE</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>$BUNDLE_ID</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>$APP_NAME</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>$BUNDLE_SHORT_VERSION</string>
  <key>CFBundleVersion</key>
  <string>$BUNDLE_VERSION</string>
  <key>LSMinimumSystemVersion</key>
  <string>$MACOS_TARGET</string>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>
EOF

plutil -lint "$CONTENTS/Info.plist" >/dev/null || die "Info.plist is not a valid plist"
exec_name="$(plutil -extract CFBundleExecutable raw -o - "$CONTENTS/Info.plist")"
[ "$exec_name" = "$EXECUTABLE" ] || die "Info.plist names '$exec_name' as executable, expected $EXECUTABLE"
ident="$(plutil -extract CFBundleIdentifier raw -o - "$CONTENTS/Info.plist")"
[ "$ident" = "$BUNDLE_ID" ] || die "Info.plist bundle id is '$ident', expected $BUNDLE_ID"
icon_name="$(plutil -extract CFBundleIconFile raw -o - "$CONTENTS/Info.plist")"
[ "$icon_name" = "AppIcon" ] || die "Info.plist icon is '$icon_name', expected AppIcon"

# --- ad-hoc sign and export --------------------------------------------------

step "Ad-hoc signing $APP_NAME.app"
chmod -R u+rwX,go-w,go+rX "$APP"
xattr -cr "$APP"
codesign --force --sign - "$APP" || die "ad-hoc codesign failed"
codesign --verify --strict "$APP" || die "ad-hoc signature verification failed"

FINAL="$OUT_DIR/$APP_NAME.app"
mkdir -p "$OUT_DIR"
ditto "$APP" "$FINAL"

step "Done"
printf 'app:            %s\n' "$FINAL"
printf 'bundle id:      %s\n' "$BUNDLE_ID"
printf 'architectures:  %s\n' "$ARCH_LIST"
printf '\nLaunch:\n  open "%s"\n' "$FINAL"
