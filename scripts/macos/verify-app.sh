#!/usr/bin/env bash
# Check a signed browxai macOS app and print what a person needs to read: the
# signature chain, the hardened runtime flag, Gatekeeper's verdict, the stapled
# notary ticket, the designated requirement and the entitlements. Runs on a Mac,
# by the owner. See docs/rfcs/0012-signed-macos-app.md.
#
#   scripts/macos/verify-app.sh <path/to/App.app>
#
# Optional environment
#   BROWXAI_EXPECT_TEAM_ID     fail unless every signed file carries this Team ID.
#   BROWXAI_EXPECT_BUNDLE_ID   fail unless the app's identifier is this.
#   BROWXAI_DR_BASELINE        a file that holds the designated requirement of an
#                              earlier build. If the file exists, the new requirement
#                              must match it exactly. If it does not, it is created.
#                              This is the check that a TCC grant survives an upgrade.
#   BROWXAI_HELPER_DR_BASELINE the same check for the nested desktop helper
#                              (Browxai Desktop Helper.app), which holds the
#                              Accessibility and Screen Recording grants. If the file
#                              exists, the helper's requirement must match it exactly.
#                              If it does not, it is created.
#   BROWXAI_CLOUD_HELPER_SHA256
#                              when set, the bundled helper's recorded source digest
#                              must equal it.
#
# The certificate's organization name is masked in everything this script prints,
# including Gatekeeper's `origin=` line. Nothing here prints a key, a password or a
# notary credential, because none is read.
#
# The entitlement rules are enforced and reported (RFC 0012, D6): the bundled
# node binary may carry the allow-jit key and no other. Every other Mach-O file must
# carry none.
#
# Exit status: 0 when every check passed, 1 otherwise. Every check runs, so one run
# lists everything that is wrong.

set -uo pipefail

# The one path that holds the bundled node binary. Keep it equal to NODE_REL in
# release-app.sh.
NODE_REL="Contents/Resources/node/bin/node"
JIT_KEY="com.apple.security.cs.allow-jit"
# Keep equal to HELPER_ID in release-app.sh.
HELPER_ID="${BROWXAI_CLOUD_HELPER_IDENTIFIER:-com.kalebtec.browxai-cloud}"
case "$HELPER_ID" in
  *$'\n'*)
    echo "verify-app: BROWXAI_CLOUD_HELPER_IDENTIFIER must not contain a newline" >&2
    exit 1
    ;;
esac
if ! LC_ALL=C printf '%s' "$HELPER_ID" | LC_ALL=C grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'; then
  echo "verify-app: BROWXAI_CLOUD_HELPER_IDENTIFIER contains invalid characters" >&2
  exit 1
fi
# Keep equal to DESKTOP_HELPER_* in build-app.sh and release-app.sh.
DESKTOP_HELPER_ID="com.kalebtec.browxai.desktop-helper"
DESKTOP_HELPER_APP_REL="Contents/Library/LoginItems/Browxai Desktop Helper.app"
DESKTOP_HELPER_BIN_REL="$DESKTOP_HELPER_APP_REL/Contents/MacOS/browxai-desktop-helper"
DESKTOP_HELPER_PLIST_REL="Contents/Library/LaunchAgents/$DESKTOP_HELPER_ID.plist"

failures=0
fail() {
  printf 'FAIL: %s\n' "$1" >&2
  failures=$((failures + 1))
}
ok() { printf 'ok:   %s\n' "$1"; }
step() { printf '\n==> %s\n' "$1"; }

# Hide the organization name that sits in a certificate name: codesign's
# `Authority=` line and Gatekeeper's `origin=` line both carry it.
mask() {
  sed -E 's/(Developer ID (Application|Installer): ).*( \([A-Z0-9]{10}\))/\1<ORG_NAME>\3/'
}

run_with_timeout() {
  local secs="$1"
  shift
  perl -e 'alarm shift; exec @ARGV or exit 127' "$secs" "$@"
}

