#!/bin/bash
# Runs inside the throwaway container that test/scripts/linux-installer-container.sh
# starts (RFC 0026, slice N4). It makes a no-Node Debian box, serves the release
# files over loopback HTTPS as github.com and runs the unmodified scripts/install.sh
# against them as a non-root user, one scenario after another.
#
#   run-in-container.sh --version X.Y.Z --prev-version X.Y.Z
#
# Mounts: /work (read-only: release/, prev/, pki/, stamped/) and /harness
# (read-only: this directory), plus /opt/installer/install.sh (the real script).
# It removes nothing. The container is thrown away when the run ends.

set -euo pipefail

VERSION="" PREV=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version) VERSION="$2" ;;
    --prev-version) PREV="$2" ;;
    *)
      echo "run-in-container: unknown argument $1" >&2
      exit 2
      ;;
  esac
  shift 2
done
[ -n "$VERSION" ] && [ -n "$PREV" ] || {
  echo "run-in-container: --version and --prev-version are required" >&2
  exit 2
}

INSTALLER=/opt/installer/install.sh
WWW=/srv/www
DL="$WWW/kalebteccom/browxai/releases/download"
SERVER_LOG=/var/log/n4-server.log
GH_LOG=/var/log/n4-gh.log
ART="browxai-${VERSION}-linux-x64.tar.gz"
GH_MODE=pass
GH_ABSENT=0

step() { printf '\n== %s\n' "$1"; }
ok() { printf 'ok   %s\n' "$1"; }
fail() {
  printf 'FAIL %s\n' "$1" >&2
  exit 1
}
check() { # description command...
  local what="$1"
  shift
  if "$@"; then ok "$what"; else fail "$what"; fi
}

# --- a minimal box: curl and python3 (for the loopback server), no Node -------------

step "prepare the container"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends curl python3 >/dev/null
check "no node on PATH" bash -c '! command -v node'
check "no npm on PATH" bash -c '! command -v npm'
check "no sudo on PATH" bash -c '! command -v sudo'
check "the installer is the one in the repository" test -s "$INSTALLER"

useradd --no-create-home --shell /bin/sh --uid 1000 tester
install -d -m 755 /opt/stub/bin
install -m 755 /harness/gh /opt/stub/bin/gh

