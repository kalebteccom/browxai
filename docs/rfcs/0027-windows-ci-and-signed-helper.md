# RFC 0027: Windows CI and the signed `win32-x64` desktop helper (RFC 0016 addendum)

**Date:** 2026-12-07, reworked 2026-12-12
**Status:** Partly built. The unsigned helper build and the Windows tests run on GitHub-hosted `windows-latest` (`.github/workflows/helpers.yml`, `.github/workflows/windows-native-tests.yml`). The operator runbook is [`docs/ai-context/release-process/helpers-release.md`](../ai-context/release-process/helpers-release.md). Not built: an operator signing script, a `signer` block in the pin schema, install-time and spawn-time Authenticode checks, a first `helpers-v*` tag run, and a non-null `HELPER_PINS["win32-x64"]`. The helper-signing certificate is an open OWNER decision and a paid resource. This RFC does not choose one.
**Extends:** [RFC 0016](0016-native-desktop-engines.md) (`windows-app` engine, UIA helper, D19 and D20 pins). Read with [RFC 0028](0028-windows-native-app.md) (signed Windows app), which carries its own slices W1 to W6.

## Problem

[RFC 0016](0016-native-desktop-engines.md) specifies one Rust helper, `browxai-desktop-helper.exe`, for `windows-app`. It ships as a GitHub Release asset pinned by SHA-256 and byte length, and it needs Authenticode signing before adopters can run it without SmartScreen or managed-device policy blocks. `HELPER_PINS["win32-x64"]` in `src/util/helper-pins-data.ts` is `null`, so `windows-app` sessions and the `serve` pipe client refuse on Windows until a pin exists.

The first draft of this RFC (written when main had no Windows job at all) recommended a Linux `cargo-xwin` cross-build. Main went another way: the same Windows runner type builds the unsigned binary and runs the Windows tests. That recommendation is withdrawn. The sections below describe what main does.

## What is built

| Piece                       | Where                                                                        | State on main                                                                                                                                                                                                                                                                                                                                                                   |
| --------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unsigned helper build       | `build-windows-x64` in `.github/workflows/helpers.yml` (`windows-latest`)    | Runs `cargo fmt --check`, clippy and `cargo test --locked` on the Windows and shared helper crates, then builds `browxai-desktop-helper.exe` twice with `CARGO_INCREMENTAL=0`, `--remap-path-prefix` and `/BREPRO`, and fails on any byte difference. Uploads `helper-win32-x64-unsigned` (the `.exe` and a `.zip`) as a 14-day workflow artifact. Never attached to a release. |
| Windows TypeScript suites   | `test-windows-x64` in `helpers.yml`                                          | Named-pipe Vitest suites on `windows-latest`.                                                                                                                                                                                                                                                                                                                                   |
| Windows test lane on `main` | `.github/workflows/windows-native-tests.yml` (`windows-latest`)              | Runs on pushes to `main` that touch Windows or helper paths, on `helpers-v*` tags and on manual dispatch. It has no `pull_request` trigger. Rust fmt, clippy and tests, the pipe Vitest suites, the `Browxai.Core` .NET goldens and a `Browxai.App` build. Green on the last three `main` pushes that matched its paths, as of 2026-12-12.                                      |
| Workflow guard              | `scripts/check-helpers-workflow.mjs`                                         | Fails the `helpers.yml` run if the tag filter, permissions, action pins, secret use or Windows artifact rules change.                                                                                                                                                                                                                                                           |
| Provenance                  | `attest` in `helpers.yml`                                                    | Attests the Linux and Android assets and the unsigned Windows files. It is the only job with `id-token: write` and `attestations: write`.                                                                                                                                                                                                                                       |
| Release staging             | `publish-release` in `helpers.yml`, `scripts/render-helper-pins-snippet.mjs` | Stages a draft release with the Linux and Android assets only, and prints the pin snippet. It refuses to stage an unsigned `.exe`.                                                                                                                                                                                                                                              |
| Local dev build             | `scripts/windows/build-helper.ps1`                                           | Builds the helper with the pinned toolchain and prints its SHA-256 and byte length.                                                                                                                                                                                                                                                                                             |
| Linux cross-check           | `helper-check-windows` in `.woodpecker/desktop.yml`                          | `cargo check` and clippy for `x86_64-pc-windows-msvc`. It links nothing and runs no Windows code.                                                                                                                                                                                                                                                                               |