# The architectures of one Mach-O file, sorted and space separated.
archs_of() {
  local out
  out="$(lipo -archs "$1" 2>/dev/null)" || return 1
  [ -n "$out" ] || return 1
  printf '%s\n' "$out" | tr ' ' '\n' | sort | tr '\n' ' ' | sed 's/ $//'
}

# The top-level entitlement keys of one file (optionally for one Mach-O slice),
# one per line. Empty when it has none. Fails non-zero if codesign cannot read the
# file, or if raw XML is present but cannot be parsed by plutil.
entitlement_keys() {
  local f="$1"
  local arch="${2:-}"
  local xml parsed
  if [ -n "$arch" ]; then
    xml="$(codesign -d --arch="$arch" --entitlements - --xml "$f" 2>/dev/null)" || return 1
  else
    xml="$(codesign -d --entitlements - --xml "$f" 2>/dev/null)" || return 1
  fi
  [ -n "$xml" ] || return 0
  parsed="$(printf '%s' "$xml" | plutil -p - 2>/dev/null)" || return 1
  printf '%s\n' "$parsed" | sed -n 's/^  "\(.*\)" => .*/\1/p'
}

# Check that a designated requirement names an identifier literally, pins the
# expected Team ID (subject.OU) when known, and does not pin a cdhash.
check_dr_stability() {
  local label="$1"
  local dr="$2"
  local expected_id="$3"
  local expected_team="$4"
  if printf '%s\n' "$dr" | grep -Fq -- "identifier \"$expected_id\""; then
    ok "$label requirement names the bundle id"
  else
    fail "$label requirement does not name the bundle id '$expected_id'"
  fi
  if printf '%s\n' "$dr" | grep -q 'certificate leaf\[subject.OU\] = '; then
    if [ -n "$expected_team" ] && [ "$expected_team" != "not set" ]; then
      if printf '%s\n' "$dr" | grep -Eq "certificate leaf\[subject\.OU\] = \"?${expected_team}\"?([^0-9A-Za-z]|$)"; then
        ok "$label requirement names team $expected_team"
      else
        fail "$label requirement subject.OU does not match team '$expected_team'"
      fi
    else
      ok "$label requirement names a team"
    fi
  else
    fail "$label requirement does not name a team (an ad-hoc signature pins a code hash instead, and a TCC grant does not survive the next build)"
  fi
  if printf '%s\n' "$dr" | grep -q 'cdhash'; then
    fail "$label requirement pins a cdhash"
  fi
}

[ "$(uname -s)" = "Darwin" ] || {
  echo "verify-app: this runs on macOS only" >&2
  exit 1
}
[ $# -eq 1 ] || {
  echo "usage: $0 <App.app>" >&2
  exit 1
}
APP="${1%/}"
[ -d "$APP" ] || {
  echo "verify-app: $APP is not a directory" >&2
  exit 1
}
for tool in codesign spctl plutil file lipo perl; do
  command -v "$tool" >/dev/null 2>&1 || {
    echo "verify-app: $tool not found on PATH" >&2
    exit 1
  }
done

INFO="$APP/Contents/Info.plist"
BUNDLE_ID="$(plutil -extract CFBundleIdentifier raw -o - "$INFO" 2>/dev/null || true)"
EXEC_NAME="$(plutil -extract CFBundleExecutable raw -o - "$INFO" 2>/dev/null || true)"
VERSION="$(plutil -extract CFBundleShortVersionString raw -o - "$INFO" 2>/dev/null || true)"
MAIN="$APP/Contents/MacOS/$EXEC_NAME"
[ -n "$BUNDLE_ID" ] && [ -n "$EXEC_NAME" ] && [ -f "$MAIN" ] || {
  echo "verify-app: Info.plist or the main executable is missing" >&2
  exit 1
}
NODE_BIN="$APP/$NODE_REL"
printf 'bundle id: %s\nversion:   %s\n' "$BUNDLE_ID" "$VERSION"

