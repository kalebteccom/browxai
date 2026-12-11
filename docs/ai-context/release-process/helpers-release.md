# Cutting a native helpers release (`helpers-v*`)

Decoupled release runbook for Linux desktop helpers (RFC 0016 D20), the Android
multi-touch pinch DEX (RFC 0018 D3/D4), and the unsigned-to-signed Windows x64
desktop helper pipeline (RFC 0027).

Why decoupled: `src/util/helper-pins-data.ts` (re-exported by
`src/engine/adapters/desktop/helper-pins.ts` and read by
`src/util/windows-pipe-client.ts`) and
`src/engine/adapters/android-app/pinch-helper-pins.ts` pin the exact HTTPS URL,
SHA-256 digest, and byte length of each downloadable helper asset inside the npm
package. Cutting helper releases on separate `helpers-vX.Y.Z` tags resolves the
chicken-and-egg cycle without weakening digest checks, shipping binaries in the
npm tarball, or placing signing credentials in CI.

## What `.github/workflows/helpers.yml` builds

Triggered only by tags matching `helpers-v*` (never `pull_request`, branches, or
`workflow_dispatch`), with zero repository signing secrets, zero certificate
files, and every action pinned to a 40-char commit SHA matching `release.yml`:

1. `build-linux-x64` (`ubuntu-24.04`): installs the Rust channel pinned in
   `helpers/desktop/rust-toolchain.toml`, runs `cargo test --workspace --locked`,
   builds `browxai-desktop-helper` twice in separate target directories with
   `CARGO_INCREMENTAL=0` and `--remap-path-prefix` + `-Wl,--build-id=none`, and
   fails on any byte difference (`cmp -s`).
2. `build-linux-arm64` (`ubuntu-24.04`): cross-compiles `browxai-desktop-helper`
   for `aarch64-unknown-linux-gnu` using `gcc-aarch64-linux-gnu` (the Linux
   helper crates are pure Rust: `x11rb`, `zbus`, `libc`, `png`, `serde`), runs
   the same double-build byte comparison, and checks the ELF architecture.
3. `build-android-pinch` (`ubuntu-24.04`): uses the runner's preinstalled JDK 21
   (`JAVA_HOME_21_X64`), fetches pinned `r8-9.5.34.jar` via
   `helpers/android/pinch/fetch-d8.sh`, and runs `helpers/android/pinch/build.sh`
   (which runs its own reproducible double-build and byte comparison).
4. `build-windows-x64` (`windows-latest`): installs the pinned Rust channel from
   `helpers/desktop/rust-toolchain.toml`, ensures `BROWX_REQUIRE_LIVE_TPM` is
   unset (GitHub-hosted Windows runners have no hardware TPM), runs
   `cargo fmt --check`, `cargo clippy --locked --all-targets`, and
   `cargo test --locked` across the Windows and shared helper crates
   (`browxai-desktop-protocol`, `browxai-desktop-core`,
   `browxai-desktop-backend-windows`, `browxai-desktop-helper`), then performs a
   reproducible double-build of the unsigned `browxai-desktop-helper.exe` with
   `CARGO_INCREMENTAL=0`, `--remap-path-prefix`, and `-C link-arg=/BREPRO`.
   Verifies byte-for-byte equality and the PE32+ AMD64 header, packs a
   deterministic `.zip` archive twice (fixed `1980-01-01T00:00:00Z` timestamp)
   and verifies byte-for-byte archive equality, logs SHA-256 digests and byte
   lengths, and uploads `helper-win32-x64-unsigned`
   (`browxai-desktop-helper-win32-x64-unsigned.exe` and
   `browxai-desktop-helper-win32-x64-unsigned.zip`, 14-day retention).
5. `test-windows-x64` (`windows-latest`): installs dependencies with
   `pnpm install --frozen-lockfile --ignore-scripts` and runs the Windows
   TypeScript named-pipe Vitest suites.
6. `attest`: downloads all five built assets (Linux x64, Linux arm64, Android
   pinch DEX, unsigned Windows x64 `.exe`, and unsigned Windows x64 `.zip`) and
   creates GitHub SLSA build provenance attestations via
   `actions/attest-build-provenance`. This is the only job with `id-token: write`
   and `attestations: write`.
