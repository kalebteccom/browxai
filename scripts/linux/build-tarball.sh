#!/usr/bin/env bash
# Build the Linux release tarball that scripts/install.sh installs (RFC 0026).
#
#   build-tarball.sh --arch x64|arm64 --out DIR [options]
#
# Writes three files into DIR:
#   browxai-<version>-linux-<arch>.tar.gz
#   browxai-<version>-linux-<arch>.tar.gz.sha256      (sha256sum format)
#   browxai-<version>-linux-<arch>.sbom.cdx.json
#
# Options
#   --version X.Y.Z          default: package.json#version of the source tree.
#   --source DIR             tree holding package.json, LICENSE and
#                            THIRD_PARTY_NOTICES.md. Default: this checkout.
#   --dist DIR               the verified dist/. Default: <source>/dist.
#   --node-pins FILE         default: packaging/node-pins.json in this checkout.
#   --node-archive FILE      a Node tarball already on disk. It is still checked
#                            against the pin. Default: download from nodejs.org.
#   --node-shasums FILE      SHASUMS256.txt to check the Node tarball against
#                            as well. Fetched from nodejs.org on a download.
#   --deploy-dir DIR         a finished production install with a hoisted
#                            node_modules. Default: make one with pnpm from the
#                            source tree's lockfile.
#   --source-date-epoch N    default: $SOURCE_DATE_EPOCH, else the commit time.
#   --verify-reproducible    assemble and pack twice, fail unless both match.
#   --no-smoke               skip running bin/browxai --version.
#
# The only network use is the pinned Node release from nodejs.org, and only
# when --node-archive is not given. Nothing here reads a secret.

set -euo pipefail
export LC_ALL=C TZ=UTC

SCRIPT_DIR="$(cd -P -- "$(dirname -- "$0")" && pwd -P)"
REPO_ROOT="$(cd -P -- "$SCRIPT_DIR/../.." && pwd -P)"

die() {
  printf 'build-tarball: %s\n' "$1" >&2
  exit 1
}
note() { printf 'build-tarball: %s\n' "$1" >&2; }

ARCH="" OUT="" VERSION="" SOURCE="$REPO_ROOT" DIST="" PINS="$REPO_ROOT/packaging/node-pins.json"
NODE_ARCHIVE="" NODE_SHASUMS="" DEPLOY_DIR="" SDE="${SOURCE_DATE_EPOCH:-}" VERIFY=0 SMOKE=1

while [ $# -gt 0 ]; do
  [ "$1" = "--verify-reproducible" ] || [ "$1" = "--no-smoke" ] || [ $# -ge 2 ] || die "$1 needs a value"
  case "$1" in
    --arch) ARCH="$2"; shift 2 ;;
    --out) OUT="$2"; shift 2 ;;
    --version) VERSION="$2"; shift 2 ;;
    --source) SOURCE="$2"; shift 2 ;;
    --dist) DIST="$2"; shift 2 ;;
    --node-pins) PINS="$2"; shift 2 ;;
    --node-archive) NODE_ARCHIVE="$2"; shift 2 ;;
    --node-shasums) NODE_SHASUMS="$2"; shift 2 ;;
    --deploy-dir) DEPLOY_DIR="$2"; shift 2 ;;
    --source-date-epoch) SDE="$2"; shift 2 ;;
    --verify-reproducible) VERIFY=1; shift ;;
    --no-smoke) SMOKE=0; shift ;;
    *) die "unknown argument: $1" ;;
  esac
done

case "$ARCH" in x64 | arm64) ;; *) die "--arch must be x64 or arm64" ;; esac
[ -n "$OUT" ] || die "--out is required"
[ -f "$SOURCE/package.json" ] || die "no package.json in $SOURCE"
[ -f "$SOURCE/LICENSE" ] || die "no LICENSE in $SOURCE"
[ -f "$PINS" ] || die "no Node pin file at $PINS"
DIST="${DIST:-$SOURCE/dist}"
[ -f "$DIST/cli.js" ] || die "no cli.js in $DIST. Build first, or pass --dist."