step "Architectures"
MAIN_ARCHS="$(archs_of "$MAIN" || true)"
if [ -z "$MAIN_ARCHS" ]; then
  fail "lipo cannot read the main executable's architectures"
else
  printf 'architectures: %s\n' "$MAIN_ARCHS"
  ok "launcher architectures: $MAIN_ARCHS"
  if [ -f "$NODE_BIN" ]; then
    node_archs="$(archs_of "$NODE_BIN" || true)"
    if [ "$node_archs" = "$MAIN_ARCHS" ]; then
      ok "bundled node architectures match launcher ($node_archs)"
    else
      fail "bundled node architectures '${node_archs:-<unreadable>}' differ from launcher '$MAIN_ARCHS'"
    fi
  fi
  if [ -f "$APP/$DESKTOP_HELPER_BIN_REL" ]; then
    dh_archs="$(archs_of "$APP/$DESKTOP_HELPER_BIN_REL" || true)"
    if [ "$dh_archs" = "$MAIN_ARCHS" ]; then
      ok "desktop helper architectures match launcher ($dh_archs)"
    else
      fail "desktop helper architectures '${dh_archs:-<unreadable>}' differ from launcher '$MAIN_ARCHS'"
    fi
  fi
fi

ICON_NAME="$(plutil -extract CFBundleIconFile raw -o - "$INFO" 2>/dev/null || true)"
if [ -n "$ICON_NAME" ]; then
  ICON_FILE="$APP/Contents/Resources/${ICON_NAME%.icns}.icns"
  if [ -f "$ICON_FILE" ] && [ ! -L "$ICON_FILE" ]; then
    ok "app icon present (Contents/Resources/${ICON_NAME%.icns}.icns)"
  else
    fail "Info.plist names icon '$ICON_NAME' but Contents/Resources/${ICON_NAME%.icns}.icns is missing"
  fi
fi

step "Signature, deep and strict"
if out="$(codesign --verify --deep --strict --verbose=2 "$APP" 2>&1)"; then
  ok "codesign --verify --deep --strict"
else
  printf '%s\n' "$out" | mask >&2
  fail "codesign verification failed"
fi

step "Signature details"
details="$(codesign -dv --verbose=4 "$APP" 2>&1)" || details=""
printf '%s\n' "$details" | mask | grep -E '^(Identifier|Format|CodeDirectory|Authority|Timestamp|TeamIdentifier|Sealed Resources|Runtime Version)' || true
printf '%s\n' "$details" | grep -q 'flags=.*runtime' && ok "hardened runtime flag is set" || fail "hardened runtime flag is missing on the app"
printf '%s\n' "$details" | grep -q '^Timestamp=' && ok "secure timestamp present" || fail "no secure timestamp on the app"
printf '%s\n' "$details" | grep -q '^Authority=Developer ID Application:' && ok "signed by a Developer ID Application certificate" || fail "not signed by a Developer ID Application certificate"
team="$(printf '%s\n' "$details" | sed -n 's/^TeamIdentifier=//p' | head -n 1)"
ident="$(printf '%s\n' "$details" | sed -n 's/^Identifier=//p' | head -n 1)"
[ -n "$team" ] && [ "$team" != "not set" ] && ok "team id: $team" || fail "no team id (an ad-hoc signature has none)"
[ "$ident" = "$BUNDLE_ID" ] && ok "signing identifier equals the bundle id" || fail "signing identifier '$ident' differs from the bundle id '$BUNDLE_ID'"
[ -z "${BROWXAI_EXPECT_TEAM_ID:-}" ] || { [ "$team" = "$BROWXAI_EXPECT_TEAM_ID" ] && ok "team id equals BROWXAI_EXPECT_TEAM_ID" || fail "team id '$team' is not BROWXAI_EXPECT_TEAM_ID"; }
[ -z "${BROWXAI_EXPECT_BUNDLE_ID:-}" ] || { [ "$BUNDLE_ID" = "$BROWXAI_EXPECT_BUNDLE_ID" ] && ok "bundle id equals BROWXAI_EXPECT_BUNDLE_ID" || fail "bundle id '$BUNDLE_ID' is not BROWXAI_EXPECT_BUNDLE_ID"; }

