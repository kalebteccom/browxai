# Arc macOS Accessibility modes and web check box state (2026-12-07)

Investigation note for live `macos-app` runs against Arc (`company.thebrowser.Browser`) on `v0.28.0`. Under `BROWX_DESKTOP_AX_TREE_APPS`, Arc builds its web accessibility tree, yet every web check box reports no checked state in `snapshot`. This note records the measured facts, ranks the candidate causes, and defines the `v0.28.1` opt-in evaluation plan using `BROWX_DESKTOP_AX_ENHANCED_APPS`.

## Observed facts (live Arc runs on `v0.28.0`)

Measured with `native-desktop` enabled, `BROWX_DESKTOP_APPS=company.thebrowser.Browser`, `BROWX_DESKTOP_AX_TREE_APPS=company.thebrowser.Browser`, and the read-only probe [`ax-checkbox-probe.swift`](../testing/ax-checkbox-probe.swift) (see [`macos-manual-checks.md`](../testing/macos-manual-checks.md), item 22, and [`CHANGELOG.md`](../../../CHANGELOG.md) `0.28.0` Fixed).

| Surface / read                                                              | Observed result on live Arc                                                | Control result (native AppKit check box)         |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------ |
| App `AXManualAccessibility` read (`AXUIElementCopyAttributeValue`)          | `kAXErrorAttributeUnsupported` (`-25205`)                                  | N/A (AppKit exposes controls without the flag)   |
| App `AXManualAccessibility` write (`true`)                                  | Succeeds; Chromium web accessibility tree builds; prior recorded `unknown` | N/A                                              |
| App `AXEnhancedUserInterface` read                                          | `kAXErrorSuccess`, `CFBoolean value=false`                                 | `false` (unless VoiceOver is running)            |
| Web `AXCheckBox` `AXValue` (single and multiple reads, all 10 probed boxes) | `kAXErrorSuccess`, empty `CFString ""`                                     | `kAXErrorSuccess`, `CFNumber value=0`, `1`, `2`  |
| Web `AXCheckBox` `AXValueDescription` (all 10 probed boxes)                 | `kAXErrorNoValue` (`-25212`)                                               | Not needed (`AXValue` already resolves state)    |
| Web `AXCheckBox` `AXSelected` (all 10 probed boxes)                         | `kAXErrorSuccess`, `CFBoolean value=false` (regardless of checked state)   | N/A                                              |
| Web `AXCheckBox` attribute list (`AXUIElementCopyAttributeNames`)           | 44 attribute names listed; zero attributes carry a checked or mixed state  | `AXValue` carries numeric state                  |
| `snapshot` output                                                           | Check box rows rendered without `checked=...`; daemon logs `toggleGaps`    | `checked=true`, `checked=false`, `checked=mixed` |

Key takeaway from the `v0.28.0` runs: the fault is not in `browxai`'s single-attribute retry or text parser (`ax-toggle-model.swift`). With only `AXManualAccessibility` enabled, Arc returns an empty string for `AXValue`, no `AXValueDescription`, `AXSelected = false`, and no alternate checked-state attribute across all 44 listed attributes.

## Ranked hypotheses

| Rank | Hypothesis                                                                                    | Mechanism                                                                                                                                                                       | How to confirm or falsify                                                                                                                                                                                  |
| ---: | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|    1 | **Screen-reader mode (`AXEnhancedUserInterface`) is required for Chromium check box values.** | Writing `AXManualAccessibility` enables a basic web accessibility tree (structure and labels), while Chromium populates full form-control `AXValue` only in screen-reader mode. | Enable `BROWX_DESKTOP_AX_ENHANCED_APPS=company.thebrowser.Browser` on `v0.28.1`. Confirmed if `AXValue` becomes `CFNumber` (`0`/`1`/`2`) or `CFBoolean`; falsified if `AXValue` stays empty `CFString ""`. |
|    2 | **Chromium milestone or Blink AX exposure differs between Arc and current Chrome.**           | Arc ships an older or customized Chromium build whose `BrowserAccessibilityCocoa` / `ui::AXMode` wiring may omit `AXValue` on `AXCheckBox` under `AXManualAccessibility`.       | Run `ax-checkbox-probe.swift` on both Arc and `com.google.Chrome` under `AXManualAccessibility` alone and with `AXEnhancedUserInterface`; record both app and Chromium versions.                           |

