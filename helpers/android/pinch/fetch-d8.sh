#!/usr/bin/env bash
# Fetch and SHA-256 verify Google's official Android R8/D8 JAR (RFC 0018 D3/S3).
#
# Usage:
#   helpers/android/pinch/fetch-d8.sh [--out <path>] [--check-only]
#
# Pins an exact release of com.android.tools:r8 from Google's official Maven
# repository with exact byte length and SHA-256 verification before atomic
# install. If the target file already exists, its size and SHA-256 are
# re-verified (failing closed on symlink or tamper) without network access.
# Prints the verified JAR path on stdout.

set -euo pipefail

R8_VERSION="9.5.34"
R8_URL="https://dl.google.com/dl/android/maven2/com/android/tools/r8/9.5.34/r8-9.5.34.jar"
R8_SHA256="4707833a0187bc2715a0f7da0193954a27e411bfdf2f4ebdd320d35fdb630a35"
R8_BYTES="21196456"

OUT_PATH="${TMPDIR:-/tmp}/browxai-r8/r8-${R8_VERSION}.jar"
CHECK_ONLY=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out)
      if [ "$#" -lt 2 ]; then
        echo "fetch-d8.sh: --out requires a file path" >&2
        exit 2
      fi
      OUT_PATH="$2"
      shift 2
      ;;
    --check-only)
      CHECK_ONLY=1
      shift
      ;;
    -h|--help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    *)
      echo "fetch-d8.sh: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "fetch-d8.sh: neither sha256sum nor shasum found on PATH." >&2
    exit 1
  fi
}

file_bytes() {
  wc -c < "$1" | tr -d '[:space:]'
}

verify_jar() {
  local target="$1"
  if [ -L "$target" ] || [ ! -f "$target" ]; then
    echo "fetch-d8.sh: refused non-regular or symlink JAR path: $target" >&2
    return 1
  fi
  local got_bytes
  got_bytes="$(file_bytes "$target")"
  if [ "$got_bytes" != "$R8_BYTES" ]; then
    echo "fetch-d8.sh: byte size mismatch for $target (expected $R8_BYTES, got $got_bytes)" >&2
    return 1
  fi
  local got_sha
  got_sha="$(sha256_file "$target")"
  if [ "$got_sha" != "$R8_SHA256" ]; then
    echo "fetch-d8.sh: SHA-256 mismatch for $target (expected $R8_SHA256, got $got_sha)" >&2
    return 1
  fi
  return 0
}

if [ -e "$OUT_PATH" ] || [ -L "$OUT_PATH" ]; then
  verify_jar "$OUT_PATH"
  printf '%s\n' "$OUT_PATH"
  exit 0
fi

if [ "$CHECK_ONLY" -eq 1 ]; then
  echo "fetch-d8.sh: cached JAR not found at $OUT_PATH" >&2
  exit 1
fi

if ! command -v curl >/dev/null 2>&1; then
  echo "fetch-d8.sh: curl not found on PATH; cannot fetch pinned r8-${R8_VERSION}.jar." >&2
  exit 1
fi

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/browxai-fetch-d8.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

TMP_JAR="$WORK_DIR/r8-${R8_VERSION}.jar"
if ! curl -fsS --proto '=https' --proto-redir '=https' --tlsv1.2 --max-redirs 0 --connect-timeout 15 --max-time 120 -o "$TMP_JAR" "$R8_URL"; then
  echo "fetch-d8.sh: failed to fetch pinned r8-${R8_VERSION}.jar from $R8_URL (offline or unreachable)." >&2
  exit 1
fi

verify_jar "$TMP_JAR"

mkdir -p "$(dirname "$OUT_PATH")"
chmod 0444 "$TMP_JAR"
mv "$TMP_JAR" "$OUT_PATH"
printf '%s\n' "$OUT_PATH"