step "Every Mach-O file: signed, hardened, same team"
checked=0
while IFS= read -r f; do
  file -b "$f" | grep -q 'Mach-O' || continue
  checked=$((checked + 1))
  rel="${f#"$APP"/}"
  f_archs="$(archs_of "$f" || true)"
  if [ -z "$f_archs" ]; then
    fail "$rel: lipo cannot read architectures"
    continue
  fi
  for arch in $f_archs; do
    d="$(codesign -dv --arch="$arch" --verbose=4 "$f" 2>&1)" || {
      fail "$rel ($arch): not signed"
      continue
    }
    printf '%s\n' "$d" | grep -q 'flags=.*runtime' || fail "$rel ($arch): hardened runtime flag missing"
    printf '%s\n' "$d" | grep -q '^Timestamp=' || fail "$rel ($arch): no secure timestamp"
    t="$(printf '%s\n' "$d" | sed -n 's/^TeamIdentifier=//p' | head -n 1)"
    [ -n "$t" ] && [ "$t" != "not set" ] && [ "$t" = "$team" ] || fail "$rel ($arch): team '${t:-<empty>}' differs from the app's '${team:-<empty>}'"
  done
  codesign --verify --strict "$f" >/dev/null 2>&1 || fail "$rel: strict verification failed"
done < <(find "$APP" -type f)
ok "$checked Mach-O file(s) checked"

step "Gatekeeper"
spctl_rc=0
assess="$(spctl --assess --type execute --verbose=4 "$APP" 2>&1)" || spctl_rc=$?
printf '%s\n' "$assess" | mask
if [ "$spctl_rc" -eq 0 ] && printf '%s\n' "$assess" | grep -q 'Notarized Developer ID'; then
  ok "spctl: Notarized Developer ID"
else
  fail "spctl did not accept the app as Notarized Developer ID (exit $spctl_rc)"
fi

step "Notary ticket"
if xcrun stapler validate "$APP" 2>&1; then
  ok "stapler validate"
else
  fail "no valid stapled ticket (a first launch offline would fail Gatekeeper)"
fi

step "Designated requirement"
dr="$(codesign -d -r- "$APP" 2>&1 | sed -n 's/^designated => //p')" || dr=""
if [ -z "$dr" ]; then
  fail "could not read the designated requirement"
else
  printf '%s\n' "$dr"
  check_dr_stability "app" "$dr" "$BUNDLE_ID" "$team"
  if [ -n "${BROWXAI_DR_BASELINE:-}" ]; then
    if [ -f "$BROWXAI_DR_BASELINE" ]; then
      if [ "$(cat "$BROWXAI_DR_BASELINE")" = "$dr" ]; then
        ok "requirement equals the baseline in BROWXAI_DR_BASELINE"
      else
        fail "requirement differs from the baseline in BROWXAI_DR_BASELINE. A grant made to the old build will not apply."
      fi
    else
      printf '%s\n' "$dr" >"$BROWXAI_DR_BASELINE"
      ok "baseline written to BROWXAI_DR_BASELINE"
    fi
  fi
fi

