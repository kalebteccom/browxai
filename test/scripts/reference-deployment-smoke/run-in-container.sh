#!/bin/bash
# Runs inside the one container that test/scripts/reference-deployment-smoke.sh
# starts from the reference image. The container is read only, has no capabilities
# and runs as the image's non-root user, the same as deploy/compose.yaml.
#
#   run-in-container.sh X.Y.Z
#
# This directory is mounted read-only at /home/pwuser/harness. It removes nothing:
# the container is thrown away when the run ends.

set -euo pipefail

VERSION="${1:-}"
[ -n "$VERSION" ] || {
  echo "run-in-container: usage: run-in-container.sh X.Y.Z" >&2
  exit 2
}
HARNESS="$(cd -P -- "$(dirname -- "$0")" && pwd -P)"

step() { printf '\n== %s\n' "$1"; }
ok() { printf 'ok   %s\n' "$1"; }
fail() {
  printf 'FAIL %s\n' "$1" >&2
  exit 1
}

step "the container is set up as deploy/compose.yaml says"
[ "$(id -u)" != 0 ] || fail "the container runs as root"
ok "non-root user (uid $(id -u))"
if touch /smoke-write-test 2>/dev/null; then fail "the root filesystem is writable"; fi
ok "the root filesystem is not writable"
if grep -Eq '^CapEff:[[:space:]]+0+$' /proc/self/status; then
  ok "no effective capabilities"
else
  fail "the process holds capabilities: $(grep '^CapEff:' /proc/self/status)"
fi
[ -w /tmp ] || fail "/tmp is not writable"
ok "/tmp scratch is writable"

step "browxai --version"
reported="$(browxai --version)" || fail "browxai --version exited non-zero"
[ "$reported" = "$VERSION" ] || fail "browxai --version printed '$reported', expected '$VERSION'"
ok "browxai --version prints $VERSION"

step "browxai doctor --json"
# doctor exits 1 when any row fails, and a row for a browser or the sandbox can fail
# in a locked-down container. Its exit code is recorded and the required rows decide.
doctor_rc=0
browxai doctor --json >/tmp/doctor.json || doctor_rc=$?
printf 'doctor exit code: %s\n' "$doctor_rc"
node "$HARNESS/check-doctor.mjs" /tmp/doctor.json "$VERSION" \
  || fail "the doctor output is not what the reference image needs"
ok "doctor has the runtime and node rows, both ok"

step "a session on a page served inside the container, then a snapshot"
node "$HARNESS/snapshot-page.mjs" || fail "the session or the snapshot failed"
ok "open_session, navigate and snapshot"

printf '\nall checks passed for browxai %s\n' "$VERSION"
