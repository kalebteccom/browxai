#!/usr/bin/env bash
# Gives the Woodpecker unit steps (.woodpecker/tests.yml) the host the release build has on
# GitHub's ubuntu-24.04: a non-root user, shellcheck 0.9.0 and gh in /usr/bin. Tests that skip
# as root or when shellcheck is missing would otherwise run for the first time on a release tag.
#
#   ci-unit-suite.sh own           after `pnpm install`: give the workspace to the `node` user
#   ci-unit-suite.sh tools         install the pinned shellcheck and gh into /usr/bin
#   ci-unit-suite.sh run <cmd...>  run the command as `node`, refusing if a tool is missing
#
# Runs as root inside a throwaway node:*-bookworm container, never on a developer machine.
# SECURITY: each release asset is cached on the host (/tools), its sha256 is checked on every
# run and the binary is unpacked fresh from the verified file; a mismatch fails the step.
set -euo pipefail

TEST_USER=node
TOOLS_DIR="${CI_TOOLS_DIR:-/tools}"
SHELLCHECK_VERSION=0.9.0
SHELLCHECK_SHA256=700324c6dd0ebea0117591c6cc9d7350d9c7c5c287acbad7630fa17b1d4d9e2f
GH_VERSION=2.108.0
GH_SHA256=09e70fd99387e52be0194131aafbac111d3404970ccc0a936f77654bba5f691e

die() {
  echo "ci-unit-suite: $*" >&2
  exit 1
}

[ "$(id -u)" -eq 0 ] || die "must start as root, it drops to $TEST_USER itself"
[ -n "${CI:-}" ] || die "only for the CI container (CI is not set)"

# install_tool <name> <version> <url> <sha256> <path of the binary inside the archive>
install_tool() {
  local name="$1" version="$2" url="$3" sha="$4" member="$5"
  local dir="$TOOLS_DIR/$name-$version"
  local asset="$dir/${url##*/}"
  mkdir -p "$dir"
  if [ ! -f "$asset" ]; then
    # Two steps can get here at once: each downloads to its own file, the rename is atomic.
    local part
    part="$(mktemp "$asset.XXXXXX")"
    if ! curl --fail --silent --show-error --location --retry 3 --output "$part" "$url"; then
      rm -f "$part"
      die "cannot download $url"
    fi
    mv "$part" "$asset"
  fi
  # Verify and unpack a private copy, so the bytes checked are the bytes installed.
  local work
  work="$(mktemp -d)"
  cp "$asset" "$work/asset"
  echo "$sha  $work/asset" | sha256sum --check --strict --quiet ||
    die "sha256 of $asset does not match the pinned value, refusing to use it"
  tar -xf "$work/asset" -C "$work" "$member"
  install -o root -g root -m 0755 "$work/$member" "/usr/bin/$name"
  rm -rf "$work"
}

case "${1:-}" in
  own)
    # Files under node_modules keep their owner: the tests only need to create entries there
    # (vitest's cache, test sandboxes), and the package files are shared, read-only input.
    find . \( -path '*/node_modules/*' ! -type d \) -o -exec chown -h "$TEST_USER:$TEST_USER" {} +
    ;;
  tools)
    [ "$(uname -m)" = x86_64 ] || die "the pinned tools are x86_64 builds, this host is $(uname -m)"
    install_tool shellcheck "$SHELLCHECK_VERSION" \
      "https://github.com/koalaman/shellcheck/releases/download/v$SHELLCHECK_VERSION/shellcheck-v$SHELLCHECK_VERSION.linux.x86_64.tar.xz" \
      "$SHELLCHECK_SHA256" "shellcheck-v$SHELLCHECK_VERSION/shellcheck"
    install_tool gh "$GH_VERSION" \
      "https://github.com/cli/cli/releases/download/v$GH_VERSION/gh_${GH_VERSION}_linux_amd64.tar.gz" \
      "$GH_SHA256" "gh_${GH_VERSION}_linux_amd64/bin/gh"
    ;;
  run)
    shift
    [ "$#" -gt 0 ] || die "run needs a command"
    /usr/bin/shellcheck --version | grep -Fqx "version: $SHELLCHECK_VERSION" ||
      die "shellcheck $SHELLCHECK_VERSION is not installed, run the tools command first"
    /usr/bin/gh --version | grep -Fq "gh version $GH_VERSION " ||
      die "gh $GH_VERSION is not installed, run the tools command first"
    # Woodpecker makes the directories above the checkout writable by everyone. install.sh refuses
    # to install below such a directory, and on the release runner they are not.
    dir="$PWD"
    while [ "$dir" != / ]; do
      [ -k "$dir" ] || chmod go-w "$dir"
      dir="$(dirname "$dir")"
    done
    TEST_HOME="$(getent passwd "$TEST_USER" | cut -d: -f6)"
    echo "ci-unit-suite: running as $TEST_USER (uid $(id -u "$TEST_USER")) with shellcheck $SHELLCHECK_VERSION and gh $GH_VERSION"
    exec setpriv --reuid="$TEST_USER" --regid="$TEST_USER" --init-groups \
      env HOME="$TEST_HOME" USER="$TEST_USER" LOGNAME="$TEST_USER" "$@"
    ;;
  *)
    die "usage: ci-unit-suite.sh own | tools | run <command...>"
    ;;
esac
