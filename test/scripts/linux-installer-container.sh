#!/usr/bin/env bash
# Tag-less container test for the Linux release artifact (RFC 0026, slice N4).
#
#   linux-installer-container.sh --release-dir DIR [--version X.Y.Z] [--installer FILE]
#
# DIR holds what scripts/linux/build-tarball.sh --arch x64 --out DIR wrote. The
# script checks the artifact, then runs the unmodified scripts/install.sh in one
# throwaway Debian container with no Node, no npm and no sudo, as a non-root user.
# The container maps github.com to 127.0.0.1, serves the files over HTTPS with a
# test CA that only curl in the container trusts, and puts a stub `gh` on PATH.
# Nothing is mocked inside install.sh and no environment variable moves its origin.
#
# Container hygiene: it starts exactly one container with a unique name and removes
# only that name. It never lists, prunes or matches containers, images or volumes.
# It reads no secret and needs no network except the container's own apt and image
# pull.

set -euo pipefail
export LC_ALL=C

HERE="$(cd -P -- "$(dirname -- "$0")" && pwd -P)"
REPO="$(cd -P -- "$HERE/../.." && pwd -P)"
# Pinned by the multi-arch index digest (read from Docker Hub, library/debian,
# bookworm-slim, 2026-12-11), so a moved tag cannot change what the test runs on.
# To bump it, take the new index digest of the tag, never a per-arch digest.
IMAGE="debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e"

die() {
  printf 'linux-installer-container: %s\n' "$1" >&2
  exit 1
}
note() { printf 'linux-installer-container: %s\n' "$1"; }

RELEASE_DIR="" VERSION="" INSTALLER="$REPO/scripts/install.sh"
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || die "$1 needs a value"
  case "$1" in
    --release-dir) RELEASE_DIR="$2" ;;
    --version) VERSION="$2" ;;
    --installer) INSTALLER="$2" ;;
    *) die "unknown argument: $1" ;;
  esac
  shift 2
done
[ -n "$RELEASE_DIR" ] && [ -d "$RELEASE_DIR" ] || die "--release-dir must name the directory build-tarball.sh wrote"
RELEASE_DIR="$(cd -P -- "$RELEASE_DIR" && pwd -P)"
[ -f "$INSTALLER" ] || die "no installer at $INSTALLER"
INSTALLER="$(cd -P -- "$(dirname -- "$INSTALLER")" && pwd -P)/$(basename -- "$INSTALLER")"
if [ -z "$VERSION" ]; then
  VERSION="$(node -p 'require(require("path").resolve(process.argv[1], "package.json")).version' "$REPO")"
fi
printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "version '$VERSION' is not X.Y.Z"

ART="browxai-${VERSION}-linux-x64.tar.gz"
for f in "$ART" "$ART.sha256" "browxai-${VERSION}-linux-x64.sbom.cdx.json"; do
  [ -f "$RELEASE_DIR/$f" ] || die "missing $RELEASE_DIR/$f"
done

# The version the upgrade scenario starts from. 0.0.0 stays below any real release.
PREV="0.0.0"
[ "$VERSION" != "$PREV" ] || die "version $VERSION collides with the upgrade fixture"

