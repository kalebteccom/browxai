# Cutting a native helpers release (`helpers-v*`)

Decoupled release runbook for Linux desktop helpers (RFC 0016 D20) and the
Android multi-touch pinch DEX (RFC 0018 D3/D4).

Why decoupled: `src/engine/adapters/desktop/helper-pins.ts` and
`src/engine/adapters/android-app/pinch-helper-pins.ts` pin the exact HTTPS URL,
SHA-256 digest, and byte length of each downloadable helper asset inside the npm
package. Cutting helper releases on separate `helpers-vX.Y.Z` tags resolves the
chicken-and-egg cycle without weakening digest checks or shipping binaries in
the npm tarball.

## What `.github/workflows/helpers.yml` builds

Triggered only by tags matching `helpers-v*` (never `pull_request` or branches):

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
4. `attest`: downloads the three assets and creates GitHub SLSA build provenance
   attestations via `actions/attest-build-provenance`. This is the only job with
   `id-token: write` and `attestations: write`.
5. `publish-release` (`environment: release`): computes `SHA256SUMS.txt` and
   copy-paste pin-table lines, writes them to the job summary and release notes,
   uploads all four files to a **draft** GitHub Release, and publishes the draft
   only after every upload succeeds. No npm publishing happens here.

## Estimated GitHub Actions minutes per run

- Wall clock: ~6 to 10 minutes (the three build jobs run in parallel).
- Billed runner-minutes: ~12 to 18 Linux runner-minutes per `helpers-v*` tag
  (`build-linux-x64` ~4 to 6 min, `build-linux-arm64` ~5 to 7 min,
  `build-android-pinch` ~1 to 2 min, `attest` + `publish-release` ~1 min).
- Public repositories receive free GitHub-hosted standard Linux minutes; private
  organization quota consumes the ~12 to 18 minutes above only when a
  `helpers-v*` tag is pushed.

## Procedure: cut `helpers-v0.1.0` and fill pin tables

1. Confirm `main` is green across desktop and android-helper CI gates, and
   confirm GitHub's `release` environment deployment branch/tag policy allows
   `helpers-v*` tags (in addition to `v*.*.*`).
2. Create and push the tag on the reviewed `main` commit:
   ```bash
   git checkout main && git pull --ff-only
   git tag -a helpers-v0.1.0 -m "browxai native helpers v0.1.0"
   git push origin helpers-v0.1.0
   ```
3. Watch `.github/workflows/helpers.yml` in GitHub Actions. Verify all three
   build jobs and `attest` pass, then approve the `release` environment gate for
   `publish-release`.
4. Confirm the GitHub Release `helpers-v0.1.0` is published with all four assets
   (`browxai-desktop-helper-linux-x64`, `browxai-desktop-helper-linux-arm64`,
   `browxai-pinch.dex`, `SHA256SUMS.txt`) and verify provenance locally:
   ```bash
   gh release download helpers-v0.1.0 --dir /tmp/verify-helpers-v0.1.0
   for f in browxai-desktop-helper-linux-x64 browxai-desktop-helper-linux-arm64 browxai-pinch.dex; do
     gh attestation verify "/tmp/verify-helpers-v0.1.0/$f" --repo kalebteccom/browxai
   done
   ```
5. Open a reviewed follow-up PR that pastes the printed pin entries from the
   workflow summary or release notes into:
   - `src/engine/adapters/desktop/helper-pins.ts` (`linux-x64` and `linux-arm64`;
     keep `win32-x64: null` until verified on Windows hardware and signed).
   - `src/engine/adapters/android-app/pinch-helper-pins.ts` ONLY after RFC 0018
     V1 to V10 hardware verification is recorded.
6. Cut the next normal `vX.Y.Z` npm release (via `release.yml`) after the pin PR
   merges.

## Unverified until first live run

- First live execution of `.github/workflows/helpers.yml` on GitHub Actions
  (no `helpers-v*` tag has been pushed yet).
- Byte-for-byte Rust determinism across `target-a` and `target-b` on
  `ubuntu-24.04` with `--remap-path-prefix` and `-Wl,--build-id=none` (checked
  in design; confirmed on the first tag run).
- `linux-arm64` is cross-compiled on `ubuntu-24.04`; unit tests execute on
  `linux-x64` only, and runtime execution of the cross-compiled binary on real
  ARM64 Linux hardware is unverified.
- `actions/attest-build-provenance`, GitHub's `release` environment tag policy
  allowing `helpers-v*`, and GitHub's repository-level Immutable Releases toggle
  on `kalebteccom/browxai` (`publish-release` refuses to overwrite an
  already-published release and uses draft-then-publish to avoid partial public
  releases; enable Immutable Releases in repository settings to lock published
  assets against post-publish replacement).
- Android V1 to V10 real-device runs remain required before flipping
  `ANDROID_PINCH_HELPER_PIN` from `null`.
