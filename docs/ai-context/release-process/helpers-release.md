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
`workflow_dispatch`), with zero repository signing secrets, zero `vars`
references, zero certificate files, and every action pinned to a 40-char commit
SHA matching `release.yml`:

1. `check-workflow` (`ubuntu-24.04`, `permissions: { contents: read }`): runs
   `pnpm install --frozen-lockfile --ignore-scripts` and
   `node scripts/check-helpers-workflow.mjs` to enforce every workflow invariant
   (parsed with a real YAML 1.2 parser) before any build or publish job starts.
   Every other job depends on `check-workflow` directly or transitively.
2. `build-linux-x64` (`ubuntu-24.04`): installs the Rust channel pinned in
   `helpers/desktop/rust-toolchain.toml`, runs `cargo test --workspace --locked`,
   builds `browxai-desktop-helper` twice on one runner in separate target
   directories with `CARGO_INCREMENTAL=0` and `--remap-path-prefix` +
   `-Wl,--build-id=none`, fails on any byte difference (`cmp -s`), and uploads
   `helper-linux-x64` (1-day retention).
3. `build-linux-arm64` (`ubuntu-24.04`): cross-compiles `browxai-desktop-helper`
   for `aarch64-unknown-linux-gnu` using `gcc-aarch64-linux-gnu` (the Linux
   helper crates are pure Rust: `x11rb`, `zbus`, `libc`, `png`, `serde`), runs
   the same single-runner double-build byte comparison, checks the ELF
   architecture, and uploads `helper-linux-arm64` (1-day retention).
4. `build-android-pinch` (`ubuntu-24.04`): uses the runner's preinstalled JDK 21
   (`JAVA_HOME_21_X64`), fetches pinned `r8-9.5.34.jar` via
   `helpers/android/pinch/fetch-d8.sh`, runs `helpers/android/pinch/build.sh`
   (single-runner double-build and byte comparison), and uploads
   `helper-android-pinch` (1-day retention).
5. `build-windows-x64` (`windows-latest`): installs the pinned Rust channel from
   `helpers/desktop/rust-toolchain.toml`, ensures `BROWX_REQUIRE_LIVE_TPM` is
   unset (GitHub-hosted Windows runners have no hardware TPM), runs
   `cargo fmt --check`, `cargo clippy --locked --all-targets`, and
   `cargo test --locked` across the Windows and shared helper crates
   (`browxai-desktop-protocol`, `browxai-desktop-core`,
   `browxai-desktop-backend-windows`, `browxai-desktop-helper`), then performs a
   single-runner deterministic double-build of the unsigned
   `browxai-desktop-helper.exe` with `CARGO_INCREMENTAL=0`,
   `--remap-path-prefix`, and `-C link-arg=/BREPRO`. Verifies byte-for-byte
   equality on that runner and the PE32+ AMD64 header, packs a `.zip` archive
   twice with fixed `1980-01-01T00:00:00Z` timestamps and verifies same-runner
   equality (note: zip deflate output can vary across .NET runtime versions, and
   the `.exe` is the pinned file, not the `.zip`), logs SHA-256 digests and byte
   lengths, and uploads `helper-win32-x64-unsigned`
   (`browxai-desktop-helper-win32-x64-unsigned.exe` and
   `browxai-desktop-helper-win32-x64-unsigned.zip`, 14-day retention) as a
   workflow artifact only.
   - **Deliberate artifact retention difference:** `helper-win32-x64-unsigned`
     uses 14-day retention while Linux and Android artifacts use 1-day
     retention. Linux and Android artifacts are consumed in the same workflow
     run by `attest` and `publish-release`, while the unsigned Windows build is
     never attached to public GitHub Releases and needs a 14-day window for the
     operator to download, verify, and sign it off-CI.
6. `test-windows-x64` (`windows-latest`): installs dependencies with
   `pnpm install --frozen-lockfile --ignore-scripts` and runs the Windows
   TypeScript named-pipe Vitest suites.
7. `attest` (`environment: release`): downloads the Linux and Android artifacts into `release-assets/`
   and downloads `helper-win32-x64-unsigned` into a separate `unsigned-win32/`
   directory (never `release-assets/`), then creates GitHub SLSA build
   provenance attestations via `actions/attest-build-provenance`. This is the
   only job with `id-token: write` and `attestations: write`.
