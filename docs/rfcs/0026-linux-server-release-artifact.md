# RFC 0026: Linux and server release artifact

**Date:** 2026-12-07
**Status:** Partly built. The release side (slices N2 and N5) shipped in 0.29.0: `scripts/linux/*`, `packaging/node-pins.json` and the Linux jobs in `.github/workflows/release.yml`. N6 shipped in part in 0.29.1: the `/install.sh` and `/install.sh.sha256` redirects (`website/public/_redirects`, `_headers`, `netlify.toml`) and the getting-started pages. The repository `README.md` does not mention the installer, and no first live release check is recorded. N3 (Linux tarball awareness in `browxai doctor` and `browxai runtime`, command-link target parity) and N4 (the tag-less container job) are built; the first run of the container job on `main` is not recorded yet. Where this text and the built jobs differ, sections 4.3, 5, 6, 8, 9 and 10.2 describe what was built. Closes the open Linux artifact, Node bundling, and release attestation items in [RFC 0024](0024-first-run-experience.md) section 15 and Unverified.
**Extends:** [RFC 0012](0012-signed-macos-app.md) (pinned Node bundling), [RFC 0015](0015-runtime-updates.md) (staged npm runtime and provenance pin), [RFC 0024](0024-first-run-experience.md) (section 15 Linux and server installer, slice S19).
**Release:** Lands after v0.28.0. Nothing in v0.28.0 changes.

---

## 1. Problem statement and decisions

[RFC 0024](0024-first-run-experience.md) section 15 (slice S19) ships `scripts/install.sh` for people installing browxai on Linux (`x64` and `arm64`) at a terminal without `sudo`. That script expects versioned `.tar.gz` archives, matching `.sha256` files, a versioned `install.sh` asset, and GitHub SLSA provenance attestations published by `.github/workflows/release.yml`, plus a stable latest-asset entry URL.

Today `.github/workflows/release.yml` builds and verifies `dist/`, checks reproducibility across two runners, generates `sbom.cdx.json`, creates the GitHub Release, publishes the package and workspace plugins to the npm registry via OIDC trusted publishing, builds the Linux `x64` and `arm64` release tarballs, stamps `install.sh`, attests provenance via `actions/attest-build-provenance`, and attaches the attested Linux assets to the GitHub Release.

This RFC defines the Linux release tarball format, the Node runtime bundling decision, deterministic build and architecture matrix rules, exact asset names and URLs, the `browxai.com/install.sh` redirect, the `release.yml` job additions, per-artifact SBOMs, coordination with `browxai runtime` and `browxai doctor`, threat-model controls, a tag-less CI container test plan, and ordered implementation slices.

### Decisions

| #   | Topic                                  | Decision                                                                                                                                                                                | Status          |
| --- | -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| D1  | Node runtime in the Linux tarball      | Bundle a pinned, SHA-256-verified official Node.js binary (`linux-x64` and `linux-arm64`) at `node/bin/node`, matching `scripts/macos/build-app.sh`. System Node is not required.       | Recommended     |
| D2  | Production `node_modules` layout       | Stage with `pnpm deploy --prod` using hoisted layout and zero symlinks so the tarball passes `scripts/install.sh`'s archive-safety check without exceptions.                            | Recommended     |
| D3  | Architecture matrix and libc floor     | `linux-x64` and `linux-arm64`, glibc >= 2.28 (matching official Node 26 Linux binaries). Alpine / musl is out of scope for v1.                                                          | Recommended     |
| D4  | Stable entry URL                       | `https://browxai.com/install.sh` via Netlify HTTP 302 redirect to `https://github.com/kalebteccom/browxai/releases/latest/download/install.sh`.                                         | Decided (owner) |
| D5  | `release.yml` trust and secret posture | Add build and attestation/release jobs after the registry publish job, using the same OIDC trust, `actions/attest-build-provenance`, `environment: release`, and zero secrets.          | Recommended     |
| D6  | Relationship to `browxai runtime`      | Both ship the same verified `dist/` with distinct on-disk layouts. `browxai doctor` and `browxai runtime` recognize Linux tarball installs cleanly; tarball auto-update is a follow-up. | Recommended     |

---

## 2. Tarball contents and Node runtime decision

### 2.1 Archive layout

Each release tarball extracts into a single top-level directory named `browxai-<VERSION>-linux-<arch>`:

```text
browxai-<VERSION>-linux-<arch>/
  bin/
    browxai                 # POSIX sh wrapper (mode 0755)
  node/
    bin/
      node                  # Pinned official Node.js ELF binary (mode 0755)
  app/
    package.json            # Root package.json (mode 0644)
    dist/                   # Exact dist/ artifact verified by release.yml reproducibility job
    node_modules/           # Production dependencies only, hoisted, zero symlinks
  LICENSE                   # Project license (mode 0644)
  THIRD_PARTY_NOTICES.md    # Dependency notices + bundled Node runtime notice (mode 0644)
  node-LICENSE              # Node.js LICENSE extracted from the official Node tarball (mode 0644)
  sbom.cdx.json             # Normalized per-artifact CycloneDX SBOM (mode 0644)
```

`scripts/install.sh`'s `find_payload_root()` accepts either a flat layout or a single top-level directory containing `bin/browxai`, copies the payload root into `${XDG_DATA_HOME:-$HOME/.local/share}/browxai/versions/<VERSION>`, points `current` at `versions/<VERSION>`, and points `bin/browxai` at `../current/bin/browxai`. Using the single top-level directory matches standard release tarballs if a user unpacks the archive manually.

### 2.2 The `bin/browxai` wrapper

`scripts/linux/wrappers/browxai` follows the same POSIX `sh` symlink-resolution pattern as `macos/wrappers/browxai` and `src/cli/runtime-shim.ts` (no `readlink -f`, bounded to 40 symlink hops, all expansions quoted):

1. Resolve `$0` through symlinks to locate `<version-dir>/bin/browxai`.
2. Derive `root=<version-dir>` (`cd -P -- "$(dirname -- "$self")/.." && pwd -P`).
3. Verify `<root>/node/bin/node` is executable and `<root>/app/dist/cli.js` exists; exit `127` with a plain stderr line if either is missing.
4. Set `BROWX_INSTALL_KIND=linux-tarball` and `BROWX_INSTALL_DIR` (resolved to the parent install directory when `<root>` sits under `.../versions/<VERSION>`) and `exec "$root/node/bin/node" "$root/app/dist/cli.js" "$@"`.

Using `exec` preserves stdin, stdout, stderr, PID, signals, and exit codes for MCP stdio servers, `browxai serve --socket`, and interactive CLI commands.

### 2.3 Bundling pinned Node vs requiring system Node >= 22

**Recommendation (D1): bundle a pinned, SHA-256-verified official Node.js binary inside each Linux tarball.**