## `v0.28.1` opt-in evaluation plan

The `v0.28.1` branch adds an opt-in screen-reader mode toggle so live runs can test Hypothesis 1 safely without enabling `AXEnhancedUserInterface` by default:

- **Environment hierarchy (`BROWX_DESKTOP_AX_ENHANCED_APPS`):** Off by default, environment-only, never exposed in `Browxai.app` Settings. Every bundle id on `BROWX_DESKTOP_AX_ENHANCED_APPS` must also be listed on both `BROWX_DESKTOP_APPS` and `BROWX_DESKTOP_AX_TREE_APPS`; otherwise `open_session` refuses with `desktop-setting-invalid` before any prompt.
- **Explicit approval copy:** The `native_desktop_app` approval alert names both the web accessibility tree and screen-reader mode (noting that other accessibility clients can read more of what the app shows and that windows may animate or move differently).
- **Fail-closed tri-state VoiceOver guard:** Before every `AXEnhancedUserInterface` write (enable or restore), the helper checks VoiceOver state (`on`, `off`, `unknown`) by combining `com.apple.universalaccess` (`voiceOverOnOffKey`) with a live `libproc` process scan for `/VoiceOver.app/Contents/MacOS/VoiceOver`. Either signal seeing VoiceOver produces `on`; a failed or truncated process scan fails closed to `unknown`. Only `off` permits writing `AXEnhancedUserInterface`:
  - On enable with `on` or `unknown`: the helper skips the write and answers `voiceover-skipped`; the session opens with a warning repeated on every `snapshot`.
  - On restore with `on`: the helper skips writing `false` and drops the journal entry so VoiceOver keeps screen-reader mode.
  - On restore with `unknown`: the helper skips writing `false` and keeps the journal entry for retry on the next helper start.
- **Journal version 2 and reverse restore:** Prior values are written ahead to `~/Library/Application Support/Browxai/run/ax-tree.journal` (mode `0600`). Entries containing `AXEnhancedUserInterface` use journal format version `2`. Restore runs in reverse journal order (`AXEnhancedUserInterface` before `AXManualAccessibility`) on session close, connection drop, `Stop Helper`, `SIGTERM`/`SIGINT`, and startup replay after `kill -9`. If the prior read fails while the write succeeds, prior is recorded as `unknown` and the flag stays on until the app quits.
- **Toggle diagnostics (`toggleGaps`):** On every `snapshot`, `axReadNodeValue` (`macos/desktop-helper/accessibility.swift`) attempts a multi-attribute read of `AXValue`, retries `AXValue` singly, and reads `AXValueDescription`. Any check box, radio button, switch, or toggle that still yields no checked state increments `toggleGaps.count` and records per-read `{ attribute, call, error, valueType }` for up to three toggles (never titles or string values), which the daemon logs.

## Manual evaluation steps

Run the password field hard gate first ([`macos-manual-checks.md`](../testing/macos-manual-checks.md), item 18) before enabling either AX flag for real work. Pause or note any window manager or accessibility utility that toggles `AXEnhancedUserInterface` (such as Rectangle, yabai, Homerow, or Shortcat) so it does not race restore.

1. **Negative config check:** Set `BROWX_DESKTOP_APPS=company.thebrowser.Browser` and `BROWX_DESKTOP_AX_ENHANCED_APPS=company.thebrowser.Browser` with `BROWX_DESKTOP_AX_TREE_APPS` unset. Restart the daemon and call `open_session({ engine: "macos-app" })`. Confirm refusal with `desktop-setting-invalid` before any approval prompt.
2. **Baseline check (manual tree only):** Set `BROWX_DESKTOP_APPS=company.thebrowser.Browser` and `BROWX_DESKTOP_AX_TREE_APPS=company.thebrowser.Browser`, leave `BROWX_DESKTOP_AX_ENHANCED_APPS` unset, and restart the daemon. Open the scratch page in Arc:

   ```text
   data:text/html,<label><input type=checkbox checked> Alpha</label><label><input type=checkbox> Beta</label><label><input type=checkbox id=g> Gamma</label><script>g.indeterminate=true</script>
   ```

   Open a `macos-app` session, call `snapshot`, and run the probe while open:

   ```sh
   swift docs/ai-context/testing/ax-checkbox-probe.swift "$(pgrep -x Arc)"
   ```

   Close the session and record the baseline output and daemon log lines.