# --- tools --------------------------------------------------------------------

if tar --version 2>/dev/null | grep -q 'GNU tar'; then
  TAR=tar
elif command -v gtar >/dev/null 2>&1 && gtar --version 2>/dev/null | grep -q 'GNU tar'; then
  TAR=gtar
else
  die "GNU tar is required for a reproducible archive (on macOS: brew install gnu-tar)"
fi
command -v node >/dev/null 2>&1 || die "node is required to read package.json and the pin file"

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# --- version and timestamp ------------------------------------------------------

if [ -z "$VERSION" ]; then
  VERSION="$(node -p 'require(require("path").resolve(process.argv[1], "package.json")).version' "$SOURCE")"
fi
printf '%s' "$VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || die "version '$VERSION' is not X.Y.Z. scripts/install.sh only installs strict X.Y.Z versions."
if [ -z "$SDE" ]; then
  SDE="$(git -C "$SOURCE" log -1 --format=%ct 2>/dev/null || true)"
fi
printf '%s' "$SDE" | grep -Eq '^[0-9]+$' || die "set --source-date-epoch (or SOURCE_DATE_EPOCH): no commit time found"

TOP="browxai-${VERSION}-linux-${ARCH}"
ART="${TOP}.tar.gz"

# --- pinned Node ----------------------------------------------------------------

pin_get() {
  node -e '
    const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const t = (p.tarballs || {})[process.argv[2]] || {};
    process.stdout.write(process.argv[3] === "version" ? String(p.version || "") : String(t[process.argv[3]] || ""));
  ' "$PINS" "linux-$ARCH" "$1"
}
NODE_VERSION="$(pin_get version)"
NODE_FILE="$(pin_get filename)"
NODE_PIN_SHA="$(pin_get sha256)"
printf '%s' "$NODE_VERSION" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || die "bad Node version in $PINS"
[ "${NODE_VERSION%%.*}" -ge 22 ] || die "pinned Node $NODE_VERSION is older than 22"
[ "$NODE_FILE" = "node-v${NODE_VERSION}-linux-${ARCH}.tar.xz" ] || [ "$NODE_FILE" = "node-v${NODE_VERSION}-linux-${ARCH}.tar.gz" ] \
  || die "pin filename '$NODE_FILE' does not match Node $NODE_VERSION for linux-$ARCH"
printf '%s' "$NODE_PIN_SHA" | grep -Eq '^[0-9a-f]{64}$' || die "bad SHA-256 pin for linux-$ARCH"

WORK="$(mktemp -d)"
WROTE_OUT=0
cleanup() {
  rm -rf "$WORK"
  if [ "$WROTE_OUT" = 1 ] && [ -n "$OUT" ]; then
    rm -f "$OUT/$ART" "$OUT/$ART.sha256" "$OUT/${TOP}.sbom.cdx.json"
  fi
}
trap cleanup EXIT

if [ -z "$NODE_ARCHIVE" ]; then
  base="https://nodejs.org/dist/v${NODE_VERSION}"
  NODE_ARCHIVE="$WORK/$NODE_FILE"
  NODE_SHASUMS="$WORK/SHASUMS256.txt"
  for pair in "$NODE_FILE:$NODE_ARCHIVE" "SHASUMS256.txt:$NODE_SHASUMS"; do
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 --fail --silent --show-error --location \
      -o "${pair#*:}" "$base/${pair%%:*}" || die "could not download ${pair%%:*} from nodejs.org"
  done
fi
[ -f "$NODE_ARCHIVE" ] || die "no Node archive at $NODE_ARCHIVE"
NODE_TARBALL_SHA="$(sha256_of "$NODE_ARCHIVE")"
[ "$NODE_TARBALL_SHA" = "$NODE_PIN_SHA" ] \
  || die "Node archive SHA-256 $NODE_TARBALL_SHA does not match the pin $NODE_PIN_SHA"