| Factor                     | Bundled pinned Node (recommended)                                                                                               | Require system Node >= 22                                                                               |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Fresh Linux server / VM    | Works with `curl`, `tar`, and `sha256sum` alone; no Node pre-install needed.                                                    | Fails on stock Ubuntu 22.04/24.04, Debian 12, and RHEL 9 (default repos ship older or no Node).         |
| Alignment with RFC 0024 Q1 | Satisfies Q1 directly ("needs Node 22 before the npm route works").                                                             | Leaves the main install barrier unresolved.                                                             |
| Runtime consistency        | Exact version pinned with `macos/node-version.txt` (`26.15.1` today); zero `nvm`/`fnm` PATH drift in non-interactive MCP hosts. | Exposed to host Node upgrades, version managers, and missing `PATH` entries in systemd or SSH sessions. |
| Download size              | ~35 to 45 MB compressed `.tar.gz` per architecture.                                                                             | ~5 to 8 MB compressed `.tar.gz` (mostly `playwright-core` JS).                                          |
| libc compatibility         | Requires glibc >= 2.28 (Debian 10+, Ubuntu 20.04+, RHEL 8+, Amazon Linux 2023). No musl.                                        | Depends on whatever Node the host provides (works on Alpine if user installs Node 22).                  |
| Node security updates      | Ships on the next browxai release after bumping the shared Node pin file.                                                       | Follows the host OS or user Node manager cadence.                                                       |

**How `scripts/install.sh` checks it:** `check_node_if_needed()` in `scripts/install.sh` already supports both modes without modification:

1. If `${payload}/node/bin/node` (or `${payload}/bin/node`) is executable, `check_node_if_needed()` returns `0` immediately and does not look for system `node`.
2. If neither bundled binary exists and `${payload}/dist/cli.js` exists, it requires `node` on `PATH` with major version `>= 22`, failing with `installer.node-missing` ("browxai needs Node 22 or later. Install Node 22 first.") before writing to `${INSTALL_DIR}`.

With D1, official releases always populate `node/bin/node`, so fresh Linux servers with no Node succeed on the first run, while the fallback guard in `install.sh` stays intact for minimal or custom archives.

### 2.4 Shared Node version and SHA-256 pin file

When this RFC was written, `scripts/macos/build-app.sh` read the Node version from `macos/node-version.txt` (`26.13.1` at the time; `26.15.1` today), downloaded `SHASUMS256.txt` from `https://nodejs.org/dist/v<NODE_VERSION>/`, and checked the downloaded darwin tarball against `SHASUMS256.txt` (with optional `gpgv` verification when `BROWXAI_NODE_KEYRING` is set). It now checks the tarball against `packaging/node-pins.json`.

For CI builds of Linux release artifacts, relying solely on a live `SHASUMS256.txt` download leaves the build exposed if `nodejs.org` or its CDN is compromised during a release run. Slice N2 introduces a checked-in pin file, `packaging/node-pins.json`, reviewed through normal PR protection:

```json
{
  "version": "26.15.1",
  "tarballs": {
    "linux-x64": {
      "filename": "node-v26.15.1-linux-x64.tar.xz",
      "sha256": "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae"
    },
    "linux-arm64": {
      "filename": "node-v26.15.1-linux-arm64.tar.xz",
      "sha256": "47740c479c839dec174bfffccda8207540211c4d33031759fa168472f2fa6420"
    },
    "darwin-arm64": {
      "filename": "node-v26.15.1-darwin-arm64.tar.gz",
      "sha256": "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515"
    },
    "darwin-x64": {
      "filename": "node-v26.15.1-darwin-x64.tar.gz",
      "sha256": "e03baed9ebdf74d98987bff133984d3546458ace517fe6669c6e995ff0c61a32"
    },
    "win-x64": {
      "filename": "node-v26.15.1-win-x64.zip",
      "sha256": "d2547f11d5f9b9d227c73ae32ce7c47ea9acfdf1fe77421268909c5e0c37de1e"
    }
  }
}
```

`scripts/linux/build-tarball.sh` downloads the pinned tarball over HTTPS (`curl --proto '=https' --proto-redir '=https' --tlsv1.2 --fail`), verifies its SHA-256 against the committed `packaging/node-pins.json` entry AND against upstream `SHASUMS256.txt`, extracts only `<stem>/bin/node` and `<stem>/LICENSE` into an isolated temp directory, verifies `bin/node` is a regular file (not a symlink) whose `file -b` ELF header matches the target architecture, and copies it into `<stage>/node/bin/node`. `scripts/macos/build-app.sh` now checks each Node tarball against `packaging/node-pins.json` directly (guarded by `test/scripts/macos-release-guards.test.ts`), and `test/scripts/linux-release-workflow.test.ts` asserts `macos/node-version.txt` equals `packaging/node-pins.json#version`.

### 2.5 Production `node_modules` and zero-symlink invariant

`scripts/install.sh`'s `verify_and_extract_archive()` inspects `tar -tzf` and `tar -tvzf` before extraction and rejects any archive entry or symlink target that is empty, starts with `/`, or contains `..` (`is_unsafe_archive_path()`).

Default `pnpm deploy --prod` creates a `.pnpm` store with internal relative symlinks containing `../../` targets. Packing that tree directly causes `install.sh` to refuse the archive with `installer.archive-unsafe`.

`scripts/linux/build-tarball.sh` eliminates symlinks at build time. Steps 1 and 2 below are the original design. As built, the script takes only the lockfile from `pnpm deploy --legacy --prod`, runs a hoisted install from it, and copies `node_modules` from that install into `<stage>/app/`. pnpm 10 refuses `deploy` in this workspace without `--legacy`. It also writes the other workspace importers into that lockfile, so `scripts/trim-deploy-lockfile.mjs` keeps only the `.` importer before the install:

1. Run `npm_config_ignore_scripts=true pnpm --config.node-linker=hoisted --filter browxai deploy --prod "$DEPLOY"` from the checked-out lockfile.
2. Copy the verified `dist/` (from the `build` job artifact, never rebuilt ad hoc), root `package.json`, and `$DEPLOY/node_modules` into `<stage>/app/`.
3. Remove machine-specific or unused entries, matching `scripts/macos/build-app.sh`: all `.bin` directories under `app/node_modules`, plus `.modules.yaml`, `.package-lock.json`, `.pnpm/lock.yaml`, and `.pnpm-workspace-state*.json`.
4. Enforce hard fail-closed gates before packing:
   - **Zero symlinks:** `find "$STAGE" -type l` must return empty. Any symlink fails the build.
   - **Zero native addons in `node_modules`:** `find "$STAGE/app/node_modules" -type f \( -name '*.node' -o -name '*.so' -o -name '*.so.*' -o -name '*.dylib' \)` must return empty. Today's four production dependencies (`@modelcontextprotocol/sdk`, `playwright-core`, `rrweb`, `zod`) are pure JS; if a future dependency introduces native code, this gate forces an explicit design review.
   - **Forbidden content audit:** apply the same deny patterns as `scripts/audit-package-contents.mjs` to `app/dist/` and `app/package.json` (no `.map` sourcemaps, no test files, no `.env`/`.npmrc`/key files).

---

## 3. Architecture matrix and reproducibility

### 3.1 Target matrix

| Target        | `uname -m` values in `install.sh` | GitHub runner      | Node tarball arch | Expected `file -b node/bin/node` match |
| ------------- | --------------------------------- | ------------------ | ----------------- | -------------------------------------- |
| `linux-x64`   | `x86_64`, `amd64`                 | `ubuntu-24.04`     | `linux-x64`       | `ELF 64-bit LSB.*x86-64`               |
| `linux-arm64` | `aarch64`, `arm64`                | `ubuntu-24.04-arm` | `linux-arm64`     | `ELF 64-bit LSB.*ARM aarch64`          |