`helpers.yml` has not run yet: no `helpers-v*` tag exists. Its determinism checks, attestation and the `release` environment tag policy are unverified until the first tag.

## CI runner decision

Decided and built: GitHub-hosted `windows-latest` builds the unsigned helper and runs the Windows tests.

- It gives native MSVC, native Node `win32` named pipes and a clean VM per run. Nothing extra needs pinning, which a `cargo-xwin` setup would (the tool, the SDK manifest and a license acceptance).
- GitHub bills Windows minutes at twice the Linux rate on private repositories. The repository is public, so standard hosted minutes are free today within GitHub's limits. A private mirror, or a spending cap that runs out, stops these lanes.
- A hosted runner has no interactive unlocked desktop and no hardware TPM. UI Automation, `SendInput`, capture and the live TPM seal tests need a real Windows host and stay manual (`docs/ai-context/testing/windows-desktop-keystone.md`, `docs/ai-context/testing/windows-manual-checks.md`).
- A self-hosted Windows runner is not built. If one is added it needs a dedicated VM with no personal accounts and no signing material, and it must never take `pull_request` or `pull_request_target` events.

Gap: because `windows-native-tests.yml` has no `pull_request` trigger, a pull request gets no Windows run before merge. The Linux lane only type-checks the Windows target.

## What runs where

| Stage                           | Runs on                    | What it proves                                                                                                                         |
| ------------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Pull request                    | Woodpecker (Linux)         | `cargo check` and clippy for the Windows target. No Windows code executes.                                                             |
| Push to `main` on Windows paths | `windows-native-tests.yml` | Windows Rust tests, pipe suites, .NET goldens and the app build.                                                                       |
| `helpers-v*` tag                | `helpers.yml`              | Unsigned reproducible build, attestation, draft release with Linux and Android assets.                                                 |
| Before a pin PR                 | Operator's Windows host    | Live TPM test, interactive UIA keystone, the checklist in `docs/ai-context/testing/windows-desktop-interactive-checklist.md`, signing. |

Every interactive run records an evidence block as described in `docs/ai-context/release-process/engine-evidence.md`: OS build, helper version, browxai commit, result, date. It never records a hostname, user name, IP address or window content.

## Release flow

CI builds the unsigned binary and holds no signing material. An operator downloads the artifact, verifies the attestation, runs the hardware checks, signs on a separate host, attaches the signed binary to the draft release, and opens a reviewed pull request that pastes the printed pin into `src/util/helper-pins-data.ts`. The steps are in `docs/ai-context/release-process/helpers-release.md`.

The attestation covers the unsigned bytes only. Signing changes the file, so `gh attestation verify` fails on the signed `.exe`. The runbook describes how to link the signed file back to the attested one.

## Signing: open OWNER decision

No certificate has been chosen or bought. Choosing one spends money and fixes who holds the signing key, so it belongs to the owner. This RFC lists what any choice has to satisfy and stops there.

Requirements for any certificate:

- Authenticode with a SHA-256 file digest and an RFC 3161 SHA-256 timestamp. No SHA-1.
- The private key stays off CI: a hardware token or a vendor cloud HSM held by the operator. No `.pfx` in the repository or in Actions secrets.
- Renewal without breaking installed pins, so the pin schema must accept a list of leaf thumbprints.

Choices the owner has to make:

- A code-signing certificate from a commercial authority (OV or EV), with a token or cloud HSM. EV gives a stronger first SmartScreen reputation. OV builds reputation over downloads. Prices were not checked for this rework.
- Microsoft's own signing service. Its organisation eligibility rules were not re-checked for this rework, so it stays undecided here.
- Signing nothing and keeping the helper a local development tool. `HELPER_PINS["win32-x64"]` then stays `null` and `windows-app` stays unavailable to adopters.