if [ -n "$NODE_SHASUMS" ]; then
  upstream="$(awk -v f="$NODE_FILE" '$2 == f { print $1 }' "$NODE_SHASUMS")"
  [ "$upstream" = "$NODE_TARBALL_SHA" ] || die "Node archive is not listed in SHASUMS256.txt with that SHA-256"
fi

stem="${NODE_FILE%.tar.*}"
EX="$WORK/node-extract"
mkdir -p "$EX"
tar -xf "$NODE_ARCHIVE" -C "$EX" "$stem/bin/node" "$stem/LICENSE" \
  || die "could not extract bin/node and LICENSE from $NODE_FILE"
NODE_BIN="$EX/$stem/bin/node"
NODE_LICENSE="$EX/$stem/LICENSE"
for f in "$NODE_BIN" "$NODE_LICENSE"; do
  { [ -f "$f" ] && [ ! -L "$f" ]; } || die "$f is not a regular file"
done

# ELF header: byte 4 class (02 = 64-bit), byte 5 data (01 = little endian),
# bytes 18 and 19 the machine (x86-64 = 3e00, aarch64 = b700 as stored).
case "$ARCH" in x64) MACHINE=3e00 ;; arm64) MACHINE=b700 ;; esac
HDR="$(od -An -v -tx1 -N20 "$NODE_BIN" | tr -d ' \n')"
{ [ "${HDR:0:8}" = "7f454c46" ] && [ "${HDR:8:2}" = "02" ] && [ "${HDR:10:2}" = "01" ] && [ "${HDR:36:4}" = "$MACHINE" ]; } \
  || die "bin/node in $NODE_FILE is not a 64-bit little-endian ELF for $ARCH"

# --- production node_modules ----------------------------------------------------

# `pnpm deploy` leaves a .pnpm store full of symlinks. So deploy is used only for
# the lockfile it writes, cut down to this package's production dependencies
# (trim-deploy-lockfile.mjs drops the other workspace importers). A standalone
# hoisted install from that lockfile gives the flat, symlink-free node_modules the
# installer accepts.
# --legacy: without it pnpm 10 refuses to deploy unless the whole workspace sets
# inject-workspace-packages, which would change every install.
if [ -z "$DEPLOY_DIR" ]; then
  export npm_config_ignore_scripts=true
  (cd "$SOURCE" && pnpm --filter browxai deploy --legacy --prod "$WORK/deploy") || die "pnpm deploy failed"
  [ -f "$WORK/deploy/node_modules/.pnpm/lock.yaml" ] || die "pnpm deploy wrote no lockfile"
  DEPLOY_DIR="$WORK/prod"
  mkdir -p "$DEPLOY_DIR"
  node -e '
    const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const out = { name: p.name, version: p.version, private: true, dependencies: p.dependencies, pnpm: p.pnpm };
    require("fs").writeFileSync(process.argv[2], JSON.stringify(out, null, 2) + "\n");
  ' "$SOURCE/package.json" "$DEPLOY_DIR/package.json"
  node "$SCRIPT_DIR/../trim-deploy-lockfile.mjs" "$WORK/deploy/node_modules/.pnpm/lock.yaml" \
    "$DEPLOY_DIR/pnpm-lock.yaml" || die "could not prune the deploy lockfile"
  printf 'node-linker=hoisted\nignore-scripts=true\n' >"$DEPLOY_DIR/.npmrc"
  (cd "$DEPLOY_DIR" && pnpm install --frozen-lockfile --prod --ignore-scripts) || die "hoisted pnpm install failed"
fi
[ -d "$DEPLOY_DIR/node_modules" ] || die "no node_modules in $DEPLOY_DIR"

# --- assemble and pack ----------------------------------------------------------