7. `publish-release` (`environment: release`): computes `SHA256SUMS.txt` over
   all five assets, invokes `scripts/render-helper-pins-snippet.mjs` to generate
   the deterministic `HELPER_PINS` snippet for `src/util/helper-pins-data.ts`
   (keeping `"win32-x64": null` alongside the unsigned Windows digest and
   post-signing operator instructions), writes release notes and the job
   summary, uploads all six files to a **draft** GitHub Release, and publishes
   the draft only after every upload succeeds. CI never uploads a non-unsigned
   `browxai-desktop-helper-win32-x64.exe` and never runs `npm publish`.

## Estimated GitHub Actions minutes per run

- Wall clock: ~8 to 15 minutes (the five build and test jobs run in parallel).
- Billed runner-minutes: ~12 to 18 Linux runner-minutes plus ~10 to 16 Windows
  runner-minutes (billed at 2x on private quota) per `helpers-v*` tag.
- Public repositories receive free GitHub-hosted standard minutes; private
  organization quota consumes these minutes only when a `helpers-v*` tag is
  pushed.

## Procedure: cut `helpers-v0.1.0` and fill Linux pin tables

1. Confirm `main` is green across desktop, Windows native, and android-helper CI
   gates, verify `node scripts/check-helpers-workflow.mjs` exits `0`, and
   confirm GitHub's `release` environment deployment branch/tag policy allows
   `helpers-v*` tags (in addition to `v*.*.*`).
2. Create and push the tag on the reviewed `main` commit:
   ```bash
   git checkout main && git pull --ff-only
   git tag -a helpers-v0.1.0 -m "browxai native helpers v0.1.0"
   git push origin helpers-v0.1.0
   ```
3. Watch `.github/workflows/helpers.yml` in GitHub Actions. Verify all five
   build/test jobs and `attest` pass, then approve the `release` environment
   gate for `publish-release`.
4. Confirm the GitHub Release `helpers-v0.1.0` is published with all six assets
   (`browxai-desktop-helper-linux-x64`, `browxai-desktop-helper-linux-arm64`,
   `browxai-pinch.dex`, `browxai-desktop-helper-win32-x64-unsigned.exe`,
   `browxai-desktop-helper-win32-x64-unsigned.zip`, `SHA256SUMS.txt`) and verify
   provenance locally:
   ```bash
   gh release download helpers-v0.1.0 --dir /tmp/verify-helpers-v0.1.0
   (cd /tmp/verify-helpers-v0.1.0 && sha256sum -c SHA256SUMS.txt)
   for f in \
     browxai-desktop-helper-linux-x64 \
     browxai-desktop-helper-linux-arm64 \
     browxai-pinch.dex \
     browxai-desktop-helper-win32-x64-unsigned.exe \
     browxai-desktop-helper-win32-x64-unsigned.zip; do
     gh attestation verify "/tmp/verify-helpers-v0.1.0/$f" --repo kalebteccom/browxai
   done
   ```
5. Open a reviewed follow-up PR that pastes the printed pin entries from the
   workflow summary or release notes into:
   - `src/util/helper-pins-data.ts` (`linux-x64` and `linux-arm64`; keep
     `"win32-x64": null` until the separate Windows signing and hardware TPM
     verification procedure below completes).
   - `src/engine/adapters/android-app/pinch-helper-pins.ts` ONLY after RFC 0018
     V1 to V10 hardware verification is recorded.
6. Cut the next normal `vX.Y.Z` npm release (via `release.yml`) after the pin PR
   merges.

## Procedure: off-CI Windows signing, TPM verification, and `HELPER_PINS["win32-x64"]`

CI builds only the unsigned `browxai-desktop-helper-win32-x64-unsigned.exe` (and
its reproducible `.zip` archive) with zero signing secrets. Never pin the
unsigned binary in `src/util/helper-pins-data.ts`.

1. **Download and verify the unsigned CI artifact** on the Windows dev/signing
   host (either from the `helpers-vX.Y.Z` GitHub Release or the
   `helper-win32-x64-unsigned` workflow artifact):
   ```powershell
   gh release download helpers-v0.1.0 `
     -p browxai-desktop-helper-win32-x64-unsigned.exe `
     -p browxai-desktop-helper-win32-x64-unsigned.zip `
     -p SHA256SUMS.txt `
     --dir C:\Temp\verify-helpers-v0.1.0
   gh attestation verify C:\Temp\verify-helpers-v0.1.0\browxai-desktop-helper-win32-x64-unsigned.exe --repo kalebteccom/browxai
   gh attestation verify C:\Temp\verify-helpers-v0.1.0\browxai-desktop-helper-win32-x64-unsigned.zip --repo kalebteccom/browxai
   ```
   Confirm the SHA-256 of `browxai-desktop-helper-win32-x64-unsigned.exe` matches
   `SHA256SUMS.txt` and the `helpers.yml` run summary before proceeding.