Until a pin exists, `scripts/windows/build-helper.ps1` is the only way to get a helper binary. `BROWX_DESKTOP_HELPER_PATH` is read by `browxai doctor` and `browxai desktop helper status`. The `windows-app` connector and the `serve` pipe client ignore it and refuse while the pin is `null`, so a local build does not open `windows-app` sessions yet.

## Threat model rows to add

These go into `docs/threat-model.md` when the matching slice lands. The Windows pipe rows already there stay as they are.

| Threat                                               | State on main                                                                                                                                                              | Planned defense                                                                                                                                                                                    | Residual risk                                                                                                         |
| ---------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Tampered or downgraded `win32-x64` download          | The pin is `null`. The installer already enforces HTTPS on the pin and the final URL, a byte cap, SHA-256 in a fresh directory, atomic rename and a re-check before spawn. | HS3: a reviewed pin PR with the exact post-signing SHA-256 and byte length. Immutable releases on the repository.                                                                                  | The signed bytes are made outside Actions and carry no CI attestation. Trust rests on the signing host and PR review. |
| Unsigned, untimestamped or substituted executable    | `doctor` runs `Get-AuthenticodeSignature` as an informational row. The installer and connector check the digest only.                                                      | HS2: a `signer` block per pin (subject, leaf SHA-256 thumbprints, timestamp required) and an Authenticode check at install and before spawn, with the path passed through an environment variable. | A file can change between the check and `CreateProcessW`. Same-user malware can replace user-writable files.          |
| Helper directory or override writable by other users | `assertSafeHelperOverride` and `helper-layout.ts` skip the ownership and write-bit checks on `win32`.                                                                      | HS4: an NTFS ACL check on the helper file and its parent before spawn.                                                                                                                             | Administrators and `SYSTEM` keep access by design.                                                                    |
| CI compromise exposing a signing key                 | No signing material exists in CI. `check-helpers-workflow.mjs` fails on any `secrets.*` use.                                                                               | Keep it that way. Sign on a separate operator host.                                                                                                                                                | A compromised operator host with an unlocked token could sign a bad binary. Pin PR review is the second gate.         |

## Remaining slices

Names use an `HS` prefix so they do not collide with RFC 0028's W1 to W6.

| Slice | Deliverable                                                                                                                                                               | Blocked on                         |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| HS1   | `scripts/windows/release-helper.ps1`: sign with the owner's chosen tool, verify the result with `Get-AuthenticodeSignature`, print the pin snippet.                       | Certificate decision.              |
| HS2   | Pin schema `signer` block in `src/util/helper-pins-data.ts`, and Authenticode checks in `helper-installer.ts` and `connect-windows.ts`, with unit tests for each refusal. | HS1 inputs (subject, thumbprints). |
| HS3   | First `helpers-v*` tag run and its recorded result, then the first reviewed `win32-x64` pin PR after a hardware pass.                                                     | HS1, HS2, a Windows host.          |
| HS4   | NTFS ACL check for `BROWX_DESKTOP_HELPER_DIR` and `BROWX_DESKTOP_HELPER_PATH` on Windows.                                                                                 | Nothing.                           |
| HS5   | Threat-model rows from this RFC, dated Windows hardware evidence, and a decision on a pre-merge Windows lane (see Q2).                                                    | HS3 for the evidence.              |

## Open questions

| #      | Decision                                                                                                                                                                     | Who   |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- |
| **Q1** | Helper-signing certificate: which authority and product, OV or EV, and whether to sign at all. Paid resource. Undecided.                                                     | Owner |
| **Q2** | Add a pre-merge Windows run (a label or manual dispatch gate, never `pull_request_target`)? It spends Windows minutes, which bill at twice the Linux rate on a private repo. | Owner |
| **Q3** | When to push the first `helpers-v*` tag. It is the first live run of `helpers.yml` and needs the `release` environment to allow that tag pattern.                            | Owner |