# Fail closed on unsafe entries in a copy source before `cp -RL` dereferences them:
# reject dangling/looping links, targets resolving outside the source root,
# direct or multi-hop cyclic directory symlinks, pathological directory symlink
# fan-out, and special files (FIFOs, sockets, device nodes). Uses Node so
# behavior is identical on Linux and macOS.
reject_external_symlinks() {
  local dir="$1" label="$2"
  node -e '
    const fs = require("fs");
    const path = require("path");
    const label = process.argv[2];
    const MAX_DIR_VISITS = 100000;
    const MAX_DIR_SYMLINK_EXPANSIONS = 1000;
    const kindOf = (st) =>
      st.isFIFO() ? "FIFO"
      : st.isSocket() ? "socket"
      : st.isBlockDevice() ? "block device"
      : st.isCharacterDevice() ? "character device"
      : "special file";
    let root;
    try {
      root = fs.realpathSync(process.argv[1]);
      if (!fs.statSync(root).isDirectory()) {
        console.error(`${label}: not a directory: ${root}`);
        process.exit(1);
      }
    } catch (err) {
      console.error(`${label}: cannot resolve root ${process.argv[1]}: ${err.code || err.message}`);
      process.exit(1);
    }
    const rootPrefix = root.endsWith(path.sep) ? root : root + path.sep;
    const inside = (p, base, basePrefix) => p === base || p.startsWith(basePrefix);
    const ancestors = new Set([root]);
    const stack = [{ dir: root, entries: null, idx: 0, isRoot: true }];
    let dirVisits = 0;
    let symlinkDirExpansions = 0;
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame.entries === null) {
        dirVisits += 1;
        if (dirVisits > MAX_DIR_VISITS) {
          console.error(`${label}: directory visit limit exceeded (${MAX_DIR_VISITS})`);
          process.exit(1);
        }
        try {
          frame.entries = fs.readdirSync(frame.dir, { withFileTypes: true });
        } catch (err) {
          console.error(`${label}: cannot read directory ${frame.dir}: ${err.code || err.message}`);
          process.exit(1);
        }
      }
      if (frame.idx >= frame.entries.length) {
        stack.pop();
        if (!frame.isRoot) ancestors.delete(frame.dir);
        continue;
      }
      const ent = frame.entries[frame.idx++];
      const full = path.join(frame.dir, ent.name);
      let isSym = ent.isSymbolicLink();
      let isDir = ent.isDirectory();
      let isFile = ent.isFile();
      let lst = null;
      if (!isSym && !isDir && !isFile) {
        try {
          lst = fs.lstatSync(full);
        } catch (err) {
          console.error(`${label}: cannot stat ${full}: ${err.code || err.message}`);
          process.exit(1);
        }
        isSym = lst.isSymbolicLink();
        isDir = lst.isDirectory();
        isFile = lst.isFile();
      }
      if (isSym) {
        let targetReal;
        try {
          targetReal = fs.realpathSync(full);
        } catch (err) {
          console.error(`${label}: dangling or unresolvable symlink ${full} (${err.code || err.message})`);
          process.exit(1);
        }
        if (!inside(targetReal, root, rootPrefix)) {
          console.error(`${label}: symlink escapes source root: ${full} -> ${targetReal}`);
          process.exit(1);
        }
        let tst;
        try {
          tst = fs.statSync(targetReal);
        } catch (err) {
          console.error(`${label}: cannot stat symlink target ${full} -> ${targetReal}: ${err.code || err.message}`);
          process.exit(1);
        }
        if (tst.isDirectory()) {
          if (ancestors.has(targetReal)) {
            console.error(`${label}: cyclic directory symlink ${full} -> ${targetReal}`);
            process.exit(1);
          }
          symlinkDirExpansions += 1;
          if (symlinkDirExpansions > MAX_DIR_SYMLINK_EXPANSIONS) {
            console.error(`${label}: directory symlink expansion limit exceeded (${MAX_DIR_SYMLINK_EXPANSIONS})`);
            process.exit(1);
          }
          ancestors.add(targetReal);
          stack.push({ dir: targetReal, entries: null, idx: 0, isRoot: false });
        } else if (!tst.isFile()) {
          console.error(`${label}: symlink target is not a regular file or directory (${kindOf(tst)}): ${full} -> ${targetReal}`);
          process.exit(1);
        }
      } else if (isDir) {
        if (ancestors.has(full)) {
          console.error(`${label}: cyclic directory path ${full}`);
          process.exit(1);
        }
        ancestors.add(full);
        stack.push({ dir: full, entries: null, idx: 0, isRoot: false });
      } else if (!isFile) {
        console.error(`${label}: rejected special file (${kindOf(lst)}): ${full}`);
        process.exit(1);
      }
    }
  ' "$dir" "$label" || die "unsafe symlink or special file in $label"
}

