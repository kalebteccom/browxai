# Investigations

Root-cause write-ups for tricky bugs, performance traps, and page-side function gotchas: the kind of issue a future maintainer would otherwise hit a second time before remembering it had been solved. Time-ordered. Each entry captures the symptom, the hypothesis chase, the actual root cause, and whatever discipline change (if any) followed.

## When to file one

After solving a non-obvious issue where the path from symptom to cause was non-linear, or where the cause sits in a layer (browser internals, Playwright semantics, page-side JS quirks) that future eyes wouldn't naturally suspect. Skip filing for run-of-the-mill bugs whose fix is its own documentation.

## Loop

1. Investigation lands as `<YYYY-MM-DD>-<slug>.md`.
2. If the lesson generalizes, cross-reference it from the closest in-context spot, typically `docs/ai-context/agent-process/code-quality.md` or a pattern doc in the `docs/ai-context/page-side-functions/` tree.
3. If the investigation produced a discipline change or a surface change, the originating doc links back to the CHANGELOG entry or roadmap phase that landed the fix.

## Investigations

- [`2026-05-27-screenshot-marks.md`](2026-05-27-screenshot-marks.md): `screenshot_marks` rendering behavior; page-side overlay lifecycle and capture-window race conditions surfaced during a debugging session.
- [`2026-12-04-macos-agent-window-isolation.md`](2026-12-04-macos-agent-window-isolation.md): design note on letting a `macos-app` session drive one granted window while the owner keeps working: a per-session window lock, Accessibility-first and `postToPid` input on Chromium-based apps, and agent-owned displays or sessions, with a spike checklist.
- [`2026-12-06-onboarding-ux-audit.md`](2026-12-06-onboarding-ux-audit.md): audit of every first-run surface (install paths, CLI first run, the app's welcome and empty states, permissions, approvals, languages) against four onboarding standards, with severities and a slice list for a first-run RFC.
- [`2026-12-07-windows-compat-audit.md`](2026-12-07-windows-compat-audit.md): audit of POSIX-only assumptions and Windows (`win32`/NTFS) incompatibilities across `src/` and tests, with exact `file:line` references, severities, fixes, and ordered implementation slices (`W6` to `W12`).
