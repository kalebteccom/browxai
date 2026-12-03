#!/usr/bin/env bash
# Deterministic build script for the Android helper DEX (RFC 0018 D3, RFC 0019 D5).
# One DEX carries every entry point (ENTRY_CLASSES below): the multi-touch pinch
# helper and the stdin-fed secret text helper share one pin slot and one build.
#
# Modes:
#   helpers/android/pinch/build.sh --compile-only
#     Compiles every helper source twice with `javac --release 11 -Xlint:all -Werror -g:none`
#     against ANDROID_SDK_JAR (if provided) or the minimal compile-only stubs under stubs/
#     and asserts identical .class SHA-256 digests. Requires only a JDK (no Android SDK/d8).
#
#   helpers/android/pinch/build.sh [--out <path>]
#     Runs the full deterministic DEX build twice into clean temp directories with TZ=UTC
#     using `javac --release 11 -Xlint:all -Werror -g:none` and `d8 --min-api 29 --release`,
#     asserts identical SHA-256 digests and size <= 65536 bytes, and writes the DEX to
#     <path> (default: helpers/android/pinch/build/browxai-pinch.dex).
#
# Environment overrides:
#   ANDROID_SDK_JAR  Optional path to an Android platform android.jar (else stubs/ is used).
#   ANDROID_HOME     Used to locate android.jar and build-tools/*/d8 when not on PATH.
#   D8_BIN           Explicit path to Android build-tools d8 binary.
#   D8_JAR           Explicit path to pinned Google r8/d8 JAR (via helpers/android/pinch/fetch-d8.sh).

set -euo pipefail

export TZ=UTC
export LC_ALL=C

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$SCRIPT_DIR/src"
STUBS_DIR="$SCRIPT_DIR/stubs"
OUT_PATH="$SCRIPT_DIR/build/browxai-pinch.dex"
MAX_DEX_BYTES=65536
COMPILE_ONLY=0
# Every app_process entry point the host launches. Each must be present as a
# compiled class and as a class descriptor in the DEX, or the build fails.
ENTRY_CLASSES=(
  "com/kalebtec/browxai/pinch/PinchMain"
  "com/kalebtec/browxai/pinch/TextMain"
)

while [ "$#" -gt 0 ]; do
  case "$1" in
    --compile-only)
      COMPILE_ONLY=1
      shift
      ;;
    --out)
      if [ "$#" -lt 2 ]; then
        echo "build.sh: --out requires a file path" >&2
        exit 2
      fi
      OUT_PATH="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '2,20p' "$0"
      exit 0
      ;;
    *)
      echo "build.sh: unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if ! command -v javac >/dev/null 2>&1; then
  echo "build.sh: javac not found on PATH (OpenJDK 11+ required)." >&2
  exit 1
fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    echo "build.sh: neither sha256sum nor shasum found on PATH." >&2
    exit 1
  fi
}

file_bytes() {
  wc -c < "$1" | tr -d '[:space:]'
}