assemble() {
  local stage="$1/$TOP" nm
  mkdir -p "$stage/bin" "$stage/node/bin" "$stage/app/node_modules"
  cp "$SCRIPT_DIR/wrappers/browxai" "$stage/bin/browxai"
  cp "$NODE_BIN" "$stage/node/bin/node"
  cp "$NODE_LICENSE" "$stage/node-LICENSE"
  reject_external_symlinks "$DIST" "dist"
  cp -RL "$DIST" "$stage/app/dist"
  cp "$SOURCE/package.json" "$stage/app/package.json"
  # -L copies files, not links, so the tree has no symlink whatever pnpm emitted.
  reject_external_symlinks "$DEPLOY_DIR/node_modules" "node_modules"
  cp -RL "$DEPLOY_DIR/node_modules/." "$stage/app/node_modules/"
  cp "$SOURCE/LICENSE" "$stage/LICENSE"

  nm="$stage/app/node_modules"
  if [ -d "$nm/.pnpm" ]; then
    [ -z "$(find "$nm/.pnpm" -mindepth 1 ! -name lock.yaml)" ] || die "node_modules/.pnpm holds packages: the tree is not hoisted"
    rm -rf "$nm/.pnpm"
  fi
  find "$nm" -type d -name .bin -prune -exec rm -rf {} +
  rm -f "$nm/.modules.yaml" "$nm/.package-lock.json" "$nm"/.pnpm-workspace-state*.json

  {
    if [ -f "$SOURCE/THIRD_PARTY_NOTICES.md" ]; then
      cat "$SOURCE/THIRD_PARTY_NOTICES.md"
      printf '\n'
    fi
    printf '## Bundled runtime: Node.js %s\n\n' "$NODE_VERSION"
    printf 'This archive bundles the unmodified official Node.js %s binary for linux-%s, taken from\n' "$NODE_VERSION" "$ARCH"
    printf 'https://nodejs.org/dist/v%s/%s (SHA-256 %s).\n' "$NODE_VERSION" "$NODE_FILE" "$NODE_TARBALL_SHA"
    printf 'Node.js is released under the MIT license. Its full license text, with the notices of\n'
    printf 'the components Node.js bundles, is in node-LICENSE next to this file.\n'
  } >"$stage/THIRD_PARTY_NOTICES.md"

  node "$SCRIPT_DIR/gen-artifact-sbom.mjs" --app "$stage/app" --arch "$ARCH" \
    --node-version "$NODE_VERSION" --node-file "$NODE_FILE" \
    --node-sha256 "$(sha256_of "$stage/node/bin/node")" --node-tarball-sha256 "$NODE_TARBALL_SHA" \
    --source-date-epoch "$SDE" --out "$stage/sbom.cdx.json"

  gates "$stage"

  find "$stage" -type d -exec chmod 755 {} +
  find "$stage" -type f -exec chmod 644 {} +
  chmod 755 "$stage/bin/browxai" "$stage/node/bin/node"
}

