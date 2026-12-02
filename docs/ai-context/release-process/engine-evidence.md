# Engine evidence: refresh the dates at release

The "Engine evidence" table in `docs/tool-reference.md` (the Sessions section, published at `/reference/tool-reference/sessions/`) has one row per engine: what ran, where, on which version, on what date and how to rerun it. The README's engine statements quote it.

## The release checklist line

`RELEASING.md` step 2 says to refresh the engine evidence dates in the release PR. Do this before the release commit:

1. Take the new release date from the CHANGELOG section you just promoted.
2. Move the `chromium`, `firefox` and `webkit` rows to that date and version, only after `pnpm test:keystone` is green. Move `linux-app` to that date and version only after `.woodpecker/desktop.yml` (`keystone-linux`) is green for the release. The keystone run is a release prerequisite, so the release date is the record. The repo keeps no CI run logs.
3. Mark any other row stale when its date is older than the previous release, by adding `(stale)` after the date. A row stays stale until a run is recorded.
4. Record a by-hand run (`safari`, `android`, `android-app`, `ios-app`, `electron`, `macos-app`, `windows-app`) only when someone ran it for this release. Put the date and the engine or app version in the CHANGELOG line for that release, then copy both into the row. A row without a CHANGELOG line or a report date says `not run`.
5. Check the README engine paragraphs against the table. `rg -n 'engine evidence|recorded run|recorded pass' README.md` finds the sentences that quote it.

## Rules for the table

- Never write a date or version the repo does not record. A blank is `not run`, or `recorded per run` for a browser or helper build the pipeline produces.
- `not run` means the repo records no passing run. It does not say nobody ran the keystone.
- The capability testbed report is a second source for Chromium only (`packages/capability-testbed/reports/FULL-REPORT.md`, 2026-06-16 as of 0.19.0). Rerun it with `pnpm --filter @browxai/capability-testbed report` when a release touches many tools, and copy the new report date into the note under the table.
- The `ios-app` row stays `not run` until the keystone passes. A separate `ios-app (real device)` row records the 2026-11-24 probe of a real WebDriverAgent (roadmap item 7), and it stays until the engine itself runs against a device. Record it with the block in RFC 0008 section 10.7: date, target (simulator or device), iOS version, device model, Xcode version, WebDriverAgent tag and commit, and the browxai commit. Never put a device UDID, name or address in the row.
- Desktop engines (`macos-app`, `linux-app`, `windows-app`): `linux-app` runs `test/keystone/linux-app.keystone.test.ts` on Xvfb + D-Bus + AT-SPI2 in `.woodpecker/desktop.yml` and moves to the release date once a release run passes. `macos-app` runs the fake-helper keystone (`test/keystone/desktop-input.keystone.test.ts`) in CI and recorded a `2026-12-02 (0.24.0)` live read + capture pass on macOS 26.5.0 arm64 against signed and notarized `Browxai.app` 0.24.0 (signed-peer auth, `browxai doctor` `macos-app`, `browxai desktop permissions`, `hello()`, `apps()`, `windows()`, Finder/System Settings `tree()` + `captureWindow()`, and out-of-target `desktop-target-not-frontmost` refusal); live frontmost input, idle pause, rate limits, `AXSecureTextField` refusal, `test/keystone/macos-app.keystone.test.ts`, and the full D15 three-app budget table remain unrun. `windows-app` runs `x86_64-pc-windows-msvc` `cargo check` and `clippy` in `.woodpecker/desktop.yml` and stays `not run` for hardware until a Windows machine (`windows-app.keystone.test.ts`) run is recorded.

## Related

- [`../../tool-reference.md`](../../tool-reference.md): the table.
- [`../../roadmap.md`](../../roadmap.md): item 6, dated evidence for every engine.
- [`../../../RELEASING.md`](../../../RELEASING.md): the checklist.