step "Entitlements (enforced)"
ent_bad=0
while IFS= read -r f; do
  file -b "$f" | grep -q 'Mach-O' || continue
  rel="${f#"$APP"/}"
  f_archs="$(archs_of "$f" || true)"
  if [ -z "$f_archs" ]; then
    fail "$rel: lipo cannot read architectures for entitlement check"
    ent_bad=1
    continue
  fi
  for arch in $f_archs; do
    if ! keys="$(entitlement_keys "$f" "$arch")"; then
      fail "$rel ($arch): could not read the entitlements"
      ent_bad=1
      continue
    fi
    if [ "$f" = "$NODE_BIN" ]; then
      printf '%s (%s) carries: %s\n' "$rel" "$arch" "$(printf '%s' "$keys" | tr '\n' ' ')"
      if ! printf '%s\n' "$keys" | grep -qx "$JIT_KEY"; then
        fail "$rel ($arch): $JIT_KEY is missing, and a hardened node cannot run V8's JIT without it"
        ent_bad=1
      else
        JIT_KEY_ESC="${JIT_KEY//./\\.}"
        jit_xml="$(codesign -d --arch="$arch" --entitlements - --xml "$f" 2>/dev/null || true)"
        jit_type="$(printf '%s' "$jit_xml" | plutil -type "$JIT_KEY_ESC" - 2>/dev/null || true)"
        jit_val="$(printf '%s' "$jit_xml" | plutil -extract "$JIT_KEY_ESC" raw -o - - 2>/dev/null || true)"
        if [ "$jit_type" != "bool" ] || [ "$jit_val" != "true" ]; then
          fail "$rel ($arch): $JIT_KEY is '${jit_val:-<missing>}' (type '${jit_type:-<missing>}'), expected bool true"
          ent_bad=1
        fi
      fi
      extra="$(printf '%s\n' "$keys" | grep -v '^$' | grep -vx "$JIT_KEY" || true)"
      if [ -n "$extra" ]; then
        fail "$rel ($arch): carries entitlement(s) beyond allow-jit: $(printf '%s' "$extra" | tr '\n' ' '). RFC 0012 allows widening only with a recorded reason, and then this script changes with it."
        ent_bad=1
      fi
    elif [ -n "$keys" ]; then
      fail "$rel ($arch): carries entitlement(s) and only the node binary may: $(printf '%s' "$keys" | tr '\n' ' ')"
      ent_bad=1
    fi
  done
done < <(find "$APP" -type f)
[ -e "$NODE_BIN" ] || echo "note: no node binary at $NODE_REL (a plain test app has none)"
[ "$ent_bad" -eq 0 ] && ok "entitlements match the rules"

HELPER="$APP/Contents/Helpers/browxai-cloud"
step "Bundled helper"
if [ ! -e "$HELPER" ]; then
  echo "none (this is the plain browxai host app)"