# Fail-closed checks on the staged tree (RFC 0026 section 2.5).
gates() {
  local stage="$1" bad
  bad="$(find "$stage" -type l)"
  [ -z "$bad" ] || die "symlinks in the staged tree: $bad"
  bad="$(find "$stage/app/node_modules" -type f \( -name '*.node' -o -name '*.so' -o -name '*.so.*' -o -name '*.dylib' \))"
  [ -z "$bad" ] || die "native code in node_modules, which needs a design review: $bad"
  bad="$(find "$stage/app/dist" \( -name '*.map' -o -name '*.test.*' -o -name '*.spec.*' -o -name '.env' -o -name '.env.*' \
    -o -name '.npmrc' -o -name '.netrc' -o -name 'id_rsa*' -o -name '*.pem' -o -name '*.key' -o -name 'credentials.json' \
    -o -name 'secrets.json' -o -name '*.storageState.json' -o -name '__tests__' -o -name '__fixtures__' -o -name 'node_modules' \))"
  [ -z "$bad" ] || die "forbidden files in dist: $bad"
  # Secret-shaped files anywhere in app/ outside node_modules (dist/, package.json
  # and any top-level file). Third-party packages keep their own files.
  bad="$(find "$stage/app" -path "$stage/app/node_modules" -prune -o \( -name '.env' -o -name '.env.*' -o -name '.npmrc' \
    -o -name '.netrc' -o -name 'id_rsa*' -o -name '*.pem' -o -name '*.key' -o -name 'credentials.json' -o -name 'secrets.json' \
    -o -name '*.storageState.json' \) -print)"
  [ -z "$bad" ] || die "secret-shaped files in app: $bad"
  node -e '
    const s = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).scripts || {};
    const banned = ["preinstall", "install", "postinstall", "preuninstall", "uninstall", "postuninstall"].filter((k) => k in s);
    if (banned.length) { console.error("lifecycle scripts in package.json: " + banned.join(", ")); process.exit(1); }
  ' "$stage/app/package.json" || die "package.json fails the lifecycle-script check"
}

pack() {
  "$TAR" -cf - --format=gnu --sort=name --mtime="@${SDE}" --owner=0 --group=0 --numeric-owner \
    -C "$1" "$TOP" | gzip -n -9 >"$2"
}

sha256_check() {
  if command -v sha256sum >/dev/null 2>&1; then
    (cd -P -- "$(dirname -- "$1")" && sha256sum -c "$(basename -- "$1")" >/dev/null)
  else
    (cd -P -- "$(dirname -- "$1")" && shasum -a 256 -c "$(basename -- "$1")" >/dev/null)
  fi
}

verify_sha256_file() {
  local archive="$1" sha_file="$2" expected_name="$3" actual
  { [ -f "$archive" ] && [ ! -L "$archive" ]; } || die "missing archive for checksum verification: $archive"
  { [ -f "$sha_file" ] && [ ! -L "$sha_file" ]; } || die "missing checksum file: $sha_file"
  actual="$(sha256_of "$archive")"
  printf '%s' "$actual" | grep -Eq '^[0-9a-f]{64}$' || die "computed invalid SHA-256 for $archive: '$actual'"
  if ! printf '%s  %s\n' "$actual" "$expected_name" | cmp -s - "$sha_file"; then
    die "checksum file $sha_file does not match expected format '<sha256>  $expected_name\n' or digest $actual"
  fi
  sha256_check "$sha_file" || die "checksum verification command failed for $sha_file"
}