WORK="$(mktemp -d)"
case "$WORK" in /*/?*) ;; *) die "unexpected scratch directory '$WORK'" ;; esac
CONTAINER="browxai-n4-$$-$(date +%s)"
STARTED=0

cleanup() {
  local rc=$?
  trap - EXIT
  if [ "$STARTED" = 1 ]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$WORK"
  exit "$rc"
}
trap cleanup EXIT

# --- 1. artifact invariants (RFC 0026 section 10.2 step 4) ------------------------

note "checking the artifact"
(cd "$RELEASE_DIR" && sha256sum -c "$ART.sha256") || die "the tarball does not match its .sha256"
printf '%s' "$(cut -d' ' -f1 "$RELEASE_DIR/$ART.sha256")" | grep -Eq '^[0-9a-f]{64}$' \
  || die "$ART.sha256 does not start with a lowercase SHA-256"

listing="$WORK/listing.txt"
tar -tvzf "$RELEASE_DIR/$ART" >"$listing"
if grep -q '^l' "$listing"; then die "the tarball holds a symbolic link"; fi
tar -tzf "$RELEASE_DIR/$ART" >"$WORK/names.txt"
if grep -Eq '(^/|(^|/)\.\.(/|$))' "$WORK/names.txt"; then die "the tarball holds an absolute or .. path"; fi

TOP="browxai-${VERSION}-linux-x64"
EXTRACT="$WORK/extract"
mkdir -p "$EXTRACT"
tar -xzf "$RELEASE_DIR/$ART" -C "$EXTRACT" --no-same-owner
[ -x "$EXTRACT/$TOP/bin/browxai" ] || die "bin/browxai is missing or not executable"
[ -x "$EXTRACT/$TOP/node/bin/node" ] || die "node/bin/node is missing or not executable"
native="$(find "$EXTRACT/$TOP/app/node_modules" -type f \( -name '*.node' -o -name '*.so' -o -name '*.so.*' -o -name '*.dylib' \) | head -n 5)"
[ -z "$native" ] || die "native code in node_modules: $native"
bins="$(find "$EXTRACT/$TOP/app/node_modules" -type d -name .bin | head -n 5)"
[ -z "$bins" ] || die ".bin directories in node_modules: $bins"
cmp -s "$RELEASE_DIR/browxai-${VERSION}-linux-x64.sbom.cdx.json" "$EXTRACT/$TOP/sbom.cdx.json" \
  || die "the SBOM asset differs from the one inside the tarball"
note "artifact invariants hold"

# --- 2. the files the container serves --------------------------------------------

mkdir -p "$WORK/release" "$WORK/prev" "$WORK/pki" "$WORK/stamped" "$WORK/stage-in"
cp "$RELEASE_DIR/$ART" "$RELEASE_DIR/$ART.sha256" "$WORK/release/"

# The previous version: the same payload under another top directory and name.
PREV_TOP="browxai-${PREV}-linux-x64"
mv "$EXTRACT/$TOP" "$EXTRACT/$PREV_TOP"
tar -czf "$WORK/prev/$PREV_TOP.tar.gz" -C "$EXTRACT" "$PREV_TOP"
(cd "$WORK/prev" && sha256sum "$PREV_TOP.tar.gz" >"$PREV_TOP.tar.gz.sha256")

# The stamped installer: both digests embedded. The arm64 digest is a stand-in, since
# this job builds x64 only and the x64 machine never reads it.
cp "$RELEASE_DIR/$ART.sha256" "$WORK/stage-in/"
printf '%064d  browxai-%s-linux-arm64.tar.gz\n' 0 "$VERSION" >"$WORK/stage-in/browxai-${VERSION}-linux-arm64.tar.gz.sha256"
"$REPO/scripts/linux/stage-installer.sh" --version "$VERSION" --release-dir "$WORK/stage-in" \
  --installer "$INSTALLER" --out "$WORK/stamped"
(cd "$WORK/stamped" && sha256sum -c install.sh.sha256) || die "install.sh.sha256 does not match the stamped installer"

# A test CA that signs a certificate for github.com. The key never leaves this scratch
# directory and the CA is trusted only through CURL_CA_BUNDLE inside the container.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=browxai installer test CA" \
  -addext "basicConstraints=critical,CA:TRUE" \
  -keyout "$WORK/pki/ca.key" -out "$WORK/pki/ca.pem" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -subj "/CN=github.com" \
  -keyout "$WORK/pki/server.key" -out "$WORK/pki/server.csr" 2>/dev/null
printf 'subjectAltName=DNS:github.com\nbasicConstraints=CA:FALSE\n' >"$WORK/pki/server.ext"
openssl x509 -req -in "$WORK/pki/server.csr" -CA "$WORK/pki/ca.pem" -CAkey "$WORK/pki/ca.key" \
  -CAcreateserial -days 1 -extfile "$WORK/pki/server.ext" -out "$WORK/pki/server.crt" 2>/dev/null
cat "$WORK/pki/server.crt" >"$WORK/pki/server.pem"
rm -f "$WORK/pki/ca.key" "$WORK/pki/server.csr" "$WORK/pki/ca.srl"

# The container's root reads these, and so does its non-root user.
chmod -R a+rX "$WORK"

# --- 3. one named container, removed by that name ---------------------------------

note "starting container $CONTAINER from $IMAGE"
STARTED=1
docker run --name "$CONTAINER" \
  --add-host github.com:127.0.0.1 \
  -v "$WORK:/work:ro" \
  -v "$HERE/linux-installer-container:/harness:ro" \
  -v "$INSTALLER:/opt/installer/install.sh:ro" \
  "$IMAGE" bash /harness/run-in-container.sh --version "$VERSION" --prev-version "$PREV"
note "all container scenarios passed"
