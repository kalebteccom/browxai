#!/usr/bin/env bash
# Print a copy-paste ANDROID_PINCH_HELPER_PIN TypeScript entry from a built DEX
# (RFC 0018 D4/S3). Never modifies or commits source files automatically.
#
# Usage:
#   helpers/android/pinch/print-pin.sh --dex <path> --version <semver> --url <https-url>

set -euo pipefail

MAX_DEX_BYTES=65536
DEX_PATH=""
PIN_VERSION=""
PIN_URL=""

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dex)
      if [ "$#" -lt 2 ]; then
        echo "print-pin.sh: --dex requires a file path" >&2
        exit 2
      fi
      DEX_PATH="$2"
      shift 2
      ;;
    --version)
      if [ "$#" -lt 2 ]; then
        echo "print-pin.sh: --version requires a version string" >&2
        exit 2
      fi
      PIN_VERSION="$2"
      shift 2
      ;;
    --url)
      if [ "$#" -lt 2 ]; then
        echo "print-pin.sh: --url requires an https:// URL" >&2
        exit 2
      fi
      PIN_URL="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '2,7p' "$0"
      exit 0
      ;;
    *)
      echo "print-pin.sh: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [ -z "$DEX_PATH" ] || [ -z "$PIN_VERSION" ] || [ -z "$PIN_URL" ]; then
  echo "print-pin.sh: --dex, --version, and --url are all required" >&2
  exit 2
fi

if [ -L "$DEX_PATH" ] || [ ! -f "$DEX_PATH" ]; then
  echo "print-pin.sh: --dex must be a regular non-symlink file: $DEX_PATH" >&2
  exit 1
fi

case "$PIN_VERSION" in
  *[!0-9A-Za-z._+-]*)
    echo "print-pin.sh: invalid --version: $PIN_VERSION" >&2
    exit 1
    ;;
esac

case "$PIN_URL" in
  https://*)
    ;;
  *)
    echo "print-pin.sh: --url must use https:// (got $PIN_URL)" >&2
    exit 1
    ;;
esac

case "$PIN_URL" in
  *[[:space:]\"\'\\]*)
    echo "print-pin.sh: --url must not contain quotes, backslashes, or whitespace" >&2
    exit 1
    ;;
esac

MAGIC="$(od -An -tx1 -N4 "$DEX_PATH" | tr -d '[:space:]')"
if [ "$MAGIC" != "6465780a" ]; then
  echo "print-pin.sh: file does not start with Android DEX magic (6465780a): $DEX_PATH" >&2
  exit 1
fi

BYTES="$(wc -c < "$DEX_PATH" | tr -d '[:space:]')"
if [ "$BYTES" -le 0 ] || [ "$BYTES" -gt "$MAX_DEX_BYTES" ]; then
  echo "print-pin.sh: DEX size $BYTES bytes exceeds allowed range 1..$MAX_DEX_BYTES" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  SHA256="$(sha256sum "$DEX_PATH" | awk '{print $1}')"
elif command -v shasum >/dev/null 2>&1; then
  SHA256="$(shasum -a 256 "$DEX_PATH" | awk '{print $1}')"
else
  echo "print-pin.sh: neither sha256sum nor shasum found on PATH." >&2
  exit 1
fi

cat <<EOF
// Paste into src/engine/adapters/android-app/pinch-helper-pins.ts ONLY after
// publishing the release artifact and recording RFC 0018 V1-V10 hardware runs:
export const ANDROID_PINCH_HELPER_PIN: AndroidPinchHelperPin | null = {
  version: "${PIN_VERSION}",
  url: "${PIN_URL}",
  sha256: "${SHA256}",
  bytes: ${BYTES},
};
EOF