verify_tarball_structure() {
  local archive="$1" top="$2" list="$WORK/tar.list" vlist="$WORK/tar.vlist"
  { [ -f "$archive" ] && [ ! -L "$archive" ]; } || die "missing archive for structural check: $archive"
  "$TAR" -tzf "$archive" >"$list" || die "tar -tzf failed on $archive"
  "$TAR" -tvzf "$archive" >"$vlist" || die "tar -tvzf failed on $archive"
  [ -s "$list" ] || die "archive listing is empty: $archive"
  node -e '
    const fs = require("fs");
    const [listPath, vlistPath, top] = process.argv.slice(1);
    const rawList = fs.readFileSync(listPath, "utf8");
    const rawVlist = fs.readFileSync(vlistPath, "utf8");
    if (!rawList.endsWith("\n") || !rawVlist.endsWith("\n")) {
      console.error("archive listing is missing trailing newline");
      process.exit(1);
    }
    const listLines = rawList.slice(0, -1).split("\n");
    const vlistLines = rawVlist.slice(0, -1).split("\n");
    if (listLines.length === 0 || listLines.length !== vlistLines.length) {
      console.error(`tar listing line-count mismatch: ${listLines.length} vs ${vlistLines.length}`);
      process.exit(1);
    }
    const verboseRe = /^([drwxsStT-]{10})\s+(\S+)\s+(\d+)\s+(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}(?::\d{2})?) (.*)$/;
    const seen = new Set();
    const fileModes = new Map();
    for (let i = 0; i < listLines.length; i++) {
      const entry = listLines[i];
      const vline = vlistLines[i];
      if (!entry || entry.includes("\r") || vline.includes("\r")) {
        console.error(`invalid archive entry at line ${i + 1}`);
        process.exit(1);
      }
      if (vline.includes(" link to ")) {
        console.error(`rejected archive hardlink entry: ${vline}`);
        process.exit(1);
      }
      if (vline[0] !== "-" && vline[0] !== "d") {
        console.error(`rejected archive entry type (${vline[0] || "empty"}): ${vline}`);
        process.exit(1);
      }
      const m = verboseRe.exec(vline);
      if (!m) {
        console.error(`unrecognized tar -tvzf entry: ${vline}`);
        process.exit(1);
      }
      const [, mode, ownerGroup, , , , vname] = m;
      if (ownerGroup !== "0/0") {
        console.error(`unexpected archive owner/group (${ownerGroup}): ${vline}`);
        process.exit(1);
      }
      if (vname !== entry) {
        console.error(`archive listing mismatch at line ${i + 1}: ${JSON.stringify(entry)} vs ${JSON.stringify(vname)}`);
        process.exit(1);
      }
      const norm = entry.endsWith("/") ? entry.slice(0, -1) : entry;
      if (!norm || norm.startsWith("/")) {
        console.error(`rejected absolute or empty archive path: ${entry}`);
        process.exit(1);
      }
      const segs = norm.split("/");
      if (segs.some((s) => s === "" || s === "." || s === "..")) {
        console.error(`rejected unsafe archive path: ${entry}`);
        process.exit(1);
      }
      if (segs[0] !== top) {
        console.error(`rejected archive entry outside ${top}/: ${entry}`);
        process.exit(1);
      }
      if (norm === top && mode[0] !== "d") {
        console.error(`top-level archive entry is not a directory: ${entry}`);
        process.exit(1);
      }
      if (seen.has(norm)) {
        console.error(`rejected duplicate archive entry: ${entry}`);
        process.exit(1);
      }
      seen.add(norm);
      if (segs.includes(".bin") || segs.includes(".pnpm")) {
        console.error(`rejected forbidden pnpm/bin entry in archive: ${entry}`);
        process.exit(1);
      }
      if (norm === `${top}/app/node_modules/.modules.yaml` || norm === `${top}/app/node_modules/.package-lock.json`) {
        console.error(`rejected forbidden bookkeeping file in archive: ${entry}`);
        process.exit(1);
      }
      fileModes.set(norm, mode);
    }
    const requiredFiles = [
      `${top}/bin/browxai`,
      `${top}/node/bin/node`,
      `${top}/node-LICENSE`,
      `${top}/LICENSE`,
      `${top}/THIRD_PARTY_NOTICES.md`,
      `${top}/sbom.cdx.json`,
      `${top}/app/package.json`,
      `${top}/app/dist/cli.js`,
    ];
    for (const req of requiredFiles) {
      const mode = fileModes.get(req);
      if (!mode || mode[0] !== "-") {
        console.error(`missing required regular file in archive: ${req}`);
        process.exit(1);
      }
    }
    for (const execFile of [`${top}/bin/browxai`, `${top}/node/bin/node`]) {
      const mode = fileModes.get(execFile);
      if (mode !== "-rwxr-xr-x") {
        console.error(`expected mode -rwxr-xr-x on ${execFile}, got ${mode}`);
        process.exit(1);
      }
    }
  ' "$list" "$vlist" "$top" || die "archive structural check failed for $archive"
}

