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
umask 077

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
# A bash test, not grep: grep checks line by line, so a value with a newline in it
# could pass. `$` here matches only at the end of the whole value.
[[ $VERSION =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "version '$VERSION' is not X.Y.Z"
command -v docker >/dev/null 2>&1 || die "docker is not installed"
command -v curl >/dev/null 2>&1 || die "curl is not installed"
command -v node >/dev/null 2>&1 || die "node is not installed (it reads the registry JSON)"
[ -f "$REPO/deploy/Dockerfile" ] || die "no deploy/Dockerfile in $REPO"

WORK="$(mktemp -d)"
case "$WORK" in /*/?*) ;; *) die "unexpected scratch directory '$WORK'" ;; esac
IMAGE="browxai-reference-smoke:$VERSION"
CONTAINER="browxai-ref-smoke-$$-$(date +%s)"
STARTED=0

cleanup() {
  local rc=$?
  trap - EXIT INT TERM
  if [ "$STARTED" = 1 ]; then
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  rm -rf -- "$WORK"
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# --- 1. the version is published, and the image matches its Playwright pin ---------

note "checking that browxai@$VERSION is on the npm registry"
curl -fsS --proto '=https' --tlsv1.2 --connect-timeout 10 --max-time 30 "https://registry.npmjs.org/browxai/$VERSION" -o "$WORK/registry.json" \
  || die "browxai@$VERSION is not served by the registry yet. It takes about 8 minutes after a release."

# The pin is read from the parsed JSON, looking in dependencies, then devDependencies,
# then peerDependencies, and the first field that names playwright-core wins. The
# output is "<field> <version>".
found="$(node -e '
const doc = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
  const value = doc !== null && typeof doc === "object" ? doc[field]?.["playwright-core"] : undefined;
  if (typeof value === "string") {
    process.stdout.write(field + " " + value);
    process.exit(0);
  }
}
process.exit(1);
' "$WORK/registry.json")" || die "browxai@$VERSION lists no playwright-core in dependencies, devDependencies or peerDependencies"
field="${found%% *}"
want="${found#* }"
[[ $want =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] \
  || die "browxai@$VERSION lists playwright-core '$want' in $field, which is not an exact version"
note "playwright-core $want comes from $field"
have="$(sed -n 's#^FROM mcr\.microsoft\.com/playwright:v\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)-noble@sha256:[0-9a-f]\{64\}$#\1#p' "$REPO/deploy/Dockerfile")"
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
# so `import "browxai"` resolves. The one difference the other way is `--network none`:
# the page is served on loopback inside the container, so the run needs no network.
note "starting container $CONTAINER from $IMAGE"
STARTED=1
if ! docker run --name "$CONTAINER" \
  --network none \
  --init \
  --user pwuser \
  --read-only \
  --cap-drop ALL \
  --security-opt no-new-privileges:true \
  --pids-limit 512 \
  --cpus 2 \
  --memory 2g \
  --memory-swap 2g \
  --shm-size 1g \
  --ulimit core=0 \
  --tmpfs /tmp:noexec,nosuid,nodev,size=512m,mode=1777 \
  --tmpfs /workspace:noexec,nosuid,nodev,size=256m,mode=1777 \
  -e HOME=/tmp \
  -e BROWX_CAPABILITIES=read,navigation,action,human \
  -e BROWX_CHROMIUM_SANDBOX=off \
  -v "$HERE/reference-deployment-smoke:/home/pwuser/harness:ro" \
  --entrypoint bash \
  "$IMAGE" /home/pwuser/harness/run-in-container.sh "$VERSION"; then
  die "a check failed inside the container, see the lines above"
fi
note "the reference deployment works for browxai $VERSION"