3. **Opt-in enhanced run:** Add `BROWX_DESKTOP_AX_ENHANCED_APPS=company.thebrowser.Browser`, restart the daemon, open a `macos-app` session on Arc (confirm the approval alert names both the web accessibility tree and screen-reader mode), and call `snapshot`. While the session is open:
   - Run `swift docs/ai-context/testing/ax-checkbox-probe.swift "$(pgrep -x Arc)"`.
   - Inspect `~/Library/Application Support/Browxai/run/ax-tree.journal` (expect `version: 2`, mode `0600`, holding both `AXManualAccessibility` and `AXEnhancedUserInterface` entries for Arc's pid).
   - Close the session, rerun the probe, and verify the journal is removed and `AXEnhancedUserInterface` returned to its prior value.
4. **VoiceOver and crash-replay guards:**
   - Turn VoiceOver on (`Cmd+F5`) before opening a session: verify `AXEnhancedUserInterface` answers `already-on` (if Arc already turned it on) or `voiceover-skipped` (if the app still reads `false` or VoiceOver state is `unknown`), writes no journal entry for it, and stays untouched after close.
   - Start with VoiceOver off, open a session (both flags in journal), press `Cmd+F5` mid-session, confirm `defaults read com.apple.universalaccess voiceOverOnOffKey` reflects the toggle, then close the session (repeat with `Stop Helper` and `pkill -9` + restart). Verify `AXEnhancedUserInterface` is not reset to `false` while `AXManualAccessibility` still follows its own prior rule.
   - With VoiceOver off and a session open, run `pkill -9 -f browxai-desktop-helper`, restart the helper, and verify startup replay restores both flags and removes the journal.
5. **Chrome comparison (Hypothesis 2):** Repeat steps 2 and 3 against `com.google.Chrome` on the same scratch page and record macOS version, Arc version, Chrome version, and Chromium versions.

## Expected log lines

Daemon log (`~/Library/Logs/Browxai/browxai.log`):

```text
session.desktop: web accessibility tree { app: "company.thebrowser.Browser", pid: <pid>, state: "set" | "already-on" | "unsupported" }
session.desktop: screen-reader accessibility mode { app: "company.thebrowser.Browser", pid: <pid>, state: "set" | "already-on" | "unsupported" | "voiceover-skipped" }
desktop: check boxes or toggles without a checked state { app: "company.thebrowser.Browser", count: <n>, samples: [...] }
```

Helper stderr (visible when running the helper standalone or inspecting helper diagnostics):

```text
browxai-desktop-helper: ax-tree: pid <pid> (AXManualAccessibility): enable read kAXErrorAttributeUnsupported (-25205), write kAXErrorSuccess (0), answer set
browxai-desktop-helper: ax-tree: pid <pid> (AXEnhancedUserInterface): enable read kAXErrorSuccess (0), write kAXErrorSuccess (0), answer set
browxai-desktop-helper: ax-tree: pid <pid> (AXEnhancedUserInterface): enable read kAXErrorSuccess (0), write not made, answer already-on
browxai-desktop-helper: ax-tree: pid <pid> (AXEnhancedUserInterface): enable read <AXError> (<code>), write kAXErrorAttributeUnsupported (-25205), answer unsupported
browxai-desktop-helper: ax-tree: pid <pid> (AXEnhancedUserInterface): VoiceOver is running, skipping enable (pid <pid> (AXEnhancedUserInterface): enable read <AXError> (<code>), write not made, answer voiceover-skipped)
browxai-desktop-helper: ax-tree: pid <pid> (company.thebrowser.Browser) AXEnhancedUserInterface: VoiceOver is running, skipping restore and dropping journal entry
browxai-desktop-helper: ax-tree: pid <pid> (company.thebrowser.Browser) AXEnhancedUserInterface: VoiceOver state is unknown, skipping restore and keeping journal entry for next start
browxai-desktop-helper: ax-tree: pid <pid> (company.thebrowser.Browser) <attribute>: prior value unknown, left on until the app quits
```

## Outcome decision table

Use the daemon log, helper log, `ax-checkbox-probe.swift` output, and `snapshot` together to classify every run:

| Outcome                                         | Daemon `state` log          | Helper `ax-tree:` line                                                                         | Probe output on check boxes                                                 | `snapshot` and `toggleGaps`                                               | Diagnosis and next action                                                                                                                           |
| ----------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Enhanced mode exposes state**                 | `set`                       | `write kAXErrorSuccess (0), answer set`                                                        | `AXValue` returns `CFNumber` (`1`, `0`, `2`) or `CFBoolean`                 | `checked=true`, `checked=false`, `checked=mixed`; no `toggleGaps` log     | **Hypothesis 1 confirmed.** Record versions and restore behavior; document `BROWX_DESKTOP_AX_ENHANCED_APPS` as the fix.                             |
| **Enhanced mode set, values still empty**       | `set`                       | `write kAXErrorSuccess (0), answer set`                                                        | `AXValue` still empty `CFString ""`; `AXValueDescription` `kAXErrorNoValue` | No `checked=...`; `toggleGaps` logged with `CFString` / `kAXErrorNoValue` | **Hypothesis 1 falsified** on this Arc build. Compare against `com.google.Chrome` (Hypothesis 2) and inspect listed attributes.                     |
| **Flag already on before open**                 | `already-on`                | `write not made, answer already-on`                                                            | Depends on why flag was already on                                          | No warning; no journal entry written for that attribute                   | Another AX client, VoiceOver, or an earlier `unknown`-prior session left the flag on. Close other AX tools or relaunch Arc and re-run.              |
| **App rejects `AXEnhancedUserInterface` write** | `unsupported`               | `write kAXErrorAttributeUnsupported (-25205), answer unsupported`                              | Unchanged from manual-only baseline                                         | Every `snapshot` repeats the unsupported warning; `toggleGaps` logged     | App build does not accept `AXEnhancedUserInterface`. Flag cannot be used on this build; record app version.                                         |
| **VoiceOver guard blocks write**                | `voiceover-skipped`         | `VoiceOver is running` or `VoiceOver state is unknown`, `skipping enable`                      | `AXEnhancedUserInterface` unchanged; reflects VoiceOver or prior state      | Every `snapshot` repeats the VoiceOver warning                            | Fail-closed guard worked as designed. Turn VoiceOver off (or check `libproc` / prefs health) to run the opt-in test.                                |
| **Enhanced set with `unknown` prior**           | `set`                       | `enable read <err>, write kAXErrorSuccess (0), answer set`; restore logs `prior value unknown` | Check boxes reflect enhanced mode during session                            | Works during session; flag stays on until Arc quits                       | Safe non-destructive behavior, but cleanup requires quitting Arc. Record in run results and adopter docs.                                           |
| **Env var misconfigured**                       | None (`open_session` fails) | None                                                                                           | N/A                                                                         | Refuses with `desktop-setting-invalid` before approval prompt             | Expected in negative test; for live runs ensure app is on `BROWX_DESKTOP_APPS`, `BROWX_DESKTOP_AX_TREE_APPS`, and `BROWX_DESKTOP_AX_ENHANCED_APPS`. |
| **Non-empty `CFAttributedString` or timeout**   | `set`                       | `answer set`                                                                                   | `AXValue` returns `CFAttributedString` or `kAXErrorCannotComplete`          | No `checked=...`; `toggleGaps` logs `CFAttributedString` or timeout error | On timeout, rerun with the Arc window in front. On `CFAttributedString`, update `axStringifiableValue` in the helper.                               |

## Related

- [`docs/ai-context/testing/macos-manual-checks.md`](../testing/macos-manual-checks.md) (items 18, 19, 20, and 22)
- [`docs/ai-context/testing/ax-checkbox-probe.swift`](../testing/ax-checkbox-probe.swift)
- [`CHANGELOG.md`](../../../CHANGELOG.md) (`0.28.0` Fixed entry on macOS check boxes)
- `macos/desktop-helper/accessibility.swift` (`axReadNodeValue`, `toggleGaps`), `macos/desktop-helper/ax-toggle-model.swift`
- `macos/desktop-helper/ax-tree.swift`, `macos/desktop-helper/ax-tree-journal.swift`, `src/engine/adapters/desktop/desktop-ax-tree.ts`
