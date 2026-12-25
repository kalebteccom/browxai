# Three test layers: unit, plugin-integration, keystone

browxai has three test layers. Pick the right one. Picking wrong silently passes broken page-side code, or never exercises the contract at all.

## Unit tests (`*.test.ts` colocated with handlers)

- Run on `pnpm test`.
- Hermetic: mocked Playwright (`page.evaluate`, `locator.evaluate`, network, console).
- Fast, and blind to page-side bugs. A unit test with a mocked `locator.evaluate` calls the page-side function directly in Node. That works fine even when the function is a broken stringified expression. The dom_export / element_export class silently passes here.
- Use unit tests for: input validation, output shaping, capability-gate routing, ActionResult construction, error-path branching, deadline composition.

## Plugin-integration tests (`packages/plugins/<name>/test/`)

- Run on `pnpm --filter <plugin> test` or as part of `pnpm -r test`.
- Real plugin runtime + mocked host app.
- Use plugin-integration tests for: manifest contract conformance, `register(api)` flow, capability composition with the substrate, namespace exposure.

## Keystone tests (`test/*.keystone.test.ts`)

- Run on `pnpm test:keystone`.
- Real headless Chromium. Real page navigation. Real DOM.
- Mandatory for any tool calling `page.evaluate` / `locator.evaluate`.
- Use keystone tests for: page-side function regression, end-to-end flow against a fixture page, ActionResult shape against real navigation / structure-change signals, capability-gate denial path (asserting `capability-denied` envelope shape).

### Keystone skips

A keystone skips only through `test/keystone/keystone-gate.ts`, and every skip names its reason. `test/architecture/keystone-skips.test.ts` fails on a `describe.skip`, `it.skipIf`, `ctx.skip()` or `skip: true` anywhere else under `test/keystone/`.

- `gatedDescribe(engineGate("chromium" | "firefox" | "webkit"))`: the file needs a Playwright browser. A missing binary skips, and with `BROWX_REQUIRE_BROWSER=1` it throws at module load, so the file fails. The CI browser shards (`.woodpecker/browser.yml`) set it, because the image installs all three engines.
- `gatedDescribe(hostGate(available, reason))`: the file needs something no CI box has. Today that is an Android device (`android`, `android-app`), an iOS simulator (`ios-app`), a real iPhone (`ios-device`, via `BROWX_KEYSTONE_IOS_*`), macOS safaridriver (`safari`), a running Electron app (`electron`, via `BROWX_ELECTRON_CDP`) and a non-Windows host (`bridge`, `shell-route`). These skip in CI and run by hand.

After the run, `test/keystone/skip-reporter.ts` prints `keystone: N run, M skipped` and one line per skipped file with its reason. Each CI shard prints its own slice. A skip printed with `no reason given` came from outside the gate.

A keystone that returns early from inside a test body still passes silently, and no check catches it. Put the condition in a gate.

## Zero-sleep waits

Applies to unit tests, plugin-integration tests, keystones, and check scripts.

- **Wait on state or events, not fixed timers.** Replace fixed sleeps (`waitForTimeout`, `setTimeout`, sleep helpers) with a concrete event listener or a bounded state wait that polls fast (`25-50 ms`), such as `waitFor` from `test/keystone/fixture.ts`. New keystones add no fixed sleeps, and existing sleeps are replaced with state waits when their file is next edited.
- **Allow fixed sleeps only for two narrow cases.** Keep a sleep only for a genuine negative-assertion observation window ("nothing happens for N ms") or an unavoidable external-fake settle gap, and require a concise one-line comment explaining why.
- **Never rewrite layout or static scripts into slow sleep-and-recheck loops.** Avoid slow poll loops in `scripts/check-layout.mjs` and `website/` checks that blow CI budgets; any state wait must poll fast (`25-50 ms`) with a bounded timeout.
- **Unit timeout budget (`15 s` CI) and `fsyncSync`.** `vitest.config.ts` sets `testTimeout` to `15 s` in CI (`5 s` locally). On contended CI runners, `fsyncSync`-heavy higher-level unit tests can exceed that budget. Stub only `fsyncSync` via `vi.mock("node:fs", ...)` in higher-level tests, while keeping real `fsync` durability tests in the dedicated store/config unit tests (`src/util/config-file-write.test.ts`, `src/cli/runtime-store.test.ts`, `src/cli/init-user-config.test.ts`).

## The decision rule

- Pure logic, no page touch → **unit**.
- Plugin runtime contract → **plugin-integration**.
- Anything that runs in the browser → **keystone**, no exceptions.

Picking unit-only for a page-side handler is how dom_export shipped broken. Don't repeat the lesson.

## Related

- [`qa-patterns.md`](qa-patterns.md)
- [`../page-side-functions/dom-export-trap.md`](../page-side-functions/dom-export-trap.md)