2. **Run hardware TPM and live Windows verification** on the Windows dev host
   (at the exact commit tagged by `helpers-vX.Y.Z`):
   ```powershell
   Push-Location helpers\desktop
   $env:BROWX_REQUIRE_LIVE_TPM = "1"
   cargo test --locked -p browxai-desktop-backend-windows --test windows_seal_store
   Remove-Item Env:BROWX_REQUIRE_LIVE_TPM -ErrorAction SilentlyContinue
   Pop-Location
   ```
   Also complete the interactive Windows desktop UIA keystone runbook
   (`docs/ai-context/testing/windows-desktop-keystone.md`).
3. **Sign off-CI and verify the Authenticode signature**:
   Sign `browxai-desktop-helper-win32-x64-unsigned.exe` on the operator's
   signing workstation (using hardware token / external signing service; never
   via GitHub Actions secrets) to produce `browxai-desktop-helper-win32-x64.exe`,
   then verify the resulting signature chain and timestamp:
   ```powershell
   Get-AuthenticodeSignature C:\Temp\verify-helpers-v0.1.0\browxai-desktop-helper-win32-x64.exe | Format-List Status, StatusMessage, SignerCertificate, TimeStamperCertificate
   ```
   Authenticode signing changes both the SHA-256 digest and the byte length of
   the PE binary, so the final pin MUST be computed from the signed `.exe`.
4. **Publish the signed asset**:
   Attach `browxai-desktop-helper-win32-x64.exe` to the target GitHub Release
   (or cut a follow-up signed release tag if repository Immutable Releases locks
   post-publish asset additions on the original `helpers-vX.Y.Z` tag).
5. **Render and paste the exact `win32-x64` pin snippet**:
   Run the pure Node renderer against the signed binary (include `--linux-x64`
   and `--linux-arm64` as well if updating all targets in one PR):
   ```bash
   node scripts/render-helper-pins-snippet.mjs \
     --version 0.1.0 \
     --base-url https://github.com/kalebteccom/browxai/releases/download/helpers-v0.1.0 \
     --win32-x64-signed /path/to/browxai-desktop-helper-win32-x64.exe
   ```
   Paste the resulting `"win32-x64"` entry into `HELPER_PINS` in
   `src/util/helper-pins-data.ts` in a reviewed PR, run `pnpm typecheck` and
   targeted Vitest suites (`helper-installer.test.ts`,
   `connect-windows.test.ts`, `windows-pipe-client.test.ts`), and cut the next
   `vX.Y.Z` npm release after merge.

## Unverified until first live run

- First live execution of `.github/workflows/helpers.yml` on GitHub Actions
  (no `helpers-v*` tag has been pushed yet).
- Byte-for-byte Rust determinism across `target-a` and `target-b` on
  `ubuntu-24.04` (`--remap-path-prefix` + `-Wl,--build-id=none`) and on
  `windows-latest` (`--remap-path-prefix` + `-C link-arg=/BREPRO`, plus
  deterministic `.zip` double-packing) is checked in design and confirmed on the
  first tag run.
- `linux-arm64` is cross-compiled on `ubuntu-24.04`; unit tests execute on
  `linux-x64` only, and runtime execution of the cross-compiled binary on real
  ARM64 Linux hardware is unverified.
- `actions/attest-build-provenance`, GitHub's `release` environment tag policy
  allowing `helpers-v*`, and GitHub's repository-level Immutable Releases toggle
  on `kalebteccom/browxai` (`publish-release` refuses to overwrite an
  already-published release and uses draft-then-publish to avoid partial public
  releases; enable Immutable Releases in repository settings to lock published
  assets against post-publish replacement).
- Off-CI Authenticode signing of `browxai-desktop-helper-win32-x64-unsigned.exe`
  into `browxai-desktop-helper-win32-x64.exe` and flipping
  `HELPER_PINS["win32-x64"]` from `null` remain gated on operator signing and
  Windows dev-host TPM/UIA verification.
- Android V1 to V10 real-device runs remain required before flipping
  `ANDROID_PINCH_HELPER_PIN` from `null`.