resolve_android_jar() {
  if [ -n "${ANDROID_SDK_JAR:-}" ]; then
    if [ ! -f "$ANDROID_SDK_JAR" ]; then
      echo "build.sh: ANDROID_SDK_JAR does not exist: $ANDROID_SDK_JAR" >&2
      exit 1
    fi
    printf '%s\n' "$ANDROID_SDK_JAR"
    return 0
  fi
  if [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME/platforms" ]; then
    local candidate
    candidate="$(find "$ANDROID_HOME/platforms" -maxdepth 2 -name android.jar 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$candidate" ] && [ -f "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi
  return 1
}

resolve_d8() {
  if [ -n "${D8_BIN:-}" ]; then
    if [ ! -x "$D8_BIN" ]; then
      echo "build.sh: D8_BIN is not executable: $D8_BIN" >&2
      exit 1
    fi
    printf '%s\n' "$D8_BIN"
    return 0
  fi
  if command -v d8 >/dev/null 2>&1; then
    command -v d8
    return 0
  fi
  if [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME/build-tools" ]; then
    local candidate
    candidate="$(find "$ANDROID_HOME/build-tools" -maxdepth 2 -name d8 -perm -111 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$candidate" ] && [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  fi
  return 1
}

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/browxai-android-pinch-build.XXXXXX")"
trap 'rm -rf "$WORK_DIR"' EXIT

CLASSPATH_ARG=""
if SDK_JAR="$(resolve_android_jar)"; then
  CLASSPATH_ARG="$SDK_JAR"
else
  STUB_CLASSES="$WORK_DIR/stub-classes"
  mkdir -p "$STUB_CLASSES"
  STUB_SOURCES=()
  while IFS= read -r line; do
    STUB_SOURCES+=("$line")
  done < <(find "$STUBS_DIR" -name '*.java' | sort)
  javac --release 11 -Xlint:all -Werror -g:none -d "$STUB_CLASSES" "${STUB_SOURCES[@]}"
  CLASSPATH_ARG="$STUB_CLASSES"
fi

MAIN_SOURCES=()
while IFS= read -r line; do
  MAIN_SOURCES+=("$line")
done < <(find "$SRC_DIR" -name '*.java' | sort)

compile_classes() {
  local out_dir="$1"
  mkdir -p "$out_dir"
  javac \
    --release 11 \
    -Xlint:all \
    -Werror \
    -g:none \
    -classpath "$CLASSPATH_ARG" \
    -d "$out_dir" \
    "${MAIN_SOURCES[@]}"
}

hash_class_tree() {
  local dir="$1"
  local file
  while IFS= read -r file; do
    printf '%s  %s\n' "$(sha256_file "$file")" "${file#"$dir"/}"
  done < <(find "$dir" -name '*.class' | sort)
}

CLASSES_1="$WORK_DIR/run1/classes"
CLASSES_2="$WORK_DIR/run2/classes"
compile_classes "$CLASSES_1"
compile_classes "$CLASSES_2"

HASHES_1="$(hash_class_tree "$CLASSES_1")"
HASHES_2="$(hash_class_tree "$CLASSES_2")"
if [ "$HASHES_1" != "$HASHES_2" ]; then
  echo "build.sh: non-deterministic javac output across clean builds" >&2
  exit 1
fi

for entry in "${ENTRY_CLASSES[@]}"; do
  if [ ! -f "$CLASSES_1/$entry.class" ]; then
    echo "build.sh: missing helper entry class $entry" >&2
    exit 1
  fi
done

if [ "$COMPILE_ONLY" -eq 1 ]; then
  echo "compile-only ok (deterministic javac --release 11):"
  printf '%s\n' "$HASHES_1"
  exit 0
fi

D8_MODE=""
D8_CMD=""
if [ -n "${D8_JAR:-}" ]; then
  if [ -L "$D8_JAR" ] || [ ! -f "$D8_JAR" ]; then
    echo "build.sh: D8_JAR must be a regular non-symlink file: $D8_JAR" >&2
    exit 1
  fi
  if ! command -v java >/dev/null 2>&1; then
    echo "build.sh: java not found on PATH (required with D8_JAR)." >&2
    exit 1
  fi
  D8_MODE="jar"
elif D8_CMD="$(resolve_d8)"; then
  D8_MODE="bin"
else
  echo "build.sh: Android d8 not found (run helpers/android/pinch/fetch-d8.sh and set D8_JAR, or set D8_BIN / ANDROID_HOME, or pass --compile-only)." >&2
  exit 1
fi

run_d8() {
  local class_dir="$1"
  local dex_dir="$2"
  mkdir -p "$dex_dir"
  local class_files=()
  while IFS= read -r file; do
    class_files+=("$file")
  done < <(find "$class_dir" -name '*.class' | sort)
  if [ "$D8_MODE" = "jar" ]; then
    java -cp "$D8_JAR" com.android.tools.r8.D8 --min-api 29 --release --output "$dex_dir" "${class_files[@]}"
  else
    "$D8_CMD" --min-api 29 --release --output "$dex_dir" "${class_files[@]}"
  fi
}

DEX_DIR_1="$WORK_DIR/run1/dex"
DEX_DIR_2="$WORK_DIR/run2/dex"
run_d8 "$CLASSES_1" "$DEX_DIR_1"
run_d8 "$CLASSES_2" "$DEX_DIR_2"

MAGIC_1="$(od -An -tx1 -N4 "$DEX_DIR_1/classes.dex" | tr -d '[:space:]')"
if [ "$MAGIC_1" != "6465780a" ]; then
  echo "build.sh: output does not start with Android DEX magic (got $MAGIC_1)" >&2
  exit 1
fi

SHA_1="$(sha256_file "$DEX_DIR_1/classes.dex")"
SHA_2="$(sha256_file "$DEX_DIR_2/classes.dex")"
if [ "$SHA_1" != "$SHA_2" ] || ! cmp -s "$DEX_DIR_1/classes.dex" "$DEX_DIR_2/classes.dex"; then
  echo "build.sh: non-deterministic d8 output ($SHA_1 != $SHA_2)" >&2
  exit 1
fi

for entry in "${ENTRY_CLASSES[@]}"; do
  if ! LC_ALL=C grep -a -q -F "L$entry;" "$DEX_DIR_1/classes.dex"; then
    echo "build.sh: DEX is missing helper entry class L$entry;" >&2
    exit 1
  fi
done

BYTES="$(file_bytes "$DEX_DIR_1/classes.dex")"
if [ "$BYTES" -le 0 ] || [ "$BYTES" -gt "$MAX_DEX_BYTES" ]; then
  echo "build.sh: DEX size $BYTES bytes exceeds allowed range 1..$MAX_DEX_BYTES" >&2
  exit 1
fi

mkdir -p "$(dirname "$OUT_PATH")"
rm -f "$OUT_PATH"
cp "$DEX_DIR_1/classes.dex" "$OUT_PATH"
chmod 0444 "$OUT_PATH"
printf '%s  %s  %s\n' "$SHA_1" "$BYTES" "$OUT_PATH"