extract_and_smoke() {
  local archive="$1" sbom_file="$2" top="$3" version="$4" arch="$5" smoke="$6"
  local ex root bad extra f host got
  ex="$(mktemp -d "$WORK/verify-extract.XXXXXX")"
  "$TAR" --no-same-owner --no-same-permissions -xzf "$archive" -C "$ex" \
    || die "extract check failed for $archive"
  extra="$(find "$ex" -mindepth 1 -maxdepth 1 ! -name "$top")"
  [ -z "$extra" ] || die "extract check: unexpected top-level entries in $archive: $extra"
  root="$ex/$top"
  [ -d "$root" ] || die "extract check: missing top-level directory $top in $archive"
  bad="$(find "$ex" -type l)"
  [ -z "$bad" ] || die "extract check: symlinks found after extracting $archive: $bad"
  for f in bin/browxai node/bin/node node-LICENSE LICENSE THIRD_PARTY_NOTICES.md sbom.cdx.json app/package.json app/dist/cli.js; do
    { [ -f "$root/$f" ] && [ ! -L "$root/$f" ]; } || die "extract check: missing regular file $f in extracted $archive"
  done
  for f in bin/browxai node/bin/node; do
    [ -x "$root/$f" ] || die "extract check: $f is not executable after extracting $archive"
  done
  cmp -s "$root/sbom.cdx.json" "$sbom_file" \
    || die "extract check: extracted sbom.cdx.json differs from $sbom_file"
  if [ "$smoke" = 1 ]; then
    host="$(uname -s)-$(uname -m)"
    if { [ "$host" = "Linux-x86_64" ] && [ "$arch" = x64 ]; } || { [ "$host" = "Linux-aarch64" ] && [ "$arch" = arm64 ]; }; then
      got="$("$root/bin/browxai" --version)" || die "smoke test: extracted bin/browxai --version failed"
      [ "$got" = "$version" ] || die "smoke test: extracted bin/browxai --version printed '$got', expected '$version'"
      note "smoke test ok: $got"
    else
      note "smoke test skipped: host $host cannot run a linux-$arch Node"
    fi
  fi
  rm -rf "$ex"
}

mkdir -p "$OUT"
OUT="$(cd -P -- "$OUT" && pwd -P)"
assemble "$WORK/stage1"
pack "$WORK/stage1" "$WORK/pack1.tar.gz"

if [ "$VERIFY" = 1 ]; then
  assemble "$WORK/stage2"
  pack "$WORK/stage2" "$WORK/pack2.tar.gz"
  cmp -s "$WORK/pack1.tar.gz" "$WORK/pack2.tar.gz" || die "two packs of the same inputs differ"
  note "reproducible: two packs are byte-identical"
fi

WROTE_OUT=1
cp "$WORK/pack1.tar.gz" "$OUT/$ART"
printf '%s  %s\n' "$(sha256_of "$OUT/$ART")" "$ART" >"$OUT/$ART.sha256"
cp "$WORK/stage1/$TOP/sbom.cdx.json" "$OUT/${TOP}.sbom.cdx.json"

verify_sha256_file "$OUT/$ART" "$OUT/$ART.sha256" "$ART"
verify_tarball_structure "$OUT/$ART" "$TOP"
extract_and_smoke "$OUT/$ART" "$OUT/${TOP}.sbom.cdx.json" "$TOP" "$VERSION" "$ARCH" "$SMOKE"
WROTE_OUT=0
note "wrote $OUT/$ART ($(wc -c <"$OUT/$ART" | tr -d ' ') bytes)"