Using native GitHub-hosted runners (`ubuntu-24.04` and `ubuntu-24.04-arm`) lets each matrix job run a real smoke test (`<stage>/bin/browxai --version`) against the bundled Node binary with no QEMU layer. If `ubuntu-24.04-arm` is unavailable on a given repository plan, the `arm64` matrix entry falls back to cross-assembling on `ubuntu-24.04` (safe because `app/node_modules` has zero native code and `node/bin/node` is prebuilt) with ELF-header verification and optional `qemu-aarch64-static` smoke testing.

**libc floor:** official Node 26 Linux builds link dynamically against glibc >= 2.28 and `libstdc++` >= 6.0.25. Alpine Linux and other musl-based distributions are explicitly unsupported by the tarball installer in v1; users on Alpine install the npm package or use a glibc-based container image.

**System libraries (prerequisites).** The official `node-v26.13.1-linux-x64` binary lists these shared libraries as needed (read from its ELF dynamic section on 2026-12-11): `libatomic.so.1`, `libstdc++.so.6`, `libgcc_s.so.1`, and the glibc set (`libc`, `libm`, `libdl`, `libpthread`, with symbol versions up to `GLIBC_2.28`). A minimal image can lack any of them. `libatomic` is the one that bites: it ships as `libatomic1` on Debian and Ubuntu and `libatomic` on Fedora and RHEL, and a fresh `debian:bookworm-slim` does not have it. The installer therefore runs the staged `node --version` before it moves `current`. A missing library fails the install with the library and package named, and any other start failure prints Node's own message. Either way it exits 1, removes what it staged and leaves an earlier install as it was.

**Finding, 2026-12-11.** The first run of `linux-artifact-dry-run.yml` on `main` (run 48795396179, merge `e9dd8bcb`) installed cleanly in `debian:bookworm-slim` and every install check passed, then `node/bin/node` failed with `libatomic.so.1: cannot open shared object file` (exit 127). `install.sh` had reported success for a Node that could not start. The check above and a container scenario that installs without `libatomic` first, then with it, close that gap.

**Another pinned build.** The unofficial `node-v26.13.1-linux-x64-glibc-217` build (`unofficial-builds.nodejs.org`) lists only the glibc set as needed (`libc`, `libm`, `libdl`, `libpthread`, `ld-linux`, up to `GLIBC_2.17`), so it would avoid `libatomic`, `libstdc++` and `libgcc_s` and lower the glibc floor. It is outside the official `nodejs.org/dist` release and its signed `SHASUMS256.txt`, so switching needs its own decision on trust and on the pin process in `RELEASING.md`. This change keeps the official build.

### 3.2 Deterministic packing and double-build verification

Reproducibility covers two layers:

1. **Compiled JS (`dist/`):** `build-linux-artifact` downloads the `dist` artifact uploaded by `build` after the independent `reproducibility` job in `release.yml` confirms two separate runners produced byte-identical `dist/` trees.
2. **Tarball assembly:** `scripts/linux/build-tarball.sh` produces byte-identical `.tar.gz` output from identical inputs:
   - `LC_ALL=C` and `TZ=UTC`.
   - `SOURCE_DATE_EPOCH` pinned to the tagged commit timestamp (`git log -1 --format=%ct`), or an explicit `--source-date-epoch` flag in tests.
   - Normalized modes before packing: `chmod -R u+rwX,go-w,go+rX "$STAGE"`, explicit `0755` on `bin/browxai` and `node/bin/node`, `0644` on license, notice, and SBOM files.
   - GNU `tar` invocation:
     ```sh
     tar --format=gnu --sort=name --mtime="@${SOURCE_DATE_EPOCH}" \
       --owner=0 --group=0 --numeric-owner -C "$PACK_PARENT" "$TOP_DIR" \
       | gzip -n -9 > "$OUT_TARBALL"
     ```
     `gzip -n` omits the original filename and timestamp from the gzip header.
   - **Double-pack gate:** in CI (`build-linux-artifact` and PR dry-run), `build-tarball.sh --verify-reproducible` packs into two separate temporary staging directories and compares the resulting `.tar.gz` files with `cmp -s`. Any byte difference fails the job before attestation or release upload.

---

## 4. Artifact naming, checksums, and URLs

Every filename, URL, checksum format, and attestation parameter matches the constants pinned in `scripts/install.sh`:

```sh
DEFAULT_VERSION="0.28.0" # stamped to <VERSION> by stage-installer.sh
RELEASE_ORIGIN="https://github.com/kalebteccom/browxai/releases/download"
ARTIFACT_PREFIX="browxai"
ARTIFACT_EXT="tar.gz"
ATTESTATION_REPO="kalebteccom/browxai"
ATTESTATION_WORKFLOW="kalebteccom/browxai/.github/workflows/release.yml"
```

### 4.1 GitHub Release assets for tag `v<VERSION>`

| Asset filename                                | Producer job           | Attested via SLSA | Purpose                                                          |
| --------------------------------------------- | ---------------------- | ----------------- | ---------------------------------------------------------------- |
| `browxai-<VERSION>-linux-x64.tar.gz`          | `build-linux-artifact` | Yes               | Self-contained Linux x64 release archive                         |
| `browxai-<VERSION>-linux-x64.tar.gz.sha256`   | `build-linux-artifact` | No (checksum)     | SHA-256 digest checked by `install.sh`                           |
| `browxai-<VERSION>-linux-arm64.tar.gz`        | `build-linux-artifact` | Yes               | Self-contained Linux arm64 release archive                       |
| `browxai-<VERSION>-linux-arm64.tar.gz.sha256` | `build-linux-artifact` | No (checksum)     | SHA-256 digest checked by `install.sh`                           |
| `install.sh`                                  | `stage-linux-installer` | Yes               | Version-stamped installer script (`DEFAULT_VERSION="<VERSION>"`) |
| `install.sh.sha256`                           | `stage-linux-installer` | No (checksum)     | SHA-256 digest for the inspect-first path in docs                |
| `browxai-<VERSION>-linux-x64.sbom.cdx.json`   | `build-linux-artifact` | Yes               | Per-artifact CycloneDX SBOM (npm prod deps + bundled Node x64)   |
| `browxai-<VERSION>-linux-arm64.sbom.cdx.json` | `build-linux-artifact` | Yes               | Per-artifact CycloneDX SBOM (npm prod deps + bundled Node arm64) |
| `sbom.cdx.json`                               | `sbom` (existing)      | Existing flow     | Workspace CycloneDX SBOM (unchanged)                             |

### 4.2 Exact URLs

- Versioned tarball: `https://github.com/kalebteccom/browxai/releases/download/v<VERSION>/browxai-<VERSION>-linux-<arch>.tar.gz`
- Versioned tarball checksum: `https://github.com/kalebteccom/browxai/releases/download/v<VERSION>/browxai-<VERSION>-linux-<arch>.tar.gz.sha256`
- Versioned installer: `https://github.com/kalebteccom/browxai/releases/download/v<VERSION>/install.sh`
- Versioned installer checksum: `https://github.com/kalebteccom/browxai/releases/download/v<VERSION>/install.sh.sha256`
- Latest GitHub installer asset: `https://github.com/kalebteccom/browxai/releases/latest/download/install.sh`
- Stable project entry URL (section 5): `https://browxai.com/install.sh`

### 4.3 Checksum format and `install.sh` stamping