8. `publish-release` (`environment: release`): downloads ONLY the Linux and
   Android artifacts (never `helper-win32-x64-unsigned`), computes
   `SHA256SUMS.txt` over only those three assets, invokes
   `scripts/render-helper-pins-snippet.mjs` to generate the deterministic
   `HELPER_PINS` snippet for `src/util/helper-pins-data.ts` (keeping
   `"win32-x64": null`), writes release notes and the job summary, and uploads
   the four files (`browxai-desktop-helper-linux-x64`,
   `browxai-desktop-helper-linux-arm64`, `browxai-pinch.dex`, `SHA256SUMS.txt`)
   to a **draft** GitHub Release. CI leaves the release in draft, never attaches
   unsigned Windows binaries to public releases, never stages
   `browxai-desktop-helper-win32-x64.exe`, and never runs `npm publish`.

## Estimated GitHub Actions minutes per run

- Wall clock: ~9 to 16 minutes (`check-workflow` runs first, then the five build
  and test jobs run in parallel).
- Billed runner-minutes: ~13 to 19 Linux runner-minutes plus ~10 to 16 Windows
  runner-minutes (billed at 2x on private quota) per `helpers-v*` tag.
- Public repositories receive free GitHub-hosted standard minutes; private
  organization quota consumes these minutes only when a `helpers-v*` tag is
  pushed.

## Procedure: cut `helpers-v0.1.0` and fill Linux pin tables

1. Confirm `main` is green across desktop, Windows native, and android-helper CI
   gates, verify `node scripts/check-helpers-workflow.mjs` exits `0`, and
   confirm GitHub's `release` environment deployment branch/tag policy allows
   `helpers-v*.*.*` tags (in addition to `v*.*.*`). It allows only `v*.*.*` today,
   so without that change the run stops before `attest`.
2. Create and push the tag on the reviewed `main` commit:
   ```bash
   git checkout main && git pull --ff-only
   git tag -a helpers-v0.1.0 -m "browxai native helpers v0.1.0"
   git push origin helpers-v0.1.0
   ```
3. Watch `.github/workflows/helpers.yml` in GitHub Actions. Verify
   `check-workflow`, all five build/test jobs, `attest` and `publish-release`
   pass. The `release` environment has no required reviewer, so nothing waits for
   an approval. The draft release in the next step is where a person decides.
4. Confirm the **draft** GitHub Release `helpers-v0.1.0` contains only the four
   CI-staged files (`browxai-desktop-helper-linux-x64`,
   `browxai-desktop-helper-linux-arm64`, `browxai-pinch.dex`,
   `SHA256SUMS.txt`).
   - If this release will include a signed Windows binary, **keep the release in
     draft** and complete the off-CI Windows signing procedure below (attaching
     `browxai-desktop-helper-win32-x64.exe` and the updated `SHA256SUMS.txt` to
     the draft) before publishing. Once published with Immutable Releases
     enabled, assets cannot be added or replaced on that tag.
   - If this release is Linux/Android-only (no Windows asset expected), publish
     the draft directly:
     ```bash
     gh release edit helpers-v0.1.0 --repo kalebteccom/browxai --draft=false
     ```
5. Verify the published Linux and Android assets and their SLSA provenance
   locally:
   ```bash
   gh release download helpers-v0.1.0 --repo kalebteccom/browxai --dir /tmp/verify-helpers-v0.1.0
   (cd /tmp/verify-helpers-v0.1.0 && sha256sum -c SHA256SUMS.txt)
   for f in \
     browxai-desktop-helper-linux-x64 \
     browxai-desktop-helper-linux-arm64 \
     browxai-pinch.dex; do
     gh attestation verify "/tmp/verify-helpers-v0.1.0/$f" --repo kalebteccom/browxai
   done
   ```
6. Open a reviewed follow-up PR that pastes the printed pin entries from the
   workflow summary or release notes into:
   - `src/util/helper-pins-data.ts` (`linux-x64` and `linux-arm64`; keep
     `"win32-x64": null` until the separate Windows signing and hardware TPM
     verification procedure below completes).
   - `src/engine/adapters/android-app/pinch-helper-pins.ts` ONLY after RFC 0018
     V1 to V10 hardware verification is recorded.
7. Cut the next normal `vX.Y.Z` npm release (via `release.yml`) after the pin PR
   merges.

## Procedure: off-CI Windows signing, TPM verification, and `HELPER_PINS["win32-x64"]`

CI builds only the unsigned `browxai-desktop-helper-win32-x64-unsigned.exe` (and
its single-runner deterministic `.zip` archive) with zero signing secrets and
uploads them exclusively as the 14-day workflow artifact
`helper-win32-x64-unsigned`. Unsigned Windows binaries are never attached to
public GitHub Releases and must never be pinned in
`src/util/helper-pins-data.ts`.

### SLSA attestation scope for Windows (important)