else
  helper_ok=1
  hd="$(codesign -dv --verbose=4 "$HELPER" 2>&1)" || hd=""
  hid="$(printf '%s\n' "$hd" | sed -n 's/^Identifier=//p' | head -n 1)"
  hteam="$(printf '%s\n' "$hd" | sed -n 's/^TeamIdentifier=//p' | head -n 1)"
  if [ "$hid" = "$HELPER_ID" ]; then ok "helper identifier is $hid"; else
    fail "helper identifier is '$hid', expected '$HELPER_ID'"
    helper_ok=0
  fi
  if [ -n "$hteam" ] && [ "$hteam" != "not set" ] && [ "$hteam" = "$team" ]; then ok "helper team equals the app's team"; else
    fail "helper team '${hteam:-<empty>}' differs from the app's '${team:-<empty>}'"
    helper_ok=0
  fi
  if printf '%s\n' "$hd" | grep -q '^Authority=Developer ID Application:'; then ok "helper signed by a Developer ID Application certificate"; else
    fail "helper not signed by a Developer ID Application certificate"
    helper_ok=0
  fi
  if codesign --verify --strict --verbose=2 "$HELPER" >/dev/null 2>&1; then ok "helper signature verifies"; else
    fail "helper signature does not verify"
    helper_ok=0
  fi
  [ -f "$APP/Contents/Resources/bin/browxai-cloud" ] && [ -x "$APP/Contents/Resources/bin/browxai-cloud" ] && ok "PATH wrapper present and executable" || fail "Contents/Resources/bin/browxai-cloud is missing or not executable, so the cask cannot link the helper onto PATH"
  manifest="$APP/Contents/Resources/bundled-helpers.json"
  helper_version=""
  if [ "$helper_ok" -eq 1 ]; then
    # Run the helper only after its signature, identifier and team all checked out.
    rc=0
    vout="$(run_with_timeout 10 "$HELPER" --version 2>/dev/null)" || rc=$?
    if [ "$rc" -ne 0 ]; then
      fail "the helper's --version exited with status $rc (142 means it timed out after 10 seconds)"
    else
      helper_version="$(printf '%s\n' "$vout" | head -n 1)"
      printf 'helper version: %s\n' "${helper_version:-unknown}"
      [ -n "$helper_version" ] || fail "the helper printed no version"
    fi
  else
    echo "helper not run: its signature checks failed"
  fi
  if [ -f "$manifest" ]; then
    printf 'manifest: %s\n' "$(tr -d '\n ' <"$manifest")"
    if [ -n "$helper_version" ]; then
      manifest_version="$(plutil -extract helpers.0.version raw -o - "$manifest" 2>/dev/null || true)"
      if [ "$manifest_version" = "$helper_version" ]; then
        ok "manifest version equals the helper's --version"
      else
        fail "manifest version '${manifest_version:-<missing>}' differs from the helper's --version '$helper_version'"
      fi
    fi
    if [ -n "${BROWXAI_CLOUD_HELPER_SHA256:-}" ]; then
      want="$(printf '%s' "$BROWXAI_CLOUD_HELPER_SHA256" | tr 'A-F' 'a-f')"
      manifest_sha="$(plutil -extract helpers.0.sourceSha256 raw -o - "$manifest" 2>/dev/null || true)"
      if [ "$manifest_sha" = "$want" ]; then
        ok "manifest source digest equals BROWXAI_CLOUD_HELPER_SHA256"
      else
        fail "manifest source digest '${manifest_sha:-<missing>}' differs from BROWXAI_CLOUD_HELPER_SHA256"
      fi
    fi
  else
    fail "Contents/Resources/bundled-helpers.json is missing"
  fi
fi

step "Desktop helper"
DH_APP="$APP/$DESKTOP_HELPER_APP_REL"
DH_BIN="$APP/$DESKTOP_HELPER_BIN_REL"
DH_PLIST="$APP/$DESKTOP_HELPER_PLIST_REL"
if [ ! -d "$DH_APP" ] || [ ! -f "$DH_BIN" ]; then
  fail "desktop helper is missing ($DESKTOP_HELPER_BIN_REL)"