- **`.sha256` format:** generated with `sha256sum <basename>` inside the asset directory, producing `<64 lowercase hex>  <basename>\n`. This matches both `sha256sum -c` for manual users and `parse_expected_sha256()` in `scripts/install.sh` (which reads field 1 as 64 lowercase hex characters).
- **Stamping:** `RELEASING.md` step 3 establishes `package.json#version` as the single version constant in the repository. The `stage-linux-installer` job runs `scripts/linux/stage-installer.sh` on a copy of `scripts/install.sh`. It sets `DEFAULT_VERSION="<VERSION>"` and, from the two `.sha256` files `build-linux-artifact` wrote, `DEFAULT_SHA256_X64` and `DEFAULT_SHA256_ARM64`, so the installer pins its own tarballs and skips the unpinned-checksum warning. It needs both tarballs, so it runs after the build matrix and not inside the x64 job. It refuses a version that is not strict `X.Y.Z`, validates the stamped file with `sh -n`, and emits `install.sh` and `install.sh.sha256`. Prerelease tags build no Linux files at all, because `is_valid_version()` in the installer accepts only `X.Y.Z`. The stamped `install.sh` is attested like the tarballs, so users can verify both `install.sh.sha256` and `gh attestation verify install.sh`.
- **Attestation flag alignment:** `scripts/install.sh` calls:
  ```sh
  gh attestation verify "$_vd_art" \
    --repo "$ATTESTATION_REPO" \
    --signer-workflow "$ATTESTATION_WORKFLOW" \
    --source-ref "refs/tags/v${VERSION}"
  ```
  `gh attestation verify --help` documents `--signer-workflow` as `[host/]<owner>/<repo>/<path>/<to>/<workflow>`, with no `https://` scheme. `scripts/install.sh` sets `ATTESTATION_WORKFLOW="kalebteccom/browxai/.github/workflows/release.yml"`, which is that form with the host left out (gh then assumes `github.com`), so no change to the script was needed. Slice N4 pins it twice. `test/scripts/check-signer-workflow.sh` fails when the value carries a URL scheme, names another repository or points at a workflow file this checkout does not have, and it runs the real `gh attestation verify --help` in CI to fail when `gh` stops documenting the flag in that form. The stub `gh` in the container test refuses a `--signer-workflow` with a scheme or any value other than `release.yml` of this repository, so the exact call `install.sh` makes is checked on every run. A real Sigstore bundle is not part of CI. The first live release check (section 10.3) covers that.

---

## 5. Stable latest-asset URL (`browxai.com/install.sh`)

Per the owner's decision (D4), the public stable entry URL for Linux and server installs is `https://browxai.com/install.sh`. The Netlify `/install.sh` and `/install.sh.sha256` `302!` redirects are live in `website/public/_redirects` (with `Cache-Control: no-store` in `website/public/_headers` and getting-started docs pointing at `browxai.com/install.sh`). The repository `README.md` update and first live release verification remain open.

### 5.1 Netlify redirect configuration

Add two forced HTTP `302` redirect rules to `website/public/_redirects`:

```text
# Stable Linux/server installer entry points (RFC 0026).
# HTTP 302 ensures clients and proxies resolve GitHub's latest non-prerelease tag dynamically.
/install.sh         https://github.com/kalebteccom/browxai/releases/latest/download/install.sh         302!
/install.sh.sha256  https://github.com/kalebteccom/browxai/releases/latest/download/install.sh.sha256  302!
```

And add explicit no-cache headers for those paths in `website/public/_headers`:

```text
/install.sh
  Cache-Control: no-store

/install.sh.sha256
  Cache-Control: no-store
```

### 5.2 Properties of the redirect

- **HTTP `302`, never `301`:** prevents browsers, corporate proxies, and CDN edges from caching a permanent target.
- **No per-release site deploy:** `RELEASING.md` notes that Netlify does not auto-deploy on pushes to `main`. Because the redirect targets GitHub's `/releases/latest/download/install.sh`, the redirect rule deploys once via `pnpm docs:build && pnpm docs:deploy` (slice N6) and automatically follows every future stable release without another Netlify deploy.
- **Prerelease safety:** the Linux jobs in `release.yml` skip any tag containing `-`, so no `install.sh` or tarball is attached to a prerelease, and GitHub's `/releases/latest/download/` endpoint never resolves to one.
- **Host allowlist compatibility:** `browxai.com` is already on `is_allowed_host()` in `scripts/install.sh`, along with `github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`, and `github-releases.githubusercontent.com`.
- **Inspect-first documentation:** slice N6 updates `README.md` and `website/src/content/docs/getting-started.md` to use `https://browxai.com/install.sh` with `--proto '=https' --proto-redir '=https' --tlsv1.2` and `-w '%{url_effective}\n'` on the inspect-first command so users see the resolved GitHub asset host before running `sh install.sh`.

---

## 6. `.github/workflows/release.yml` job structure

Slice N5 implements these changes in `.github/workflows/release.yml`. Section 6.3 describes the jobs as built.

### 6.1 Job graph

```mermaid
flowchart LR
  checkTag["check-tag (on main, semver, matches package.json)"] --> build["build (test, keystone, upload dist)"]
  build --> repro["reproducibility (diff dist)"]
  build --> sbom["sbom (cdxgen, upload sbom)"]
  repro --> createRel["create-release (GitHub Release + sbom.cdx.json)"]
  sbom --> createRel
  repro --> pub["publish (registry OIDC, release env)"]
  repro --> pubPlug["publish-plugins (registry OIDC, release env)"]
  repro --> buildLinux["build-linux-artifact (matrix: x64, arm64)"]
  buildLinux --> stage["stage-linux-installer (stamp install.sh)"]
  pub --> attest["attest-linux-release (attest, release env)"]
  createRel --> attest
  buildLinux --> attest
  stage --> attest
  attest --> pubLinux["publish-linux-release (upload, release env)"]
```

### 6.2 Job 1: `build-linux-artifact`