The CI SLSA build provenance attestation from `.github/workflows/helpers.yml`
covers **only the unsigned CI bytes**
(`browxai-desktop-helper-win32-x64-unsigned.exe` and
`browxai-desktop-helper-win32-x64-unsigned.zip`). Running
`gh attestation verify` directly on the off-CI Authenticode-signed
`browxai-desktop-helper-win32-x64.exe` **will fail**, because Authenticode
signing modifies the PE bytes (updating the PE checksum, populating the PE32+
Certificate Table directory entry, and appending the PKCS#7 signature block),
which changes the file's SHA-256 digest.

To verify the signed binary end to end:

- Verify the Authenticode signature chain and RFC 3161 timestamp on
  `browxai-desktop-helper-win32-x64.exe` (`Get-AuthenticodeSignature`), AND
- Link the signed binary back to the CI-attested unsigned bytes by either:
  1. Stripping the Authenticode signature on a scratch copy (for example with
     `osslsigncode remove-signature` or `signtool remove /s`) and comparing the
     PE Authenticode image digest (or the stripped binary after restoring the
     pre-signing checksum) against the `browxai-desktop-helper-win32-x64-unsigned.exe`
     file that passed `gh attestation verify`, OR
  2. Emitting a separate off-CI attestation/signature statement bound to the
     signed `browxai-desktop-helper-win32-x64.exe` digest (in addition to the
     exact SHA-256 + byte-length pin in `src/util/helper-pins-data.ts`).

### Operator steps (while the `helpers-vX.Y.Z` release is still in draft)

1. **Download and verify the unsigned CI workflow artifact** on the Windows
   dev/signing host using the `helpers.yml` workflow run ID (available for 14
   days):
   ```powershell
   gh run download <run-id> `
     --repo kalebteccom/browxai `
     --name helper-win32-x64-unsigned `
     --dir C:\Temp\verify-helpers-v0.1.0
   gh attestation verify C:\Temp\verify-helpers-v0.1.0\browxai-desktop-helper-win32-x64-unsigned.exe --repo kalebteccom/browxai
   gh attestation verify C:\Temp\verify-helpers-v0.1.0\browxai-desktop-helper-win32-x64-unsigned.zip --repo kalebteccom/browxai
   Get-FileHash -Algorithm SHA256 C:\Temp\verify-helpers-v0.1.0\browxai-desktop-helper-win32-x64-unsigned.exe
   ```
   Confirm the SHA-256 of `browxai-desktop-helper-win32-x64-unsigned.exe` matches
   the `build-windows-x64` and `attest` job logs and record that unsigned
   SHA-256 (`<unsigned-exe-sha256>`) for step 6.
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
   signing workstation (using a hardware token or external signing service;
   never via GitHub Actions secrets) to produce
   `browxai-desktop-helper-win32-x64.exe`, then verify the resulting signature
   chain, timestamp, and non-zero PE32+ certificate table:
   ```powershell
   Get-AuthenticodeSignature C:\Temp\verify-helpers-v0.1.0\browxai-desktop-helper-win32-x64.exe | Format-List Status, StatusMessage, SignerCertificate, TimeStamperCertificate
   ```
   Confirm `browxai-desktop-helper-win32-x64.exe` has a different SHA-256 and
   larger byte length than `browxai-desktop-helper-win32-x64-unsigned.exe`.
4. **Update `SHA256SUMS.txt` and attach the signed `.exe` to the draft release**:
   Download the draft release's Linux and Android assets, append the signed
   `browxai-desktop-helper-win32-x64.exe` digest to `SHA256SUMS.txt` (never
   include the unsigned `.exe` or `.zip`), upload both files to the draft
   release, and only then publish the draft:
   ```bash
   gh release download helpers-v0.1.0 --repo kalebteccom/browxai --dir /tmp/stage-helpers-v0.1.0
   cp /path/to/browxai-desktop-helper-win32-x64.exe /tmp/stage-helpers-v0.1.0/
   (
     cd /tmp/stage-helpers-v0.1.0
     sha256sum \
       browxai-desktop-helper-linux-x64 \
       browxai-desktop-helper-linux-arm64 \
       browxai-pinch.dex \
       browxai-desktop-helper-win32-x64.exe > SHA256SUMS.txt
   )
   gh release upload helpers-v0.1.0 \
     --repo kalebteccom/browxai \
     --clobber \
     /tmp/stage-helpers-v0.1.0/browxai-desktop-helper-win32-x64.exe \
     /tmp/stage-helpers-v0.1.0/SHA256SUMS.txt
   gh release edit helpers-v0.1.0 --repo kalebteccom/browxai --draft=false
   ```
   (If a release was already published with Immutable Releases enabled before
   signing completed, cut a new `helpers-vX.Y.Z` tag instead of trying to mutate
   the published release.)
5. **Optionally emit an off-CI attestation for the signed `.exe`** or record the
   stripped-PE / Authenticode-digest match against the attested unsigned build
   in the pin PR description.
6. **Render and paste the exact `win32-x64` pin snippet**:
   Run the pure Node renderer against the signed binary, passing
   `--win32-x64-unsigned-sha256` (or `--win32-x64-unsigned`) and the HS2
   Authenticode signer flags (`--win-signer-subject`, one or more
   `--win-signer-thumbprint` 64-hex leaf SHA-256 thumbprints for certificate
   renewal overlap, and optional `--win-require-timestamp true`, which defaults
   to `true`). The script validates strict HTTPS release URLs under
   `https://github.com/kalebteccom/browxai/releases/download/` (rejecting path
   traversal, userinfo, query parameters, and fragments), parses the PE32+
   optional header to require a non-zero in-bounds Authenticode certificate
   table, validates signer metadata, and refuses if the signed binary's SHA-256
   matches the unsigned build digest:
   ```bash
   node scripts/render-helper-pins-snippet.mjs \
     --version 0.1.0 \
     --base-url https://github.com/kalebteccom/browxai/releases/download/helpers-v0.1.0 \
     --win32-x64-signed /path/to/browxai-desktop-helper-win32-x64.exe \
     --win32-x64-unsigned-sha256 <unsigned-exe-sha256> \
     --win-signer-subject "<authenticode-subject-dn>" \
     --win-signer-thumbprint "<leaf-cert-sha256-thumbprint>" \
     --win-require-timestamp true
   ```
   Include `--linux-x64` and `--linux-arm64` as well when updating all targets
   in one PR. Note that `src/engine/adapters/desktop/helper-pins-table.test.ts`
   enforces that any non-null `HELPER_PINS["win32-x64"]` entry includes a
   complete `signer` block and never sets `requireTimestamp: false` (install-time
   and spawn-time verification run via
   `src/engine/adapters/desktop/helper-windows-authenticode.ts`, and helper
   directory/override NTFS DACL checks run via
   `src/engine/adapters/desktop/helper-windows-acl.ts`). Paste the resulting
   `HELPER_PINS` block into `src/util/helper-pins-data.ts` in a reviewed PR, run
   `pnpm typecheck` and targeted Vitest suites (`helper-pins-table.test.ts`,
   `helper-windows-authenticode.test.ts`, `helper-windows-acl.test.ts`,
   `helper-installer.test.ts`, `connect-windows.test.ts`,
   `windows-pipe-client.test.ts`), and cut the next `vX.Y.Z` npm release after
   merge.