else
  ok "desktop helper present"
  dhd="$(codesign -dv --verbose=4 "$DH_APP" 2>&1)" || dhd=""
  dhid="$(printf '%s\n' "$dhd" | sed -n 's/^Identifier=//p' | head -n 1)"
  dhteam="$(printf '%s\n' "$dhd" | sed -n 's/^TeamIdentifier=//p' | head -n 1)"
  [ "$dhid" = "$DESKTOP_HELPER_ID" ] && ok "desktop helper identifier is $dhid" || fail "desktop helper identifier is '$dhid', expected '$DESKTOP_HELPER_ID'"
  [ -n "$dhteam" ] && [ "$dhteam" != "not set" ] && [ "$dhteam" = "$team" ] && ok "desktop helper team equals the app's team" || fail "desktop helper team '${dhteam:-<empty>}' differs from the app's '${team:-<empty>}'"
  printf '%s\n' "$dhd" | grep -q 'flags=.*runtime' && ok "desktop helper hardened runtime flag is set" || fail "desktop helper hardened runtime flag is missing"
  printf '%s\n' "$dhd" | grep -q '^Timestamp=' && ok "desktop helper secure timestamp present" || fail "desktop helper has no secure timestamp"
  printf '%s\n' "$dhd" | grep -q '^Authority=Developer ID Application:' && ok "desktop helper signed by a Developer ID Application certificate" || fail "desktop helper not signed by a Developer ID Application certificate"
  dh_ent_bad=0
  dh_archs="$(archs_of "$DH_BIN" || true)"
  if [ -z "$dh_archs" ]; then
    fail "lipo cannot read desktop helper architectures for entitlement check"
    dh_ent_bad=1
  else
    for arch in $dh_archs; do
      if ! dh_ents="$(entitlement_keys "$DH_BIN" "$arch")"; then
        fail "desktop helper ($arch): could not read the entitlements"
        dh_ent_bad=1
      elif [ -n "$dh_ents" ]; then
        fail "desktop helper ($arch) carries unexpected entitlements: $(printf '%s' "$dh_ents" | tr '\n' ' ')"
        dh_ent_bad=1
      fi
    done
  fi
  [ "$dh_ent_bad" -eq 0 ] && ok "desktop helper carries no entitlements"
  codesign --verify --strict --verbose=2 "$DH_BIN" >/dev/null 2>&1 && ok "desktop helper binary verifies" || fail "desktop helper binary signature failed"
  codesign --verify --strict --verbose=2 "$DH_APP" >/dev/null 2>&1 && ok "desktop helper bundle verifies" || fail "desktop helper bundle signature failed"
  dh_dr="$(codesign -d -r- "$DH_APP" 2>&1 | sed -n 's/^designated => //p')" || dh_dr=""
  if [ -z "$dh_dr" ]; then
    fail "could not read the desktop helper's designated requirement"
  else
    printf '%s\n' "$dh_dr"
    check_dr_stability "desktop helper" "$dh_dr" "$DESKTOP_HELPER_ID" "$team"
    if [ -n "${BROWXAI_HELPER_DR_BASELINE:-}" ]; then
      if [ -f "$BROWXAI_HELPER_DR_BASELINE" ]; then
        if [ "$(cat "$BROWXAI_HELPER_DR_BASELINE")" = "$dh_dr" ]; then
          ok "desktop helper requirement equals the baseline in BROWXAI_HELPER_DR_BASELINE"
        else
          fail "desktop helper requirement differs from the baseline in BROWXAI_HELPER_DR_BASELINE. An Accessibility or Screen Recording grant made to the old helper will not apply."
        fi
      else
        printf '%s\n' "$dh_dr" >"$BROWXAI_HELPER_DR_BASELINE"
        ok "baseline written to BROWXAI_HELPER_DR_BASELINE"
      fi
    fi
  fi
  dh_icon_name="$(plutil -extract CFBundleIconFile raw -o - "$DH_APP/Contents/Info.plist" 2>/dev/null || true)"
  if [ -n "$dh_icon_name" ]; then
    dh_icon_file="$DH_APP/Contents/Resources/${dh_icon_name%.icns}.icns"
    if [ -f "$dh_icon_file" ] && [ ! -L "$dh_icon_file" ]; then
      ok "desktop helper icon present (Contents/Resources/${dh_icon_name%.icns}.icns)"
    else
      fail "desktop helper Info.plist names icon '$dh_icon_name' but Contents/Resources/${dh_icon_name%.icns}.icns is missing"
    fi
  fi
fi
if [ ! -f "$DH_PLIST" ]; then
  fail "desktop helper agent plist is missing ($DESKTOP_HELPER_PLIST_REL)"
else
  plutil -lint "$DH_PLIST" >/dev/null 2>&1 && ok "desktop helper agent plist parses" || fail "desktop helper agent plist is invalid"
  dh_prog="$(plutil -extract BundleProgram raw -o - "$DH_PLIST" 2>/dev/null || true)"
  if [ -n "$dh_prog" ] && [ -f "$APP/$dh_prog" ] && [ -x "$APP/$dh_prog" ]; then
    ok "desktop helper agent plist BundleProgram resolves ($dh_prog)"
  else
    fail "desktop helper agent plist BundleProgram '${dh_prog:-<empty>}' does not resolve to an executable in the app"
  fi
fi

step "Result"
if [ "$failures" -eq 0 ]; then
  echo "all checks passed"
  exit 0
fi
printf '%d check(s) failed\n' "$failures" >&2
exit 1
