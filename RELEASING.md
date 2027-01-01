# Releasing browxai

browxai follows [semver](https://semver.org/). What counts as a breaking vs.
additive change to the **stable surface** is defined in the
[Stability & semver](docs/tool-reference.md) policy — read it before choosing
a version bump.

- **patch** — bug fixes; no stable-surface change.
- **minor** — additive stable-surface change, or any change confined to the
  off-by-default capability lanes (`unstable`, etc.).
- **major** — a breaking change to the stable surface (also needs a changelog
  entry + a deprecation note; no silent breaks).

## Release ritual checklist

1. Verify `pnpm typecheck && pnpm test && pnpm test:keystone && pnpm build && pnpm lint && pnpm format:check` all pass.
   The release workflow runs `pnpm test` on a GitHub-hosted runner, which has `gh` installed in `/usr/bin`. Woodpecker and a Mac do not. A test that assumes no system `gh` passes there and fails in the release workflow, so before tagging run the suite once on a host with `gh` on the PATH (the v0.29.0 release run failed on exactly that).
2. Promote `## Unreleased` in `CHANGELOG.md` to `## [X.Y.Z] - YYYY-MM-DD`.
   Refresh the engine evidence dates in the same release PR: see
   [`docs/ai-context/release-process/engine-evidence.md`](docs/ai-context/release-process/engine-evidence.md).
3. Bump `version` in root `package.json`. That is the only place the host
   version lives — the server's `VERSION` export (MCP handshake, SDK client
   identity) is derived from `package.json` at module load
   (`src/util/version.ts`), so there is no second constant to keep in sync.