## Unverified until first live run

- First live execution of `.github/workflows/helpers.yml` on GitHub Actions
  (no `helpers-v*` tag has been pushed yet).
- Single-runner Rust build determinism across `target-a` and `target-b` on
  `ubuntu-24.04` (`--remap-path-prefix` + `-Wl,--build-id=none`) and on
  `windows-latest` (`--remap-path-prefix` + `-C link-arg=/BREPRO`, plus
  same-runner `.zip` double-packing, noting zip deflate can vary across .NET
  versions and the `.exe` is the pinned file) is checked in design and confirmed
  on the first tag run.
- `linux-arm64` is cross-compiled on `ubuntu-24.04`; unit tests execute on
  `linux-x64` only, and runtime execution of the cross-compiled binary on real
  ARM64 Linux hardware is unverified.
- `actions/attest-build-provenance`, GitHub's `release` environment tag policy
  allowing `helpers-v*`, and GitHub's repository-level Immutable Releases toggle
  on `kalebteccom/browxai` (`publish-release` refuses to overwrite an
  already-published release and leaves the new release in draft so the operator
  can review or attach the signed Windows binary before publishing; enable
  Immutable Releases in repository settings to lock published assets against
  post-publish replacement).
- Off-CI Authenticode signing of `browxai-desktop-helper-win32-x64-unsigned.exe`
  into `browxai-desktop-helper-win32-x64.exe` and flipping
  `HELPER_PINS["win32-x64"]` from `null` remain gated on the open RFC 0027 Q1
  signing-certificate decision, operator signing (HS1), and live Windows
  dev-host verification of TPM, UIA, HS2 Authenticode (`helper-windows-authenticode.ts`),
  and HS4 NTFS ACL (`helper-windows-acl.ts`).
- Android V1 to V10 real-device runs remain required before flipping
  `ANDROID_PINCH_HELPER_PIN` from `null`.
