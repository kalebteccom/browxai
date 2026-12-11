#!/usr/bin/env bash
# Release smoke test for the reference container deployment (roadmap item 8).
#
#   reference-deployment-smoke.sh --version X.Y.Z
#
# Builds deploy/Dockerfile at the published npm version X.Y.Z, then runs one
# container from that image with the settings deploy/compose.yaml uses (non-root
# user, read-only root filesystem, no capabilities, tmpfs scratch). Inside it
# checks `browxai --version`, `browxai doctor --json` (the runtime and node rows
# must be ok, every other row is informational), and an open_session, navigate and
# snapshot on a static page that the container serves to itself. See
# test/scripts/reference-deployment-smoke/run-in-container.sh.
#
# Run it after a release, once the registry serves the version (about 8 minutes
# after the publish). It needs docker, curl and network access to the npm registry
# and the image registry. It reads no secret.
#
# Container hygiene: it starts exactly one container with a unique name and removes
# only that name. It never lists, prunes or matches containers, images or volumes.
# The image it builds stays in the local cache under its own tag.

set -euo pipefail
export LC_ALL=C

HERE="$(cd -P -- "$(dirname -- "$0")" && pwd -P)"
REPO="$(cd -P -- "$HERE/../.." && pwd -P)"

die() {
  printf 'reference-deployment-smoke: %s\n' "$1" >&2
  exit 1
}
note() { printf 'reference-deployment-smoke: %s\n' "$1"; }

VERSION=""
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || die "$1 needs a value"
  case "$1" in
    --version) VERSION="$2" ;;
    *) die "unknown argument: $1" ;;
  esac
  shift 2
done
[ -n "$VERSION" ] || die "usage: reference-deployment-smoke.sh --version X.Y.Z"
printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "version '$VERSION' is not X.Y.Z"
command -v docker >/dev/null 2>&1 || die "docker is not installed"
command -v curl >/dev/null 2>&1 || die "curl is not installed"
[ -f "$REPO/deploy/Dockerfile" ] || die "no deploy/Dockerfile in $REPO"

WORK="$(mktemp -d)"
case "$WORK" in /*/?*) ;; *) die "unexpected scratch directory '$WORK'" ;; esac
IMAGE="browxai-reference-smoke:$VERSION"
CONTAINER="browxai-ref-smoke-$$-$(date +%s)"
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

# --- 1. the version is published, and the image matches its Playwright pin ---------

note "checking that browxai@$VERSION is on the npm registry"
curl -fsS --max-time 30 "https://registry.npmjs.org/browxai/$VERSION" -o "$WORK/registry.json" \
  || die "browxai@$VERSION is not served by the registry yet. It takes about 8 minutes after a release."

want="$(sed -n 's/.*"playwright-core":"\([0-9][0-9.]*\)".*/\1/p' "$WORK/registry.json" | head -n 1)"
[ -n "$want" ] || die "browxai@$VERSION lists no playwright-core dependency"
have="$(sed -n 's#^FROM mcr\.microsoft\.com/playwright:v\([0-9][0-9.]*\)-noble@sha256:[0-9a-f]\{64\}$#\1#p' "$REPO/deploy/Dockerfile")"
[ -n "$have" ] || die "deploy/Dockerfile has no pinned mcr.microsoft.com/playwright FROM line"
[ "$have" = "$want" ] \
  || die "browxai@$VERSION needs playwright-core $want but deploy/Dockerfile is on Playwright $have. Change its tag and digest together."
note "playwright-core $want matches the image tag"

# --- 2. the compose file parses with this version ----------------------------------

if docker compose version >/dev/null 2>&1; then
  note "checking deploy/compose.yaml"
  BROWXAI_VERSION="$VERSION" docker compose -f "$REPO/deploy/compose.yaml" config --quiet \
    || die "deploy/compose.yaml does not parse with BROWXAI_VERSION=$VERSION"
else
  note "the docker compose plugin is missing, so deploy/compose.yaml is not parsed"
fi

# --- 3. build the image from the published package ---------------------------------

note "building $IMAGE"
docker build --build-arg "BROWXAI_VERSION=$VERSION" -t "$IMAGE" "$REPO/deploy" \
  || die "the image did not build"

# --- 4. one named container, removed by that name ----------------------------------

# The same settings as deploy/compose.yaml. The workspace is a tmpfs here because the
# container is thrown away, and the harness is mounted read-only into the home directory
# so `import "browxai"` resolves.
note "starting container $CONTAINER from $IMAGE"
STARTED=1
if ! docker run --name "$CONTAINER" \
  --init \
  --user pwuser \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --tmpfs /tmp:size=512m,mode=1777 \
  --tmpfs /workspace:size=256m,mode=1777 \
  -e HOME=/tmp \
  -e BROWX_CAPABILITIES=read,navigation,action,human \
  -e BROWX_CHROMIUM_SANDBOX=off \
  -v "$HERE/reference-deployment-smoke:/home/pwuser/harness:ro" \
  --entrypoint bash \
  "$IMAGE" /home/pwuser/harness/run-in-container.sh "$VERSION"; then
  die "a check failed inside the container, see the lines above"
fi
note "the reference deployment works for browxai $VERSION"