4. If a plugin under `packages/plugins/*` changed, hand-bump its own
   `package.json#version` in the same commit (see "Workspace plugin
   publishing" below).
5. Commit: `chore(release): vX.Y.Z`.
6. Sign and push the tag: `git tag -s vX.Y.Z -m vX.Y.Z && git push origin main vX.Y.Z`.
   Push that one tag. `--tags` pushes every local `v*` and `helpers-v*` tag, and
   each of them starts a release.
   The release authority may instead have an agent push an annotated tag
   (`git tag -a vX.Y.Z -m "browxai vX.Y.Z" && git push origin vX.Y.Z`) when the
   signing key is unavailable. `release.yml` does not check the tag signature;
   what ties a package to its source is the npm provenance statement signed by the
   workflow run (`npm audit signatures`), so keep that check in step 8. v0.12.0
   was released this way.
7. Watch the Actions UI. Nobody is asked to approve: the tag push is the last
   human step, and the packages go out as soon as `build` and `reproducibility`
   pass (see "OIDC trusted publishing"). To stop a release, cancel the run before
   its `publish` job starts. The run fails in `check-tag`, before it builds
   anything, when the tagged commit is not on `main` or the tag differs from
   `package.json#version`.
   Publishing happens **only** through `release.yml` — never run
   `npm publish` / `pnpm publish` locally (see "OIDC trusted publishing").
8. After publish succeeds, wait until the registry serves the version:
   `npm view browxai@X.Y.Z version` returns 404 for about 8 minutes after a
   publish. Poll it every minute until it prints `X.Y.Z`, and do not announce
   the release or retry the publish before then. Then verify
   `npm install browxai@X.Y.Z` from a clean machine and run
   `npm audit signatures`.
   `browxai runtime update` requires that same check to exit 0 before a
   version becomes current, so also run it the way the runtime does, for
   this version and the one before: in an empty directory,
   `npm install --prefix . browxai@<v> --save-exact --omit=dev --ignore-scripts --no-audit --no-fund --before <publish time + 1 hour>`,
   then `npm audit signatures --json --prefix .`. Both must exit 0 with
   empty `invalid` and `missing` lists. CI can't run this check: the
   integration test uses a loopback registry, which can't sign packages.
   Machines with a runtime's background job apply a release 24 hours after
   it was published. To stop a bad release from reaching them, run
   `npm deprecate browxai@X.Y.Z "<what to use instead>"` within that window:
   the job skips a deprecated version, and `browxai doctor` warns on machines
   that already run it.
   The runtime also pins each version's provenance to this repository, the
   `release.yml` workflow and the tag `vX.Y.Z` (see "Provenance and SBOM"), so
   a version published any other way never becomes current on those machines.
9. Check the GitHub Release. The workflow creates it from the tag with the
   tag's `CHANGELOG.md` section as its body
   (`scripts/changelog-section.mjs`) and attaches `sbom.cdx.json`. A missing
   or empty section fails the `create-release` job, so fix `CHANGELOG.md` before tagging.
   For a stable tag the Release also gets the Linux files, see the next section.
10. Run the reference deployment smoke test against the new version, see
    "Reference container deployment" below. It needs the registry to serve the
    version, so it follows step 8.

## Linux and server release files (automatic, stable tags)

For a stable `vX.Y.Z` tag, `release.yml` also builds, attests and attaches the Linux and server files that `scripts/install.sh` downloads ([RFC 0026](docs/rfcs/0026-linux-server-release-artifact.md)). A prerelease tag (a `-` in the version) builds none of them, because the installer takes strict `X.Y.Z` versions. The jobs hold no new secret and change nothing in the jobs that publish to the npm registry.

- `build-linux-artifact` runs on `ubuntu-24.04` and `ubuntu-24.04-arm`. It checks that `package.json#version` equals the tag, then runs `scripts/linux/build-tarball.sh --verify-reproducible` on the `dist/` that the `build` job made and `reproducibility` checked. It takes that `dist/` only when its digest equals the one `reproducibility` recorded, as the two registry jobs do. The tarball holds `dist/`, hoisted production `node_modules` with no symlink and no native code, and the Node.js release pinned in `packaging/node-pins.json`, so a host needs no Node. The script packs twice and fails unless both archives are byte-identical, then verifies the archive listing and digest, extracts the packed tarball, and runs `bin/browxai --version` from the extracted copy.
- `stage-linux-installer` runs `scripts/linux/stage-installer.sh`. It sets `DEFAULT_VERSION` and both `DEFAULT_SHA256_*` digests in a copy of `scripts/install.sh`, so the installer pins its own tarballs.
- `attest-linux-release` runs after `publish` and `create-release`, in the `release` environment. It holds `contents: read` and the OIDC token. It checks that the eight files are present and every digest matches, attests the tarballs, `install.sh` and the SBOMs with `actions/attest-build-provenance`, and passes the files on as an artifact with the digest of their listing as a job output.
- `publish-linux-release` runs next, in the same environment. It holds `contents: write` and no OIDC token. It uploads only when the files' listing digest equals the one the attest job recorded, refuses to overwrite an asset the Release already has, and attaches all eight to the Release.

The eight assets are `browxai-X.Y.Z-linux-x64.tar.gz` and `browxai-X.Y.Z-linux-arm64.tar.gz`, a `.sha256` file for each (`sha256sum` format), `browxai-X.Y.Z-linux-<arch>.sbom.cdx.json` for each, `install.sh` and `install.sh.sha256`. The names are the ones `scripts/install.sh` builds its download URLs from, so renaming one means changing the script in the same release.

After the first stable release that carries these jobs, and after any change to them, check by hand:

1. The Release lists all eight Linux files next to `sbom.cdx.json`.
2. `gh attestation verify browxai-X.Y.Z-linux-x64.tar.gz --repo kalebteccom/browxai --signer-workflow kalebteccom/browxai/.github/workflows/release.yml --source-ref refs/tags/vX.Y.Z` exits 0, and the same for the arm64 tarball and `install.sh`. These are the arguments `scripts/install.sh` passes.
3. On a clean Ubuntu 24.04 machine with no Node, `sh install.sh` installs and `browxai --version` prints `X.Y.Z`, once with `gh` installed and once without (`docs/ai-context/testing/linux-installer-manual-checks.md`).

To move the bundled Node, change the version and the five digests in `packaging/node-pins.json` together, and keep `macos/node-version.txt` and the `node-version` of the two registry jobs in `release.yml` equal to the version (tests check both). Those jobs use the npm that ships in that Node release, which must be 11.5.1 or later. The pin is the control. `SHASUMS256.txt` comes from the same origin as the tarballs, so a copy of it proves nothing until its signature is checked. Take the digests from a verified copy:

1. Download `SHASUMS256.txt.asc` for the version from `https://nodejs.org/dist/vX.Y.Z/` over HTTPS.
2. Get the Node release signing keys. The fingerprints are in the "Release keys" section of the README in `github.com/nodejs/node`. Import them with `gpg --keyserver hkps://keys.openpgp.org --recv-keys <fingerprint>` and compare each fingerprint with that README, not with anything fetched with the tarball.
3. Run `gpg --verify SHASUMS256.txt.asc`. It must report a good signature from one of those keys. Read the digests from the signed text (`gpg --decrypt SHASUMS256.txt.asc`), not from an unsigned download.
4. Name the signing key's fingerprint in the pin-change pull request, so the reviewer checks the same thing.

Before tagging a change to any of these files, run the `linux-artifact-dry-run` workflow from the Actions tab (`workflow_dispatch`), or read its last run on `main`. It builds the x64 tarball and installs it with the unmodified `scripts/install.sh` in one throwaway Debian container with no Node, no npm and no sudo. The container maps `github.com` to loopback, serves the files over HTTPS with a test CA and runs a stub `gh`. It covers a dry run, a clean install, `browxai --version`, `doctor --json`, `runtime status`, a re-run, an upgrade, a corrupted tarball, a failing provenance check, no `gh`, and the stamped installer. It also checks that the `--signer-workflow` value in `scripts/install.sh` has the form the installed `gh` documents. It creates no tag, uses no secret and attaches nothing to a Release. Run it locally with `bash test/scripts/linux-installer-container.sh --release-dir <dir>` after `build-tarball.sh`, on a machine where starting one named container is fine. The first live check above still covers a real Sigstore bundle.

Run `scripts/linux/build-tarball.sh --arch x64 --out <dir>` on a Linux machine with GNU tar to try a change before tagging. It needs `dist/` built, `pnpm` and network access to nodejs.org. If the Release already holds a Linux file for the tag, delete it by hand before re-running `publish-linux-release`.

## Reference container deployment (manual, after the registry serves the version)

`deploy/Dockerfile` and `deploy/compose.yaml` ([the guide](website/src/content/docs/guides/containers-and-ci.md)) install browxai from the npm package, so a release can break them without any test here noticing. After step 8, run the `reference-deployment-smoke` workflow from the Actions tab (`workflow_dispatch`) with the new version, or run it on a machine where starting one named container is fine:

```bash
bash test/scripts/reference-deployment-smoke.sh --version X.Y.Z
```

It checks that the registry serves the version and that its `playwright-core` pin equals the Playwright tag in `deploy/Dockerfile`, parses `deploy/compose.yaml`, builds the image at that version, then runs one container with the compose file's settings (non-root, read-only root filesystem, no capabilities, tmpfs scratch). Inside it checks `browxai --version`, `browxai doctor --json` (the `runtime` and `node` rows must be ok, other rows are printed only) and an `open_session`, `navigate` and `snapshot` on a page the container serves to itself. It exits non-zero with one plain line on a failure. It creates no tag, uses no secret and attaches nothing to a Release. It runs the container with no network and never starts the compose file, so also run the three by-hand checks in "Check a release" in the guide: `docker compose up -d --build --wait`, `stat` on the socket (expect mode 600, owner pwuser) and an `initialize` message through `docker exec -i browxai-reference browxai bridge`.

When a release moves `playwright-core`, the first check fails with both versions named. Change the tag and the index digest in the `FROM` line of `deploy/Dockerfile` together (the digest is that tag's index digest on `mcr.microsoft.com`), and rerun. Record the run, with the version and the date, in the CHANGELOG line for the release.

## macOS app (manual, on the owner's Mac)

The npm publish above is unchanged. The signed macOS app ([RFC 0012](docs/rfcs/0012-signed-macos-app.md)) is a separate artifact that the owner builds, signs, notarizes and uploads by hand, on a Mac, until a Mac CI lane exists. `release.yml` holds no signing key or notary credential and does not build the app, and a missing app never blocks an npm release. Start after step 9 above, once the tag has published and the GitHub Release exists.

The Team ID and the notary keychain profile name come from the environment (`BROWXAI_APPLE_TEAM_ID`, `BROWXAI_NOTARY_KEYCHAIN_PROFILE`). The certificate and the notary credential stay in the owner's keychain. None of them goes into the repository, a script or an issue.

1. Check out the release tag and build: `pnpm install --frozen-lockfile && pnpm build`. The app ships the `dist/` that the release workflow already built and checked for reproducibility.
2. Run the Swift self-check (`macos/launcher/status-model-check.swift`, using the documented `swiftc -O` command at the top of that file) and verify every assertion passes before building the Mac app. CI does not build Swift, so this local run is required before every Mac app release.
3. Assemble two unsigned thin apps into separate new or empty directories:
   - Apple Silicon: `BROWXAI_ARCHS=arm64 scripts/macos/build-app.sh <out-arm64>`
   - Intel: `BROWXAI_ARCHS=x86_64 scripts/macos/build-app.sh <out-x64>`
     (`scripts/macos/build-app.sh` defaults to `universal` for local/dev builds; official releases ship one thin zip per architecture so Apple Silicon Macs carry zero Intel slices.) Each run pins Node through `macos/node-version.txt` and downloads the matching darwin tarball from nodejs.org, and stops unless its SHA-256 equals the one in `packaging/node-pins.json`. Set `BROWXAI_NODE_KEYRING` to a keyring of the Node release keys to check the signed `SHASUMS256.txt` as well. Run `pnpm sbom` first to include `sbom.cdx.json`. Check that each build exits 0, prints `layout ok`, and that `lipo -archs` on the launcher (`Contents/MacOS/browxai-launcher`), bundled Node (`Contents/Resources/node/bin/node`), and desktop helper (`Contents/Library/LoginItems/Browxai Desktop Helper.app/Contents/MacOS/browxai-desktop-helper`) all report `arm64` on the Apple Silicon build and `x86_64` on the Intel build.
4. To bundle the cloud host agent, download its binary and its SHA-256 from the cloud release and export `BROWXAI_CLOUD_HELPER` (the path) and `BROWXAI_CLOUD_HELPER_SHA256`. Set both or neither.
5. Sign, notarize and staple each app into its own `BROWXAI_OUT_DIR`:
   - `BROWXAI_OUT_DIR=<signed-arm64> scripts/macos/release-app.sh <out-arm64>/Browxai.app X.Y.Z`
   - `BROWXAI_OUT_DIR=<signed-x64> scripts/macos/release-app.sh <out-x64>/Browxai.app X.Y.Z`
     Check each run for notary status `Accepted`, a passing `stapler validate` and Gatekeeper's `Notarized Developer ID`. The two runs write `browxai-X.Y.Z-macos-arm64.zip` and `browxai-X.Y.Z-macos-x64.zip`, their `.sha256` files, and the stapled apps.
6. Verify both signed apps: `scripts/macos/verify-app.sh <signed-arm64>/Browxai.app` and `scripts/macos/verify-app.sh <signed-x64>/Browxai.app`, with `BROWXAI_EXPECT_TEAM_ID`, `BROWXAI_EXPECT_BUNDLE_ID=com.kalebtec.browxai` and `BROWXAI_DR_BASELINE` pointing at the designated requirement file of the previous release, kept outside the repository. Both runs must exit 0 with no `FAIL:` line. The first release writes the baseline file. Every later release (both architectures) must equal it, which keeps users' permission grants across an update.
   Also set `BROWXAI_HELPER_DR_BASELINE` to the desktop helper's requirement file, kept outside the repository next to the app's. The helper holds the Accessibility and Screen Recording grants, so its requirement must stay the same too. The check runs only when the variable is set, and it writes the file when it does not exist. To make the file from a known-good release app instead, run the same command the app baseline uses on the nested helper: `codesign -d -r- "<path/to/Browxai.app>/Contents/Library/LoginItems/Browxai Desktop Helper.app" 2>&1 | sed -n 's/^designated => //p' > <helper requirement file>`.
7. Upload both zips and both `.sha256` files to the GitHub Release by hand, for example `gh release upload vX.Y.Z <signed-arm64>/browxai-X.Y.Z-macos-arm64.zip <signed-arm64>/browxai-X.Y.Z-macos-arm64.zip.sha256 <signed-x64>/browxai-X.Y.Z-macos-x64.zip <signed-x64>/browxai-X.Y.Z-macos-x64.zip.sha256`. Check that the asset names are exactly `browxai-X.Y.Z-macos-arm64.zip` and `browxai-X.Y.Z-macos-x64.zip`, because the cask builds its download URL from them.
8. Fill the dual-arch cask: `scripts/macos/make-cask.sh [--with-helper] <signed-arm64>/browxai-X.Y.Z-macos-arm64.zip <signed-x64>/browxai-X.Y.Z-macos-x64.zip X.Y.Z > browxai.rb`. Use `--with-helper` only when step 4 ran. The script needs no network. It computes both SHA-256 digests from the zip files, stops when either zip name, version or `.sha256` file disagrees, and prints the digests it used. (Single-zip mode `<zip> X.Y.Z` still works for dev or legacy single-arch/universal casks.)
9. Update the tap: put `browxai.rb` at `Casks/browxai.rb` in the tap repository (`kalebteccom/homebrew-tap`, see RFC 0012, "Homebrew"), then run `brew style --cask kalebteccom/tap/browxai` and `brew audit --cask --online kalebteccom/tap/browxai`. The audit needs up-to-date Command Line Tools. The generated cask is meant to pass both with no hand edit, so a style offense is a bug in `packaging/homebrew/browxai.rb` or `make-cask.sh`. On a Mac that has the previous release installed, run `brew upgrade --cask browxai`. Check that the app opens with no Gatekeeper warning, that `browxai doctor` shows the `macos-app` row as signed with the expected team id, and that earlier permission grants still apply.
10. Record the run. Like a by-hand engine run in [`docs/ai-context/release-process/engine-evidence.md`](docs/ai-context/release-process/engine-evidence.md), a macOS app release writes down the macOS version it was verified on (`sw_vers -productVersion`), the architecture, the app version and the date, in the CHANGELOG line for the release. Never record a serial number, a hostname or a certificate name. An app release with no recorded run is `not run`.

## Windows app (Microsoft Store MSIX, manual)

The Windows native app ([RFC 0028](docs/rfcs/0028-windows-native-app.md)) ships
as a Microsoft Store MSIX package with zero CI signing secrets and no signing
certificate of ours. CI and local dev builds produce an unsigned MSIX with a
placeholder package identity via `scripts/windows/build-msix-unsigned.ps1` and
verify payload invariants via `scripts/windows/verify-msix-payload.mjs`.

For an official Windows app release, the release operator builds locally from
the signed release tag (or verifies every staged file against an attested
`payload-manifest.sha256`), stamps the Store-reserved identity values locally,
runs the hardware TPM seal-store test suite, uploads the unsigned package to
Microsoft Partner Center (where Microsoft signs it during certification), and
attaches the submitted `.msix.sha256` and Store listing URL to the GitHub
Release. Follow the full operator procedure in
[`docs/windows-store-submission.md`](docs/windows-store-submission.md) and the
live hardware checklist in
[`docs/ai-context/testing/windows-manual-checks.md`](docs/ai-context/testing/windows-manual-checks.md).

## Desktop helper artifacts (Linux and Windows, RFC 0016 D20)

Linux (`linux-x64`, `linux-arm64`) and Windows (`win32-x64`) desktop helper binaries live in the Cargo workspace under `helpers/desktop/` and are outside the npm tarball. Until a release publishes signed helper artifacts, the pin slots in `src/engine/adapters/desktop/helper-pins.ts` stay `null` and `browxai desktop helper install` refuses with `desktop-helper-not-published`.

When cutting a helper release (separate from `release.yml`):

1. Build `browxai-desktop-helper` from `helpers/desktop/` using the exact toolchain pinned in `helpers/desktop/rust-toolchain.toml` (`cargo build --release --locked --bin browxai-desktop-helper`) for each target (`linux-x64`, `linux-arm64`, `win32-x64`).
2. Record the exact byte length and SHA-256 digest (`sha256sum` / `shasum -a 256`) of each binary and upload the binary plus its `.sha256` file to the GitHub Release over HTTPS.
3. Update the matching slot in `src/engine/adapters/desktop/helper-pins.ts` (`version`, `url`, `sha256`, `bytes`) in a reviewed PR before publishing the npm package that references it. The URL must use `https:`.
4. Verify `browxai desktop helper install` and `browxai desktop helper status` on a clean directory (`BROWX_DESKTOP_HELPER_DIR`), confirming the digest matches before spawning.
5. Before cutting a Windows helper or Windows native app release tag, run the hardware TPM seal-store suite (`cargo test --locked -p browxai-desktop-backend-windows --test windows_seal_store`) on the Windows dev host. GitHub-hosted `windows-latest` runners have no hardware TPM, so CI verifies the non-TPM paths while the hardware TPM branch is verified on the Windows dev host before tagging (RFC 0028 section 11.1).

## Documentation site

The public docs site is an Astro + Starlight build in `website/` (which
syncs its content from `docs/` at build time), hosted on **Netlify**.

**It does not auto-deploy.** The Netlify project has no repository
connected — `build_settings` is empty, so `netlify.toml` is never read and
nothing rebuilds on a push to `main`. The site went five months without a
deploy before this was noticed, serving documentation that no longer matched
the code. Until a repo is connected in the Netlify UI, publishing is a
manual step in the release ritual:

```bash
pnpm docs:build     # builds website/dist, and fails on any broken internal link
pnpm docs:deploy    # pushes website/dist to production
```

Run both from the repo root. `docs:deploy` runs the Netlify CLI from a
neutral directory on purpose: invoked inside this pnpm workspace the CLI
misreads the workspace and crashes with "Netlify CLI has terminated
unexpectedly".

Preview locally with `pnpm docs:dev`. Site-related launch gates live in
[`docs/public-flip-checklist.md`](docs/public-flip-checklist.md).

## Release authority

- `@rowinbot` is the sole release authority.
- A breakglass account `@kalebtec-breakglass` is available only in emergencies (loss of primary maintainer access).

## Prereleases and the `next` dist-tag

A tag with a `-` in its version, such as `v0.23.0-next.1`, is a prerelease. `release.yml` publishes it with `npm publish --tag next`, so it never moves the `latest` dist-tag that `npm install browxai` and the runtime's default channel follow. The same rule creates its GitHub Release flagged as a prerelease, so GitHub's latest release stays on the last stable version. Runtimes on the `next` channel take it after the usual delay. Cut a prerelease with the same steps as a release: its own `CHANGELOG.md` section and the checks in step 8, with `npm view browxai@next version` in place of the `latest` check. When the final release ships, `next` machines move to it on their own, since the `next` channel follows `latest` once `latest` is newer. Remove a prerelease the same way as a release, with `npm deprecate`.

## OIDC trusted publishing

Releases go out via `.github/workflows/release.yml`, which uses a GitHub Actions OIDC token to authenticate to the npm registry. No long-lived publish token is stored in the repository, and no human or agent ever runs a publish command locally (`AGENTS.md` lists `npm publish` / `pnpm publish` as forbidden). The publish jobs run in a deployment environment named `release`. It accepts runs from a `v*.*.*` tag only and has no required reviewer, so nobody approves a release after the tag push: anyone who can push a tag to the repository can release. [`branch-protection.md`](docs/ai-context/release-process/branch-protection.md) lists the live settings and the ones still open.

## Provenance and SBOM

- Every published artifact is signed with `--provenance` via the OIDC pipeline. The attestation is logged to the Sigstore transparency log and can be verified with `npm audit signatures`.
- The trusted publisher is this repository's `release.yml`, run from a `v*` tag. `browxai runtime update` relies on that: it reads `dist.attestations.url` and requires the SLSA provenance (`https://slsa.dev/provenance/v1`) to carry `buildDefinition.externalParameters.workflow` with `repository` `https://github.com/kalebteccom/browxai`, `path` `.github/workflows/release.yml` and `ref` `refs/tags/vX.Y.Z`, and a signing certificate for `https://github.com/kalebteccom/browxai/.github/workflows/release.yml@refs/tags/vX.Y.Z`. Renaming the workflow, moving the repository or publishing from a branch makes every runtime hold that version, so any such change ships with a matching change to the pin in `src/cli/runtime-provenance.ts` first, one release ahead.
- The release workflow generates `sbom.cdx.json` (CycloneDX format) in a read-only job, and `create-release` attaches it to the GitHub Release; `THIRD_PARTY_NOTICES.md` ships inside the npm tarball (`package.json` `files`).
- For a stable tag it also attaches a CycloneDX SBOM for each Linux tarball (the production packages plus the bundled Node binary) and signs SLSA build provenance for the tarballs, `install.sh` and those SBOMs. `gh attestation verify` checks it against this repository, `release.yml` and the tag.

## Keystone is a hard prerequisite

`pnpm test:keystone` must pass before a release is cut. If keystone is red, no release.

The `build` job in `release.yml` runs the keystones as the four shards of the Woodpecker gate, one `pnpm test:keystone` run per shard, with the files `scripts/keystone-shard.mjs <N> --count 4` lists. Each run is held to the normal per-shard time budget in `test/keystone/duration-budget.ts`. The shards run two at a time in that job, each with its own temporary directory, so the install, browser install and build happen once. Every shard runs even after one fails, and the job fails if any did. Nothing publishes until the `build` job passes.

## Workspace plugin publishing

The `@browxai/plugin-*` packages under `packages/plugins/*` are versioned
independently of the host: bump a plugin's `package.json#version` by hand in
the change that warrants it (there is no Changesets or other automation).
Every `vX.Y.Z` tag runs the `publish-plugins` job, which loops over the
plugin packages and publishes each with `npm publish --provenance` — but
only after a registry existence check, so plugin versions that already
shipped under an earlier tag are skipped rather than failing the release.
Each plugin has its own trusted-publisher binding configured on the npm
side.

## Deprecation policy

- For a critical issue discovered within 72 hours of publish, and where the package has no dependents that would break: unpublish and republish a patched version.
- For anything older or with dependents: use `npm deprecate <pkg>@<version> "Upgrade to <patched>."`. Never unpublish to free a package name.