mkdir -p "$DL/v$VERSION" "$DL/v$PREV"
cp /work/release/* "$DL/v$VERSION/"
cp /work/prev/* "$DL/v$PREV/"
printf 'ok\n' >"$WWW/healthz"
chmod -R a+rX "$WWW"
: >"$SERVER_LOG"
: >"$GH_LOG"
chmod 666 "$GH_LOG"

python3 -I /harness/serve-https.py "$WWW" /work/pki/server.pem /work/pki/server.key "$SERVER_LOG" &
for _ in $(seq 1 50); do
  if curl --silent --fail --cacert /work/pki/ca.pem https://github.com/healthz >/dev/null 2>&1; then break; fi
  sleep 0.2
done
check "loopback HTTPS answers as github.com under the stub CA" \
  curl --silent --fail --cacert /work/pki/ca.pem https://github.com/healthz
check "the system trust store does not accept the stub CA" bash -c \
  '! curl --silent --fail https://github.com/healthz >/dev/null 2>&1'

# --- helpers --------------------------------------------------------------------

fresh_home() { # name -> a new empty home for the tester, with ~/.local/bin on disk
  install -d -m 755 "/home/$1" "/home/$1/.local" "/home/$1/.local/bin"
  chown -R tester:tester "/home/$1"
}

tree_of() { (cd "$1" && find . | LC_ALL=C sort); }
lines() { wc -l <"$1" | tr -d ' '; }

# env_run HOME [extra env] -- command...: the tester, a scrubbed environment, the stub CA.
env_run() {
  local home="$1"
  shift
  local path="$home/.local/bin:/usr/local/bin:/usr/bin:/bin"
  if [ "$GH_ABSENT" = 0 ]; then path="/opt/stub/bin:$path"; fi
  runuser -u tester -- env -i HOME="$home" PATH="$path" LANG=C TERM=dumb \
    CURL_CA_BUNDLE=/work/pki/ca.pem GH_STUB_LOG="$GH_LOG" GH_STUB_VERSION="$VERSION" \
    GH_STUB_MODE="$GH_MODE" "$@"
}

# run_installer HOME script args...: sets RC and OUT.
run_installer() {
  local home="$1" script="$2"
  shift 2
  set +e
  OUT=$(env_run "$home" sh "$script" "$@" 2>&1)
  RC=$?
  set -e
}

installed_nothing() { # home
  [ ! -e "$1/.local/share/browxai/current" ] \
    && [ ! -e "$1/.local/bin/browxai" ] \
    && [ -z "$(ls -A "$1/.local/share/browxai/versions" 2>/dev/null || true)" ]
}

# --- 1. --dry-run changes nothing -------------------------------------------------

step "dry run"
fresh_home dry
before="$(tree_of /home/dry)"
reqs="$(lines "$SERVER_LOG")"
gh_calls="$(lines "$GH_LOG")"
run_installer /home/dry "$INSTALLER" --version "$VERSION" --dry-run
[ "$RC" = 0 ] || {
  printf '%s\n' "$OUT"
  fail "--dry-run exited $RC"
}
ok "--dry-run exits 0"
check "--dry-run creates nothing under HOME" test "$(tree_of /home/dry)" = "$before"
check "--dry-run makes no request" test "$(lines "$SERVER_LOG")" = "$reqs"
check "--dry-run runs no gh" test "$(lines "$GH_LOG")" = "$gh_calls"

# --- 1b. a bare image has no libatomic: the install must refuse, not pretend ------
# The pinned Node is a glibc build that links libatomic.so.1, which minimal Debian
# images do not carry. The installer runs the staged node before it moves current.

step "install without libatomic"
check "the image has no libatomic" bash -c '! ldconfig -p | grep -q "libatomic.so.1"'
fresh_home bare
run_installer /home/bare "$INSTALLER" --version "$VERSION"
[ "$RC" = 1 ] || {
  printf '%s\n' "$OUT"
  fail "install without libatomic exited $RC, expected 1"
}
ok "install without libatomic exits 1"
check "the message names the missing library" bash -c \
  "printf '%s' \"\$1\" | grep -q 'libatomic.so.1'" _ "$OUT"
check "the message names the Debian and Ubuntu package" bash -c \
  "printf '%s' \"\$1\" | grep -q 'libatomic1'" _ "$OUT"
check "the message names the Fedora and RHEL package" bash -c \
  "printf '%s' \"\$1\" | grep -q 'libatomic on Fedora or RHEL'" _ "$OUT"
check "no success line is printed" bash -c \
  "! printf '%s' \"\$1\" | grep -q 'Installed browxai'" _ "$OUT"
check "nothing is left under the install directory" test ! -e /home/bare/.local/share/browxai
check "no command link is made" test ! -e /home/bare/.local/bin/browxai

apt-get install -y -qq --no-install-recommends libatomic1 >/dev/null
check "libatomic is now installed" bash -c 'ldconfig -p | grep -q "libatomic.so.1"'

# --- 2. a clean install, then the installed command -------------------------------

step "clean install"
fresh_home h1
run_installer /home/h1 "$INSTALLER" --version "$VERSION"
[ "$RC" = 0 ] || {
  printf '%s\n' "$OUT"
  fail "install exited $RC"
}
ok "install exits 0"
D=/home/h1/.local/share/browxai
check "the installer's marker exists" test -f "$D/.browxai-managed"
check "current points at the version" test "$(readlink "$D/current")" = "versions/$VERSION"
check "the bundled node is in the version" test -x "$D/versions/$VERSION/node/bin/node"
check "bin/browxai is linked into ~/.local/bin" test -L /home/h1/.local/bin/browxai
check "the tarball and its checksum were fetched" bash -c \
  "grep -q '/v$VERSION/$ART.sha256 200' '$SERVER_LOG' && grep -q '/v$VERSION/$ART 200' '$SERVER_LOG'"
check "gh verified provenance with the pinned repo, workflow and tag" bash -c \
  "grep -Eq '^attestation verify /.+/$ART --repo kalebteccom/browxai --signer-workflow [^ ]+ --source-ref refs/tags/v$VERSION\$' '$GH_LOG'"
check "node is still not on PATH" bash -c '! env -i PATH=/home/h1/.local/bin:/usr/bin:/bin sh -c "command -v node"'

got="$(env_run /home/h1 browxai --version)"
check "browxai --version prints $VERSION on the bundled node" test "$got" = "$VERSION"

set +e
env_run /home/h1 browxai doctor --json >/tmp/doctor.json 2>/tmp/doctor.err
doctor_rc=$?
set -e
# Rows that depend on the box (browsers, the Chromium sandbox) can fail in a bare
# container, so the exit code is recorded and the rows this install owns are asserted.
printf 'doctor exited %s\n' "$doctor_rc"
python3 -I - "$VERSION" <<'PY'
import json, sys
version = sys.argv[1]
rows = {c["name"]: c for c in json.load(open("/tmp/doctor.json"))["checks"]}
want = f"Linux release tarball ({version}). Upgrade by re-running install.sh."
assert rows["runtime"]["detail"] == want, rows["runtime"]
assert rows["runtime"].get("ok") is True and rows["runtime"].get("info") is True, rows["runtime"]
assert "enable" not in rows["runtime"], rows["runtime"]
for name in ("node", "build"):
    assert rows[name]["ok"] is True, rows[name]
PY
ok "doctor --json reports the runtime row as a Linux release tarball, with node and build ok"
[ "$doctor_rc" -le 1 ] || fail "doctor crashed (exit $doctor_rc)"

set +e
rt_out="$(env_run /home/h1 browxai runtime status 2>&1)"
rt_rc=$?
set -e
check "runtime status exits 2" test "$rt_rc" = 2
check "runtime status says to re-run the installer" bash -c \
  "printf '%s' \"\$1\" | grep -q 'Linux release tarball install' && printf '%s' \"\$1\" | grep -q 're-running install.sh'" _ "$rt_out"

# --- 3. a second run changes nothing ----------------------------------------------

step "re-run"
v_before="$(stat -c '%i %Y %n' "$D/versions/$VERSION" "$D/versions/$VERSION/bin/browxai")"
reqs="$(lines "$SERVER_LOG")"
run_installer /home/h1 "$INSTALLER" --version "$VERSION"
[ "$RC" = 0 ] || {
  printf '%s\n' "$OUT"
  fail "re-run exited $RC"
}
check "re-run says it is already installed" bash -c "printf '%s' \"\$1\" | grep -q 'is already installed'" _ "$OUT"
check "re-run leaves versions/ untouched" \
  test "$(stat -c '%i %Y %n' "$D/versions/$VERSION" "$D/versions/$VERSION/bin/browxai")" = "$v_before"
check "re-run downloads nothing" test "$(lines "$SERVER_LOG")" = "$reqs"
check "re-run keeps one version directory" test "$(ls "$D/versions")" = "$VERSION"

# --- 4. an upgrade from the previous version --------------------------------------

step "upgrade from $PREV"
fresh_home h2
D2=/home/h2/.local/share/browxai
run_installer /home/h2 "$INSTALLER" --version "$PREV"
[ "$RC" = 0 ] || {
  printf '%s\n' "$OUT"
  fail "install of $PREV exited $RC"
}
check "the old version is current" test "$(readlink "$D2/current")" = "versions/$PREV"
run_installer /home/h2 "$INSTALLER" --version "$VERSION"
[ "$RC" = 0 ] || {
  printf '%s\n' "$OUT"
  fail "upgrade exited $RC"
}
check "current moved to the new version" test "$(readlink "$D2/current")" = "versions/$VERSION"
check "the old version directory is gone" test ! -e "$D2/versions/$PREV"
check "only the new version is kept" test "$(ls "$D2/versions")" = "$VERSION"
check "the command link still resolves" test -x /home/h2/.local/bin/browxai

# --- 5. one corrupted byte stops the install --------------------------------------

step "corrupted tarball"
fresh_home h3
cp "$DL/v$VERSION/$ART" /tmp/good.tar.gz
byte="$(dd if="$DL/v$VERSION/$ART" bs=1 skip=1000 count=1 2>/dev/null | od -An -tu1 | tr -d ' \n')"
# shellcheck disable=SC2059 # the format is an octal escape built from a number
printf "\\$(printf '%03o' $(((byte + 1) % 256)))" | dd of="$DL/v$VERSION/$ART" bs=1 seek=1000 conv=notrunc 2>/dev/null
run_installer /home/h3 "$INSTALLER" --version "$VERSION"
cp /tmp/good.tar.gz "$DL/v$VERSION/$ART"
check "a corrupted tarball fails the install" test "$RC" != 0
check "a corrupted tarball installs nothing" installed_nothing /home/h3

# --- 6. failed provenance stops the install ---------------------------------------

step "failed provenance"
fresh_home h4
GH_MODE=fail
run_installer /home/h4 "$INSTALLER" --version "$VERSION"
GH_MODE=pass
check "a failing gh fails the install" test "$RC" != 0
check "a failing gh installs nothing" installed_nothing /home/h4

# --- 7. no gh: SHA-256 only, with a warning ---------------------------------------

step "no gh on PATH"
fresh_home h5
GH_ABSENT=1
run_installer /home/h5 "$INSTALLER" --version "$VERSION"
GH_ABSENT=0
[ "$RC" = 0 ] || {
  printf '%s\n' "$OUT"
  fail "install without gh exited $RC"
}
check "the install works without gh" test -x /home/h5/.local/share/browxai/versions/"$VERSION"/bin/browxai
check "the installer says provenance was not checked" bash -c \
  "printf '%s' \"\$1\" | grep -q 'Provenance not checked'" _ "$OUT"

# --- 8. the stamped installer pins its own digest ---------------------------------

step "stamped installer"
fresh_home h6
reqs="$(lines "$SERVER_LOG")"
run_installer /home/h6 /work/stamped/install.sh
[ "$RC" = 0 ] || {
  printf '%s\n' "$OUT"
  fail "the stamped installer exited $RC"
}
check "the stamped installer installs $VERSION with no --version" \
  test "$(readlink /home/h6/.local/share/browxai/current)" = "versions/$VERSION"
check "the stamped installer fetches no .sha256" bash -c \
  "! tail -n +$((reqs + 1)) '$SERVER_LOG' | grep -q '\\.sha256'"

printf '\nall scenarios passed\n'
