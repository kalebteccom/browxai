#!/usr/bin/env bash
# Checks the --signer-workflow value in scripts/install.sh (RFC 0026, slice N4).
#
#   check-signer-workflow.sh [--installer FILE] [--skip-gh]
#
# `gh attestation verify --help` documents --signer-workflow as
# [host/]<owner>/<repo>/<path>/<to>/<workflow>, with no URL scheme. This script
# reads ATTESTATION_WORKFLOW from the installer and fails unless it has that shape,
# names the installer's own ATTESTATION_REPO and points at a workflow file in this
# checkout. Unless --skip-gh is given it also runs the real `gh attestation verify
# --help` (no sign-in needed) and fails if gh no longer documents the flag in that
# form, which is how a change in gh's syntax shows up before a release.

set -euo pipefail
export LC_ALL=C

HERE="$(cd -P -- "$(dirname -- "$0")" && pwd -P)"
REPO="$(cd -P -- "$HERE/../.." && pwd -P)"

die() {
  printf 'check-signer-workflow: %s\n' "$1" >&2
  exit 1
}

INSTALLER="$REPO/scripts/install.sh" SKIP_GH=0
while [ $# -gt 0 ]; do
  case "$1" in
    --installer)
      [ $# -ge 2 ] || die "--installer needs a value"
      INSTALLER="$2"
      shift 2
      ;;
    --skip-gh)
      SKIP_GH=1
      shift
      ;;
    *) die "unknown argument: $1" ;;
  esac
done
[ -f "$INSTALLER" ] || die "no installer at $INSTALLER"

value_of() { # NAME -> the one double-quoted value of NAME="..." in the installer
  local n
  n="$(grep -Ec "^$1=\"[^\"]*\"\$" "$INSTALLER" || true)"
  [ "$n" = 1 ] || die "expected exactly one $1=\"...\" line in $INSTALLER, found $n"
  sed -n "s/^$1=\"\\([^\"]*\\)\"\$/\\1/p" "$INSTALLER"
}

workflow="$(value_of ATTESTATION_WORKFLOW)"
repo="$(value_of ATTESTATION_REPO)"

case "$workflow" in
  *://*) die "ATTESTATION_WORKFLOW carries a URL scheme: $workflow. gh wants [host/]<owner>/<repo>/<path>." ;;
esac
printf '%s\n' "$workflow" | grep -Eq '^([A-Za-z0-9.-]+\.[A-Za-z]+/)?[A-Za-z0-9._-]+/[A-Za-z0-9._-]+/[A-Za-z0-9._/-]+\.ya?ml$' \
  || die "ATTESTATION_WORKFLOW is not [host/]<owner>/<repo>/<path>/<to>/<workflow>: $workflow"

# Drop an optional host, then the repository, and what is left is the workflow path.
rest="$workflow"
case "${rest%%/*}" in
  *.*) rest="${rest#*/}" ;;
esac
case "$rest" in
  "$repo"/*) ;;
  *) die "ATTESTATION_WORKFLOW ($workflow) is not in ATTESTATION_REPO ($repo)" ;;
esac
path="${rest#"$repo"/}"
[ -f "$REPO/$path" ] || die "ATTESTATION_WORKFLOW points at $path, which this checkout does not have"
printf 'check-signer-workflow: %s is a valid --signer-workflow value for %s\n' "$workflow" "$repo"

if [ "$SKIP_GH" = 1 ]; then
  exit 0
fi
command -v gh >/dev/null 2>&1 || die "gh is not installed, so its --signer-workflow syntax cannot be checked (use --skip-gh to skip)"
help="$(gh attestation verify --help)"
printf '%s\n' "$help" | grep -q -- '--signer-workflow' || die "gh attestation verify no longer has --signer-workflow"
printf '%s\n' "$help" | grep -q -- '--source-ref' || die "gh attestation verify no longer has --source-ref"
printf '%s\n' "$help" | grep -q -F '[host/]<owner>/<repo>/<path>/<to>/<workflow>' \
  || die "gh documents --signer-workflow in a form this script does not know. Re-check scripts/install.sh against: gh attestation verify --help"
printf 'check-signer-workflow: gh documents --signer-workflow as [host/]<owner>/<repo>/<path>/<to>/<workflow>\n'
