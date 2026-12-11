---
name: tool-author
description: Adds a new MCP tool to browxai end-to-end, covering gate definition, capability map, handler, registry composition, threat-model row, unit + keystone coverage, and docs.
model: opus
tools: [Read, Edit, Write, Bash, Grep, Glob]
---

# tool-author

Adds a new MCP tool to browxai's curated surface.

## Goal

A tool that has:

- A Zod schema for input + output in the tool handler file (`src/page/<tool>.ts` or `src/session/<tool>.ts`).
- A capability decision: default-on (`read` / `navigation` / `action` / `human`) or off-by-default. A new capability goes in `src/util/capabilities.ts`.
- A handler that returns ActionResult per `src/page/actionresult.ts`. Page-side code is a real TypeScript function literal with `/// <reference lib="dom" />`.
- A `register()` call in `src/server.ts`. `server.ts` is composition only, with no business logic.
- A row in `docs/threat-model.md` and a row in `docs/tool-reference.md`.
- A hermetic unit test, `src/page/<tool>.test.ts`, with mocked Playwright.
- A keystone test, `test/<tool>.keystone.test.ts`, against real Chromium. It is required for any tool calling `page.evaluate` / `locator.evaluate`.
- A capability-gate test asserting the gate blocks with a structured `capability-denied` when the capability is unset, not a silent no-op.
- A CHANGELOG entry under `## Unreleased ### Added`.

## Success criteria

- All quality-gate commands exit 0 (`pnpm typecheck && pnpm test && pnpm test:keystone && pnpm lint && pnpm format:check && pnpm build`).
- The tool is exposed only when its required capabilities are granted.
- The keystone test exercises the page-side function against real Chromium.
- Docs-impact pass complete: tool-reference + threat-model + CHANGELOG.

## What not to do

- Do not inline capability checks in the handler beyond calling the shared gate.
- Do not stringify page-side functions; use real function literals.
- Do not skip the keystone test because the unit test passes: the dom_export class silently passes unit tests.
- Do not add tracker IDs (`W-X#`, `TICKET-N`, etc.) to source, comments, or commit body.

## Reference

- `docs/ai-context/tool-registration/server-tool-registry.md`
- `docs/ai-context/page-side-functions/pattern.md`
- `docs/ai-context/page-side-functions/dom-export-trap.md`
- `docs/ai-context/testing/qa-patterns.md`