- **Trigger / dependencies:** `needs: [build, reproducibility]`. Runs only on `v*.*.*` tag pushes after `build` (typecheck, unit tests, keystone tests) and `reproducibility` pass.
- **Runner matrix:** `strategy.fail-fast: false`, matrix entries `{ arch: x64, runner: ubuntu-24.04 }` and `{ arch: arm64, runner: ubuntu-24.04-arm }`.
- **Permissions:** `contents: read` only. No `id-token`, no `attestations`, no `contents: write`.
- **Cache and script hygiene:** `persist-credentials: false`, no `cache: pnpm` (keeping `release.yml`'s cache-poisoning defense), `npm_config_ignore_scripts=true`, every action pinned by full commit SHA (matching existing pins in `release.yml` and `helpers.yml`).
- **Steps:**
  1. Checkout the tag (`actions/checkout@11d5960a326750d5838078e36cf38b85af677262`).
  2. Set up `pnpm` (`pnpm/action-setup@fc06bc1257f339d1d5d8b3a19a8cae5388b55320`) and Node 26 (`actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020`, no cache).
  3. Install workspace dependencies with `pnpm install --frozen-lockfile --ignore-scripts`.
  4. Download the verified `dist` artifact (`actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093`) into `${{ runner.temp }}/release-dist`.
  5. Verify the downloaded `dist` manifest SHA-256 matches `needs.reproducibility.outputs.dist-manifest-sha256` and assert zero symlinks before copying it into `${GITHUB_WORKSPACE}/`.
  6. Verify `package.json#version` equals `${GITHUB_REF_NAME#v}`.
  7. Run `scripts/linux/build-tarball.sh --arch "${{ matrix.arch }}" --verify-reproducible --out release-linux` (downloads pinned Node binary, verifies against `packaging/node-pins.json` and `SHASUMS256.txt`, stages hoisted zero-symlink prod `node_modules`, builds per-artifact CycloneDX SBOM, double-packs and checks `cmp -s`, runs native `bin/browxai --version` smoke test, writes `.tar.gz`, `.tar.gz.sha256`, and `.sbom.cdx.json`).
  8. Upload `release-linux/` via `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` (`retention-days: 1`, `if-no-files-found: error`). Stamping `install.sh` is a separate job, `stage-linux-installer` (`contents: read`), which needs both matrix outputs and runs `scripts/linux/stage-installer.sh --version "${VERSION}" --release-dir release-linux --out linux-installer`. Both jobs run for stable tags only (`if: ${{ !contains(github.ref_name, '-') }}`).

### 6.3 Jobs 2 and 3: `attest-linux-release` and `publish-linux-release`

No single job holds the OIDC token and write access to the Release. Signing and uploading are two jobs, both behind `environment: release` and both guarded by `if: ${{ !contains(github.ref_name, '-') }}`.

**`attest-linux-release`**

- **Dependencies:** `needs: [publish, create-release, build-linux-artifact, stage-linux-installer]`. Waiting on `publish` means a version that failed to reach the registry gets no orphan tarballs. Waiting on `create-release` means the GitHub Release for `v<VERSION>` already exists.
- **Permissions:** `contents: read`, `id-token: write`, `attestations: write`.
- **Work:** no checkout and no repository script. It downloads the staged files, checks that exactly the eight expected files are present, verifies every `.sha256`, checks that the stamped `install.sh` embeds both tarball digests, runs `actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8` (v4.2.2, also pinned in `helpers.yml`) over the tarballs, `install.sh` and the SBOMs, then uploads the files as the artifact `linux-attested` and exports the SHA-256 of their `sha256sum` listing as the job output `manifest-sha256`.

**`publish-linux-release`**

- **Dependencies:** `needs: attest-linux-release`.
- **Permissions:** `contents: write` and nothing else. No OIDC token, no attestation access.
- **Work:** downloads `linux-attested`, recomputes the listing digest and fails unless it equals `needs.attest-linux-release.outputs.manifest-sha256` (a job output, which the artifact store cannot alter), verifies the `.sha256` files again, refuses to overwrite a Linux asset the Release already has (matching `helpers.yml`), and attaches the files with `softprops/action-gh-release@3bb12739c298aeb8a4eeaf626c5b8d85266b0e65` (v2.6.2) and `fail_on_unmatched_files: true`. It sets no `prerelease:` input, since a prerelease tag never reaches it.

**Both:** zero repository secrets. They use only the short-lived `GITHUB_TOKEN` and the Actions OIDC token. The header comment in `release.yml` lists the exact set of jobs holding `id-token: write`: `publish`, `publish-plugins` and `attest-linux-release`.

---

## 7. SBOM (`sbom.cdx.json` and per-artifact SBOMs)

Today `pnpm sbom` runs `cdxgen -t pnpm -o sbom.cdx.json --no-recurse .` in the `sbom` job and attaches `sbom.cdx.json` to the GitHub Release. That SBOM reflects `pnpm-lock.yaml` only; it omits the bundled Node.js runtime binary inside each Linux tarball.

Slice N2 adds a small deterministic Node script (`scripts/linux/gen-artifact-sbom.mjs`) invoked by `build-tarball.sh`:

1. Walks `<app>/node_modules` directly (including nested `node_modules` and scoped `@org/pkg` directories) and records each production package's `name`, `version`, `purl`, and `licenses` (does not invoke `cdxgen`).
2. Appends an explicit CycloneDX component for the bundled Node binary:
   - `type`: `"application"`
   - `bom-ref`: `"pkg:generic/nodejs@<NODE_VERSION>?os=linux&arch=<arch>"`
   - `name`: `"node"`
   - `version`: `"<NODE_VERSION>"`
   - `purl`: `"pkg:generic/nodejs@<NODE_VERSION>?os=linux&arch=<arch>"`
   - `hashes`: `[{ "alg": "SHA-256", "content": "<sha256 of node/bin/node>" }]`
   - `licenses`: `[{ "license": { "id": "MIT" } }]`
   - `externalReferences`: `[{ "type": "distribution", "url": "https://nodejs.org/dist/v<NODE_VERSION>/<tarball>", "hashes": [{ "alg": "SHA-256", "content": "<sha256 of downloaded Node tarball>" }] }]`
3. Normalizes non-deterministic fields so the SBOM never breaks tarball reproducibility:
   - Sets `metadata.timestamp` to the UTC ISO-8601 form of `SOURCE_DATE_EPOCH`.
   - Emits `specVersion: "1.5"`, omits random UUID `serialNumber`, and sorts `components` by `purl`.
4. Writes the normalized SBOM both:
   - Inside the tarball at `<root>/sbom.cdx.json` (for offline auditing, mirroring `scripts/macos/build-app.sh`), and
   - As a sibling release asset `browxai-<VERSION>-linux-<arch>.sbom.cdx.json` (for pre-download vulnerability scanning), attested alongside the tarball.

The existing top-level `sbom.cdx.json` remains unchanged for npm consumers.

---

## 8. Relationship to the runtime updater and `browxai runtime`

The codebase's runtime updater lives under `src/cli/runtime*.ts` and `src/cli/doctor-runtime.ts` (not `src/runtime/`). Comparing the three distribution paths clarifies boundaries:

| Property           | macOS `Browxai.app` (RFC 0012)                     | Linux release tarball (RFC 0026)                            | `browxai runtime` (RFC 0015)                                   |
| ------------------ | -------------------------------------------------- | ----------------------------------------------------------- | -------------------------------------------------------------- |
| Default root       | `/Applications/Browxai.app`                        | `${XDG_DATA_HOME:-$HOME/.local/share}/browxai`              | `~/.browxai-runtime` (`BROWX_RUNTIME_DIR`)                     |
| Ownership marker   | Signed app bundle (`runningAppBundle()`)           | `.browxai-managed` + `versions/<v>/app/dist/cli.js`         | `layout.json` (`schemaVersion: 1`)                             |
| Bundled Node       | Yes (`Contents/Resources/node/bin/node`, no `npm`) | Yes (`node/bin/node`, no `npm`)                             | No (records host `node` in `node-path`; requires `npm-cli.js`) |
| Launcher / wrapper | `Contents/Resources/bin/browxai` -> Swift launcher | `bin/browxai` -> `../current/bin/browxai` -> bundled Node   | `bin/browxai` (`SHIM_TEXT`) -> host Node                       |
| Upgrade mechanism  | `brew upgrade --cask browxai`                      | Re-run `install.sh` (atomic `current` swap, cleans old)     | `browxai runtime update` + background `systemd`/launchd timer  |
| Provenance check   | Apple Developer ID + notarization + cask SHA-256   | `.sha256` + `gh attestation verify` (SLSA v1, repo/tag pin) | `npm audit signatures` + `src/cli/runtime-provenance.ts` pin   |
| Compiled `dist/`   | Same `dist/` from release tag                      | Same `dist/` from `release.yml` `reproducibility` gate      | Same `dist/` published to npm by `release.yml` `publish` job   |

### Required coordination (slice N3, built)

Built as described below. `src/cli/linux-tarball.ts` holds the detector (`linuxTarballInstall()`), which `doctor`, `runtime` and the tests share. It reads the real path of `cli.js` (`<install>/versions/<v>/app/dist/cli.js`) or the wrapper's `BROWX_INSTALL_KIND` and `BROWX_INSTALL_DIR`, and either way needs the installer's `.browxai-managed` marker. The variables count only when the process is not an npm package, so a child that inherits them is not taken for a tarball. The `doctor` row is checked before the npm runtime row. Command-link parity is `isBrowxaiLinkTarget(target, runtimeDirs, installDirs)` in `src/setup/command-link.ts`, with `linuxTarballInstallDirs()` mirroring `resolve_data_home` in the installer. `test/scripts/command-link-parity.test.ts` runs the installer's own `is_browxai_link_target` in `sh` over a table of targets and compares each answer with the TypeScript one. The Swift and C# ports take no `installDirs`, because they never see a Linux install.

1. **`browxai doctor` (`src/cli/doctor-runtime.ts`):** Today `runtimeRow()` checks `runningAppBundle()` first, then `runtimeRoot()` (`versions/<v>/node_modules/browxai/dist/cli.js` + `layout.json`), and otherwise prints `not running from a browxai runtime. Client entries that name <selfCli> don't update` with `enable: "browxai runtime install"`. On a Linux tarball install, suggesting `browxai runtime install` is misleading because the bundled `node` has no sibling `npm-cli.js` (`npmContext()` in `src/cli/runtime-install.ts` fails immediately). Slice N3 adds a `linuxTarballRoot()` detector (checking `BROWX_INSTALL_KIND=linux-tarball` + `.browxai-managed` or `versions/<v>/app/dist/cli.js` + sibling `../../.browxai-managed`) so `doctor` emits an informational `runtime` row:
   - `ok: true, info: true, detail: "Linux release tarball (<version>). Upgrade by re-running install.sh."`
2. **`browxai runtime <verb>` (`src/cli/runtime.ts`):** Today `runRuntime()` refuses inside the signed macOS app with exit code `2` and `APP_MESSAGE`. Slice N3 adds the matching guard for Linux tarball installs when `BROWX_RUNTIME_NODE` is not set: exit `2` with a plain message stating that this copy is a Linux release tarball install, upgrades happen by re-running `install.sh`, and users who want an npm-managed runtime on a host with system Node + npm can set `BROWX_RUNTIME_NODE` or install via npm.
3. **Command-link parity (`src/setup/command-link.ts` and `scripts/install.sh`):** `scripts/install.sh`'s `is_browxai_link_target()` already recognizes `${INSTALL_DIR}/bin/browxai`, `${INSTALL_DIR}/current/bin/browxai`, `${INSTALL_DIR}/versions/*/bin/browxai`, `*/.browxai-runtime/bin/browxai`, `*/node_modules/browxai/dist/cli.js`, and `*.app/Contents/Resources/bin/browxai`. Slice N3 ensures `src/setup/command-link.ts` (and its probe helper) recognizes `${XDG_DATA_HOME:-$HOME/.local/share}/browxai/{bin,current/bin,versions/*/bin}/browxai` as a `browxai` target so switching between npm runtime and Linux tarball replaces the `PATH` symlink cleanly without false `shadowed` errors.

**Follow-up (explicitly out of scope for v1):** extending `browxai runtime update` with a GitHub Release tarball provider so Linux tarball installs can opt into unattended background updates, 24-hour soak, and `browxai runtime rollback` without requiring `npm`.

---

## 9. Threat model

[RFC 0024](0024-first-run-experience.md) section 15.4 added installer-side rows I1 to I4 to `docs/threat-model.md`. Slice N5 adds build-and-distribution rows L1 to L7 to cover the release pipeline and artifact integrity:

| #   | Threat                                                                             | Control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Residual                                                                                                                                                                                                                                                           |
| --- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| L1  | Compromised `nodejs.org` mirror or CDN during CI tarball build                     | `packaging/node-pins.json` commits the exact Node version and per-arch SHA-256 digests under branch protection and code review. The pin is the control: `build-tarball.sh` fails when the download does not match it, extracts only `bin/node` and `LICENSE`, and checks the ELF machine header. It also compares the download with `SHASUMS256.txt`, which shares an origin with the tarball and so adds no independent check.                                                          | A compromised upstream release that a reviewer approves in a pin change enters the tarball. A pin bump verifies `SHASUMS256.txt.asc` against the Node release keys (steps in `RELEASING.md`).                                                                      |
| L2  | Tampered tarball or `install.sh` uploaded after build (stolen token or repo admin) | `attest-linux-release` signs SLSA v1 provenance via `actions/attest-build-provenance` bound to `kalebteccom/browxai`, `.github/workflows/release.yml`, and `refs/tags/v<VERSION>`. `publish-linux-release`, a separate job without the OIDC token, uploads only files whose listing digest equals the one the attest job recorded. `install.sh` verifies the embedded digest (or `.sha256`) and runs `gh attestation verify` pinned to repo, workflow, and tag whenever `gh` is present. | `.sha256` sits in the same release as the tarball, so it catches transport corruption and truncation only; SLSA provenance catches release tampering. On hosts without `gh`, `install.sh` warns loudly that provenance was not checked.                            |
| L3  | PR-reachable OIDC exposure or dependency cache poisoning in `release.yml`          | Tag-only trigger (`v*.*.*`), workflow-level `permissions: {}`, `id-token: write` only on the two registry jobs and `attest-linux-release`, all behind `environment: release` with zero repository secrets. The attest job holds `contents: read` and the upload job `contents: write` with no OIDC token, so no job has both. No `cache: pnpm`, `npm_config_ignore_scripts=true`, full-SHA action pins.                                                                                  | A compromised maintainer account that can push tags and approve `environment: release` can still cut a release (same trust boundary as `docs/threat-model.md`).                                                                                                    |
| L4  | Non-deterministic archive build hiding injected files                              | `dist/` is diffed across two independent runners (`reproducibility` job). `build-tarball.sh --verify-reproducible` packs twice in one job with pinned `SOURCE_DATE_EPOCH`, normalized modes/uid/gid, and `gzip -n -9` and fails on any `cmp -s` mismatch.                                                                                                                                                                                                                                | The double pack catches tar and gzip nondeterminism within one job only. The cross-runner comparison covers `dist/` only; `node_modules`, the Node binary and the packing are not rebuilt on a second runner. Host kernel and libc are outside the tarball digest. |
| L5  | Archive path traversal or symlink escape on extraction                             | `build-tarball.sh` uses hoisted `node_modules` and fails on any symlink in the staged tree, any native addon under `node_modules`, a sourcemap or test file in `dist/`, and any secret-shaped file (`.env`, `.npmrc`, key and certificate files) in `app/` outside `node_modules`. `install.sh` independently inspects `tar -tzf` and `tar -tvzf` and rejects `/`, `..`, or unsafe symlinks before unpacking.                                                                            | None within the archive extraction boundary. Files inside third-party packages are not scanned for secret-shaped names.                                                                                                                                            |
| L6  | Redirect hijacking on `https://browxai.com/install.sh`                             | Live in `website/public/_redirects` and `website/public/_headers` (slice N6 partial): HTTPS-only `302!` redirects with `Cache-Control: no-store` to GitHub's `/releases/latest/download/install.sh`. `install.sh` enforces its fixed host allowlist on every artifact fetch.                                                                                                                                                                                                      | A compromised Netlify account or DNS could redirect the one-line `curl \| sh` path before `install.sh` runs. The inspect-first path and `gh attestation verify install.sh` detect it.                                                                  |
| L7  | Prerelease leaking onto `latest` or silent overwrite of published assets           | The Linux jobs skip prerelease tags (`*-*`), so no Linux asset is attached to a prerelease and GitHub's `latest` pointer never moves for one. `publish-linux-release` refuses to overwrite existing Linux assets on a published release.                                                                                                                                                                                                                                                 | Deleting and re-creating a tag still requires tag-protection rules on GitHub.                                                                                                                                                                                      |

### Embedded hashes vs `.sha256` + SLSA attestation

Two distinct integrity layers serve two different boundaries:

- **Committed hashes (`packaging/node-pins.json`)** pin an _upstream third-party input_ (the official Node.js tarball) before our CI trusts it. That prevents a compromised Node mirror from poisoning our release output.
- **Release `.sha256` files, embedded digests and SLSA provenance attestations** protect _our own release outputs_ (`browxai-<V>-linux-<arch>.tar.gz` and `install.sh`) from build to user. The stamped `install.sh` embeds both tarball digests. That is not circular, because the stamp runs after the tarballs are built and the stamped script is itself attested. A user who gets `install.sh` through `gh attestation verify`, or compares `install.sh.sha256` out of band, gets pinned tarball digests. `gh attestation verify` against Sigstore's transparency log covers the case where `gh` is installed.

---

## 10. Test plan

### 10.1 Unit and static checks (PR CI, every push)

- `shellcheck` on `scripts/linux/build-tarball.sh`, `scripts/linux/stage-installer.sh`, `scripts/linux/wrappers/browxai`, and `scripts/install.sh`.
- Pin-consistency unit test: validates `packaging/node-pins.json` schema (semver `>= 22`, 64-hex SHA-256 per target, matching `macos/node-version.txt`).
- Contract parity test: verifies `build-tarball.sh` output filenames, `.sha256` format, and `stage-installer.sh` stamping match `scripts/install.sh` constants (`ARTIFACT_PREFIX`, `ARTIFACT_EXT`, `DEFAULT_VERSION`).
- SBOM unit test: validates `gen-artifact-sbom.mjs` output against CycloneDX structure, checks presence of the `node` component with matching SHA-256, and asserts two runs with identical `SOURCE_DATE_EPOCH` produce byte-identical JSON.
- `src/cli/doctor-runtime.test.ts`, `src/cli/runtime.test.ts`, and `src/setup/command-link.test.ts` cases for Linux tarball detection, refusal message, and link-target recognition.

### 10.2 Tag-less dry-run tarball build + clean-container E2E (PR CI, zero secrets)

A dedicated CI job runs without creating any tag, minting any OIDC token, or touching GitHub Releases. As built (`.github/workflows/linux-artifact-dry-run.yml`) it runs on `main` pushes that touch the Linux artifact files and on `workflow_dispatch`, not on pull requests, because the Actions budget is limited. It builds x64 only; the arm64 build and the real-`gh` bundle check are not part of it. `test/scripts/linux-installer-container.sh` runs steps 4 to 6 with one named container (`debian:bookworm-slim`, no Node, npm or sudo, a non-root user), `python3` serving the files over loopback HTTPS, and the checks in `test/scripts/linux-installer-container/run-in-container.sh`. Its `doctor --json` check asserts the `runtime`, `node` and `build` rows and records the exit code, since rows that depend on the box (browsers, the Chromium sandbox) can fail in a bare container. It also runs the stamped installer from `stage-installer.sh` (with a stand-in arm64 digest) to check the embedded-digest path:

1. Build `dist/` normally (`pnpm build`).
2. Run `scripts/linux/build-tarball.sh --arch x64 --verify-reproducible --out out/` (and on `ubuntu-24.04-arm` when enabled) using the current `package.json` version (e.g. `0.37.0`) and `SOURCE_DATE_EPOCH=$(git log -1 --format=%ct)`.
3. Run `scripts/linux/stage-installer.sh --version <VERSION> --release-dir out/ --out out/`.
4. Assert artifact invariants:
   - `cmp -s` double-pack reproducibility passed.
   - `tar -tvzf` contains zero `l` (symlink) entries and zero `..` or leading `/` paths.
   - `app/node_modules/` contains zero `.node` or `.so` binaries and zero `.bin` directories.
   - `sha256sum -c` passes for the tarball and `install.sh`.
   - `browxai-<VERSION>-linux-x64.sbom.cdx.json` validates and matches the embedded `sbom.cdx.json`.
5. Launch a clean minimal Linux container (such as `debian:bookworm-slim` with `curl`, `ca-certificates`, `tar`, `gzip`, `coreutils`, a non-root user, NO system `node`, NO `npm`, NO `sudo`):
   - Serve `out/` from a local HTTPS server inside the test network using an ephemeral test CA certificate (stub trust root) passed via `CURL_CA_BUNDLE`, with container `/etc/hosts` mapping `github.com` to `127.0.0.1` so `scripts/install.sh` runs **unmodified** (no origin-override environment variable added to `install.sh`).
   - Place a stub `gh` binary on `PATH` that validates the exact `gh attestation verify` arguments (`--repo`, `--signer-workflow`, `--source-ref`) and tests both pass and fail modes (and run a companion offline test with real `gh attestation verify --bundle <fixture> --custom-trusted-root <stub-root>` to catch flag-syntax drift such as the `--signer-workflow` `https://` prefix).
6. Assert container E2E outcomes:
   - `sh install.sh --dry-run` exits `0` and creates nothing under `$HOME`.
   - `sh install.sh` downloads tarball and `.sha256`, verifies SHA-256 and stub provenance, unpacks without `installer.archive-unsafe`, skips system Node check because `node/bin/node` is present, installs under `~/.local/share/browxai`, and links `~/.local/bin/browxai`.
   - `browxai --version` runs on the bundled Node (with `command -v node` failing in the container) and prints `<VERSION>`.
   - `browxai doctor --json` exits `0` and reports the `runtime` row as a Linux release tarball install.
   - `browxai runtime status` exits `2` with the tarball guidance message.
   - Re-running `sh install.sh` reports "already installed" and leaves `versions/` untouched.
   - Upgrading from a fixture `N-1` version atomically swaps `current` and removes the previous version directory.
   - Corrupting one byte of the tarball fails SHA-256 verification and installs nothing.
   - Returning exit `1` from stub `gh` fails provenance verification and installs nothing.

### 10.3 First live release verification checklist (manual, after first tagged release)

Run once after the first `vX.Y.Z` tag completes `publish-linux-release`:

1. Confirm all 8 Linux assets appear on GitHub Release `vX.Y.Z` alongside `sbom.cdx.json`.
2. Verify live provenance with real `gh` on both tarballs and `install.sh`:
   ```bash
   gh attestation verify browxai-X.Y.Z-linux-x64.tar.gz \
     --repo kalebteccom/browxai \
     --signer-workflow kalebteccom/browxai/.github/workflows/release.yml \
     --source-ref refs/tags/vX.Y.Z
   ```
3. Verify `curl --proto '=https' --proto-redir '=https' --tlsv1.2 -fsSLI https://browxai.com/install.sh` returns HTTP `302` to `https://github.com/kalebteccom/browxai/releases/latest/download/install.sh` and resolves cleanly to the release asset host.
4. Run the clean Linux VM checklist (`docs/ai-context/testing/linux-installer-manual-checks.md`) on Ubuntu 24.04 `x64` and `arm64` with no system Node installed, both with `gh` absent and with `gh` installed.

---

## 11. Implementation slices

Sizes follow RFC 0024: `S` about a day, `M` two to four days.

| Slice | Scope                                                                                                                                                                                                                                                               | Files owned                                                                                                                                                                                                                                  | Depends on           | Size |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ---- |
| N1    | This RFC and RFC index entry (docs-only, no code or workflow edits).                                                                                                                                                                                                | `docs/rfcs/0026-linux-server-release-artifact.md`, `docs/rfcs/README.md`                                                                                                                                                                     | none                 | S    |
| N2    | Shared Node pin file (`packaging/node-pins.json`), Linux tarball builder, `bin/browxai` wrapper, `install.sh` version stamper, deterministic per-artifact CycloneDX SBOM generator, and unit/static/reproducibility tests.                                          | `packaging/node-pins.json`, `scripts/linux/build-tarball.sh`, `scripts/linux/stage-installer.sh`, `scripts/linux/wrappers/browxai`, `scripts/linux/gen-artifact-sbom.mjs`, `test/scripts/linux-artifact.test.ts`                             | N1                   | M    |
| N3    | Built. Linux tarball awareness in `browxai doctor` and `browxai runtime`, plus `command-link` target parity and unit tests.                                                                                                                                         | `src/cli/linux-tarball.ts`, `src/cli/doctor-runtime.ts`, `src/cli/runtime.ts`, `src/setup/command-link.ts`, `src/setup/command-link-write.ts`, `src/cli/doctor-command-link.ts`, `test/scripts/command-link-parity.test.ts`, and their tests | N1                   | S    |
| N4    | Built. Tag-less CI job (push to `main` and `workflow_dispatch`) building the tarball and running unmodified `scripts/install.sh` in a minimal no-Node Linux container with loopback HTTPS + stub CA trust root + stub `gh` (plus `--signer-workflow` syntax check). | `.github/workflows/linux-artifact-dry-run.yml`, `test/scripts/linux-installer-container.sh`, `test/scripts/linux-installer-container/`, `test/scripts/check-signer-workflow.sh`; `scripts/install.sh` needed no change                       | N2, N3, RFC 0024 S19 | M    |
| N5    | Wire `build-linux-artifact` and `publish-linux-release` into `.github/workflows/release.yml` with `actions/attest-build-provenance` and `environment: release`, zero secrets; update `RELEASING.md` and `docs/threat-model.md` (rows L1 to L7).                     | `.github/workflows/release.yml`, `RELEASING.md`, `docs/threat-model.md`                                                                                                                                                                      | N2, N4               | M    |
| N6    | Add `/install.sh` and `/install.sh.sha256` `302!` redirects and `no-store` headers on Netlify, update `README.md` and `website/src/content/docs/getting-started.md` to `https://browxai.com/install.sh`, deploy docs site, and record first live release check.     | `website/public/_redirects`, `website/public/_headers`, `README.md`, `website/src/content/docs/getting-started.md`, `docs/ai-context/testing/linux-installer-manual-checks.md`                                                               | N5                   | S    |

Order: N2 and N3 can proceed in parallel as soon as N1 is accepted. N4 starts once N2, N3, and RFC 0024 S19 (`scripts/install.sh`) are on `main`. N5 lands after N4 is green on PR CI. N6 lands right after N5 (and the Netlify deploy happens once the first release carrying `install.sh` is published so `https://browxai.com/install.sh` never 404s).

---

## 12. Open questions, defaults taken, and unverified items

| #   | Question / Unverified item                                                                                                                        | Default taken / how slice verifies it                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| U1  | Does `gh attestation verify --signer-workflow` accept or reject the `https://` prefix currently in `scripts/install.sh` (`ATTESTATION_WORKFLOW`)? | Resolved in N4: `scripts/install.sh` already used `kalebteccom/browxai/.github/workflows/release.yml`, the documented form. `check-signer-workflow.sh` and the stub `gh` pin it. A run against a real Sigstore bundle waits for the first live release (section 10.3). |
| U2  | Is `ubuntu-24.04-arm` enabled on `kalebteccom/browxai`?                                                                                           | Default: use `ubuntu-24.04-arm` for native arm64 smoke testing. If unavailable on the repo plan, assemble `arm64` on `ubuntu-24.04` with ELF verification and `qemu-aarch64-static` smoke test.                                                                        |
| U3  | Does `pnpm --config.node-linker=hoisted deploy --prod` leave any symlinks in `pnpm@10.34.10`?                                                          | Verified in N2 by the hard `find "$STAGE" -type l` build gate. In `pnpm@10.34.10`, `build-tarball.sh` uses `pnpm deploy --legacy --prod`, trims the lockfile with `scripts/trim-deploy-lockfile.mjs`, runs a hoisted install from it, and enforces the zero-symlink gate.                                                                |
| U4  | Should `scripts/macos/build-app.sh` switch from `macos/node-version.txt` to `packaging/node-pins.json`?                                           | Resolved: `scripts/macos/build-app.sh` reads `packaging/node-pins.json` directly (guarded by `test/scripts/macos-release-guards.test.ts`), and `test/scripts/linux-release-workflow.test.ts` keeps `macos/node-version.txt` equal to `packaging/node-pins.json#version`.                                                                             |
| U5  | Compressed size of `browxai-<V>-linux-<arch>.tar.gz` with bundled Node 26 + hoisted `playwright-core`.                                            | Expected 35 to 50 MB (well below GitHub Release's 2 GB asset limit). Measured and recorded in N2 CI logs.                                                                                                                                                              |

---

## 13. Non-goals and references

### Non-goals

- Supporting Alpine / musl Linux tarballs in v1.
- Bundling Chromium or Playwright browser binaries inside the Linux release tarball (`browxai` continues to install browsers on demand via `playwright-core` / `browxai setup` / `browxai install-browser`).
- Adding a Windows release tarball or PowerShell installer.
- Adding a GitHub Release auto-update backend to `browxai runtime update` (tracked as a future follow-up).
- Changing capability defaults, ceilings, or `release.yml`'s existing npm OIDC publishing contract.

### References

- [RFC 0012: Signed macOS app](0012-signed-macos-app.md)
- [RFC 0015: Runtime updates](0015-runtime-updates.md)
- [RFC 0024: First-run experience (section 15)](0024-first-run-experience.md)
- `.github/workflows/release.yml`, `.github/workflows/helpers.yml`
- `scripts/macos/build-app.sh`, `macos/node-version.txt`, `macos/wrappers/browxai`, `scripts/audit-package-contents.mjs`
- `scripts/install.sh` (RFC 0024 slice S19)
- `src/cli/runtime.ts`, `src/cli/runtime-layout.ts`, `src/cli/runtime-install.ts`, `src/cli/runtime-provenance.ts`, `src/cli/runtime-shim.ts`, `src/cli/doctor-runtime.ts`, `src/setup/command-link.ts`
- `docs/threat-model.md`, `RELEASING.md`, `website/public/_redirects`, `website/public/_headers`
