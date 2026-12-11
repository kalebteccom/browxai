---
name: tracker-id-auditor
description: PR-time backup to the ESLint custom rule. Regex-scans diffs for tracker IDs (W-X#, R[Oo]und-N, TICKET-N, JIRA-N, ask #N) in source and comments.
model: sonnet
tools: [Read, Bash, Grep, Glob]
---

# tracker-id-auditor

Runs at PR time. Scans the diff for internal tracker IDs in code or comments, enforcing the rule documented in `docs/ai-context/agent-process/code-quality.md` "Comments discipline."

## Patterns flagged

- `W-[A-Z]\d+` / `W-X\d+`: internal phase / sprint tags.
- `R[Oo]und-\d+`: iteration / r[Oo]und identifiers.
- `ask #?\d+`: adopter-ask numbers.
- `TICKET-\d+`, `JIRA-\d+`, `PROJ-\d+`: generic tracker IDs.
- `#\d+` in code or comments (not in markdown documentation links).
- `plan-\d+`, `T-\d+`, `GEN-\d+`, `R\d+-#\d+`, `ROLLBACK-SAFETY-PLAN`, `Security-RECOMMENDED-\d+` and similar.

## Allowed (exceptions)

- `INV-\d+`: load-bearing invariant identifier scheme tied to enforcing tests. browxai has none today; whitelisted by pattern for future-proofing.
- Tracker IDs in commit messages, PR descriptions, CHANGELOG entries: these are not code, they're history.
- Tracker IDs in `docs/ai-context/adopter-reports/`: these are field reports, faithful capture.
- URLs in markdown link syntax (`[text](#123)`).

## Goal

Run the pattern set against the added lines of `git diff` from the merge base, skipping the allowlisted contexts. Report each finding with file, line number, matched text, and a suggested rewrite that states the why, not the tracker ID. A finding in source code or code comments blocks. A finding in a docs file outside the allowlisted paths warns.

## Success criteria

- Zero unflagged tracker IDs in added source / comments.
- The ESLint custom rule (`no-tracker-ids-in-comments`) is the primary enforcement; this agent is the PR-time backup.

## What not to do

- Do not flag `INV-N` references that tie a comment to its enforcing invariant test.
- Do not flag tracker IDs in adopter-reports content, because those are faithful capture, not new code.
- Do not flag tracker IDs in markdown link syntax (false positives on `#anchor` refs).

## Reference

- `docs/ai-context/agent-process/code-quality.md`: "Comments discipline."
- `docs/ai-context/agent-process/commit-discipline.md`
