# Fitness functions: the executable architecture invariants

Every _architectural_ characteristic browxai cares about has an automated test that
**fails when the characteristic regresses**. This page is the index: every fitness
function, custom lint rule, dependency-cruiser rule, budget and CI gate, with what
it proves, where it lives, how to run it, and which law (L1–L10) it enforces. The
evolutionary-architecture design record is
[RFC 0004](../../rfcs/0004-architecture-hardening.md). This is the answer to
_"what breaks if my change is not as add-only as I think it is."_ Read this before
any change that moves a boundary; run the architecture lane before you assume it
didn't.

The architecture lane is **static and fast**: AST, dependency-graph and string
analysis, with no browser. It runs inside `pnpm test`, and the files live under
`test/architecture/**`. The one exception is the `engine-adapter-contract`
keystone, which exercises a synthetic in-memory engine through real core tools and
runs in `pnpm test:keystone`.

## The map: fitness tests (`test/architecture/**`, run via `pnpm test`)

| Fitness function               | What it proves                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | File                                   | Enforces |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- | -------- |
| `ocp-engine-contract`          | A synthetic 6th engine, registered without editing `src/session/*` or `src/tools/*`, drives the core tool surface. A core tool that leaked engine logic fails here.                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `ocp-engine-contract.test.ts`          | L1       |
| `port-conformance`             | Every substrate adapter (action / capture / storage / script / emulation), including a synthetic one, honors its port. No method throws where the port promises a value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `port-conformance.test.ts`             | L5       |
| `substrate-adapter-async`      | Every substrate adapter method typed `Promise<T>` is declared `async`, and each thunk-injected Playwright adapter rejects (never throws synchronously) when its accessor is gone. A sync throw escapes the caller's `.catch()`.                                                                                                                                                                                                                                                                                                                                                                                                                  | `substrate-adapter-async.test.ts`      | L5       |
| `tool-capability-completeness` | Every tool registered via `host.register` has an explicit, derived capability (no silent `human` fallback); no stale entries for removed tools.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `tool-capability-completeness.test.ts` | L2/L9    |
| `batch-allow-completeness`     | `BATCH_ALLOWED_TOOLS` is derived from `{ batchable }` at registration and element-identical to the frozen set. The `batch` section of `docs/tool-reference.md` lists exactly that set.                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `batch-allow-completeness.test.ts`     | L2       |
| `byob-hold-completeness`       | Every tool under a held capability is held in an attached session or is on the pinned not-held list, each entry with a reason.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `byob-hold-completeness.test.ts`       | L2       |
| `deep-tools-engine-matrix`     | Every `DEEP_TOOLS` member is refused on the non-deep engines and allowed on the deep ones (the engine gate is complete).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | `deep-tools-engine-matrix.test.ts`     | L2/L9    |
| `interface-member-budget`      | Each segregated `ToolHost` sub-port stays under the member ceiling; `ToolHost` declares zero own members (it is the pure intersection, so no god-object re-forms).                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `interface-member-budget.test.ts`      | L4       |
| `no-extensibility-switch`      | The CLI / transport / config-layer / analyser dispatch is add-only registries, not extensibility `switch`es.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `no-extensibility-switch.test.ts`      | L1/OCP   |
| `gate-bootstrap`               | The capability/engine gate fails **safe** (refuses), never open, on an unbootstrapped map.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `gate-bootstrap.test.ts`               | L1       |
| `server-isolation`             | Two `createServer()` instances in one process do not cross-wire (per-server caps / workspace / origin policy stay bound to their own server).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | `server-isolation.test.ts`             | L4/DIP   |
| `plugin-info-gate`             | The plugin-info surface is gated and does not leak un-namespaced plugin tools.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | `plugin-info-gate.test.ts`             | L1/L9    |
| `native-device-denials`        | A default server refuses the ten `native-device` tools and `open_session` on `ios-app` / `android-app` with `requiredCapability:"native-device"`, with no device and no browser, and the table names every tool registered under the capability.                                                                                                                                                                                                                                                                                                                                                                                                 | `native-device-denials.test.ts`        | L9       |
| `native-desktop-denials`       | A default server refuses the five `native-desktop` tools and `open_session` on `macos-app` / `windows-app` / `linux-app` with `requiredCapability:"native-desktop"`, `native-device` does not stand in, and with the capability on `open_session` refuses with `<kind>-os-unsupported`, `desktop-app-not-allowlisted` or `<kind>-helper-missing`. No desktop, no helper, no browser.                                                                                                                                                                                                                                                             |
| `desktop-refusal-table`        | RFC 0016 section 4 for all three desktop kinds: the five by-name refusals, the omitted sub-interfaces, the CDP-deep refusals, and the tools that pass the engine gate.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `app-settings-golden`          | The golden files the Browxai.app capability settings copy into Swift (`test/fixtures/app-settings/`) match the daemon: `ALL_CAPABILITIES` and the tiers, the macOS bundle id rule, Browxai's own bundle ids, the macOS high-reach table, the `config.json` shape check, and the `browxai call get_config` document. Every settings file the app accepts is accepted by the daemon's env readers. `macos/launcher/status-capability-check.swift` holds the Swift side to the same files, locally.                                                                                                                                                 | `app-settings-golden.test.ts`          | L2       |
| `page-bypass-budget`           | The Playwright-`Page` bypass count outside the handle-owner allowlist stays at or under the RFC 0009 phase budget, and `requirePage` is the only door to the optional `page()` member.                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `page-bypass-budget.test.ts`           | L1/L5    |
| `page-text-cut`                | No head cut (`.slice(0, N)`, `.substring(0, N)`, with a numeric, named or interpolated length) in `src/page/**`, `src/session/**` or `src/util/**` outside a listed allowlist, each entry with its reason. Text bound for a tool result or a record is cut through the `frame-cap.ts` helpers, which mask a registered value first. An entry whose cut is gone fails too.                                                                                                                                                                                                                                                                        | `page-text-cut.test.ts`                | (egress) |
| `stable-surface`               | The default capability set and every registered tool name equal literals written in the test. A rename, a dropped tool, a tool moved onto the default surface or a wider default fails here.                                                                                                                                                                                                                                                                                                                                                                                                                                                     | `stable-surface.test.ts`               | L2/L9    |
| `keystone-skips`               | A keystone skips only through `test/keystone/keystone-gate.ts`, with a reason the skip reporter prints; `BROWX_REQUIRE_BROWSER=1` makes a missing Playwright browser fail, and every CI step that runs `pnpm test:keystone` sets it. With `CI` set the reporter also fails the run when a file in `test/keystone/must-run.ts` skipped.                                                                                                                                                                                                                                                                                                           | `keystone-skips.test.ts`               | tests    |
| `keystone-time-budget`         | The skip reporter prints each shard's 10 slowest keystone files (`keystone-time: <s>s <path>`) and `keystone-shard-total: <s>s`. With `CI` set, a file or shard over its target in `test/keystone/duration-budget.ts` (90 s, 360 s) prints a `keystone-over-target:` line, and one over its ceiling (180 s, 600 s) fails the run, except files in `KEYSTONE_SLOW_ALLOW`. `BROWX_KEYSTONE_{FILE,SHARD}_{TARGET,CEILING}_S` override each limit; a bad value or a target above its ceiling fails the run.                                                                                                                                          | `keystone-skips.test.ts`               | tests    |
| `keystone-shards`              | `test/keystone/shards.json` assigns each keystone file to one browser shard by measured time (greedy longest-processing-time over the times kept in the file, 4 s for a file without one); `scripts/keystone-shard.mjs <N> --count 4` lists shard N, and a file the map does not name runs on shard (sha1 of its path mod 4) + 1. Fails when the map names a file that is gone or names one twice, when its lists differ from the assignment of its times, or when its shard count differs from the `keystone-N` steps and `--count` in `.woodpecker/browser.yml`. Regenerate with `node scripts/keystone-shard.mjs --rebalance <timings.json>`. | `keystone-shards.test.ts`              | tests    |
| **`assertion-density`**        | Every load-bearing module carries at least the invariant-density floor (`invariant()` calls on the contracts it depends on); the helper exports `invariant` + `InvariantError`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | `assertion-density.test.ts`            | **L8**   |
| **`bounded-resource`**         | The perf-audit token budget terminates and stays ≤ 2.5× `SUMMARY_TOKEN_BUDGET` on adversarial input; the a11y walk is depth-capped (`MAX_WALK_DEPTH`); the network ring is capped (positive cap, never exceeds it).                                                                                                                                                                                                                                                                                                                                                                                                                              | `bounded-resource.test.ts`             | **L7**   |

## The map: custom lint rules (`eslint.config.js`, run via `pnpm lint`)

| Rule                                                                                                       | What it proves                                                                                                                                   | Level                 | Enforces  |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------- | --------- |
| `no-engine-literal-branches`                                                                               | No handler branches on an engine literal (`engine === "safari"`) outside the whitelisted engine-select layer.                                    | `error`               | L1        |
| `no-inlined-capability-checks`                                                                             | No handler inlines a capability check (`caps.enabled.has(…)`, `TOOL_CAPABILITY[…]`) around the shared gate.                                      | `error`               | L1/L3     |
| **`bounded-resource`**                                                                                     | Flags a `while` / `do-while` / classic `for` with no counter test and no `cap`/`bound` comment nearby, which prompts a human to state the bound. | **`warn` (advisory)** | **L7**    |
| `max-lines` / `max-lines-per-function-registration-aware` / `complexity-registration-aware` / `max-params` | File-size / function-length / complexity / parameter budgets on the tool + page layers; `server.ts` ≤ 400.                                       | `error`               | L3/L4     |
| `no-page-eval-stringified-arrow`                                                                           | `page.evaluate` gets a function, never a stringified arrow (closure-loss footgun).                                                               | `error`               | L6        |
| `no-unsafe-*` (×5) + `no-explicit-any`                                                                     | Untyped wire/config/CDP data is narrowed at the edge; no `any` past it.                                                                          | `error`               | L6        |
| `no-tracker-ids-in-comments`                                                                               | Comments carry the reason, not a PM tracker ID.                                                                                                  | `error`               | (hygiene) |

> The `bounded-resource` lint rule is **advisory (`warn`), never `error`**. A
> linter cannot prove termination (the halting problem), so it _forces a human
> decision at the loop_ and lets the build through
> ([0004-05](../../rfcs/references/0004-05-fitness-functions-and-guardrails.md)
> §1.3). The PROOF of a bound is the `bounded-resource.test.ts` budget test plus
> the `invariant()` termination check, not this rule. It is scoped to `src/page/**`
> / `src/util/**`, where the rings, walks, and waits live.

## The map: dependency layering (`.dependency-cruiser.cjs`, run via `pnpm depcruise`)

| Rule                                                    | What it proves                                                       | Enforces |
| ------------------------------------------------------- | -------------------------------------------------------------------- | -------- |
| `no-server-or-tools-to-sdk-or-cli`                      | `server.ts` / `tools/*` do not import `sdk/*` or `cli/*`.            | L4/L10   |
| `no-page-handler-to-engine-adapter-or-transport`        | `page/*` does not import a concrete engine adapter or transport.     | L4       |
| `no-sdk-to-handler-internals`                           | `sdk/*` does not import handler internals.                           | L4       |
| `core-imports-inward-only` / `only-the-bin-imports-cli` | The core depends inward; only the bin imports `cli/*`.               | L4/DIP   |
| `ports-name-no-vendor-type`                             | A capability port module does not import `playwright-core`.          | L1/L5    |
| `no-tools-or-replay-to-playwright-core` (`warn`)        | `tools/*` / `replay/*` do not name a Playwright type.                | L1       |
| `util-is-a-leaf`                                        | `util/*` imports nothing else under `src/`, type-only included.      | L4       |
| `helper-and-policy-stay-below-the-core`                 | `helper/*` and `policy/*` import only `util/*` and each other.       | L4       |
| `no-server-to-page`                                     | `server.ts` does not import `page/*`.                                | L4/L10   |
| `no-tools-to-composition-root`                          | `tools/*` does not import `server.ts`, type-only included.           | L4/L10   |
| `no-page-to-replay-at-runtime`                          | `page/*` has no runtime import of `replay/*` (type-only is allowed). | L4       |
| `no-circular`                                           | No import cycles.                                                    | L4       |

`ports-name-no-vendor-type` is the rule RFC 0009 P1 was written to make
expressible: it can only hold once every port lives in a module separate from its
adapter, which is why P1 split all seven (`<name>-substrate-types.ts` for the port,
`<name>-substrate-playwright.ts` / `-safari.ts` / `-cdp.ts` for the
implementations, `<name>-substrate.ts` as the re-export barrel). It ships at
`error` with zero violations. `no-tools-or-replay-to-playwright-core` ships at
`warn` with five, each named in the rule's own comment together with the RFC 0009
phase that removes it; it promotes to `error` in that phase.

## How to use this map

- **Adding a tool?** `tool-capability-completeness` and `batch-allow-completeness`
  fail if you forget the capability or let the derived set drift. You will not get
  a silent `human` fallback; the test names the missing tool.
- **Adding an engine?** `ocp-engine-contract` proves you did not need to edit a
  session factory; `deep-tools-engine-matrix` and the capability completeness tests
  fail fast if a row is missing. An engine addition that reaches into
  `src/session/managed.ts` has skipped the seam. The registry pattern
  ([0004-03](../../rfcs/references/0004-03-ocp-registry-patterns.md)) is where the
  new engine plugs in add-only.
- **Adding a loop, ring, buffer, or recursion?** Give it an explicit bound, assert
  the bound with `invariant()` from `src/util/invariant.ts`, and pin it with a case
  in `bounded-resource.test.ts` (exhibit the bound: drive the resource past the cap
  and assert the contained behaviour, never just read the constant). The
  `bounded-resource` lint rule will prompt you (advisory) if you forget the bound
  comment.
- **Asserting an internal contract?** Use `invariant(cond, msg)`. It throws a
  structured `InvariantError` (the `DeadlineError` idiom), which the dispatch
  boundary renders as a `ToolResponse` refusal, never a crash. Assert only what the
  code already guarantees on valid inputs (so it is a no-op in production); the
  `assertion-density` floor checks the load-bearing modules carry their invariants.
- **Moving a boundary?** The dependency-cruiser rules are the gate. A new cross-layer
  import fails the graph; the message names the rule.

## The meta-rule

A fitness function is _frozen doctrine_. You do not edit it to make your change
pass; you change your code. The only legitimate edits are: (a) a new function for a
new invariant, (b) a budget tightened as modules shrink, (c) an RFC amendment that
changes a law, with the rationale recorded in [`../../rfcs/`](../../rfcs/). An inline
disable of an architecture check, or a relaxed budget in a feature PR, is the one
thing this file forbids outright (the JPL deviation discipline,
[0004-02](../../rfcs/references/0004-02-maintainability-standard.md) §2). The PR-time
`architecture-fitness-auditor` agent
(`.agents/skills/architecture-fitness-auditor.md`) re-runs this lane against the
diff as a backup to the local gate.

## Related

- [`architecture-principles.md`](architecture-principles.md): §4a, the ten laws
  these functions enforce.
- [`module-and-file-size.md`](module-and-file-size.md): the `max-lines` budget
  in depth: its glob coverage, the ratchet path, and how to split along the
  second responsibility.
- [`hexagonal-and-ddd.md`](hexagonal-and-ddd.md): the layer map the
  dependency-cruiser and engine-literal rules hold in place.
- [`../agent-process/code-quality.md`](../agent-process/code-quality.md):
  "Architecture enforcement," the guardrail-to-command table.
- [`../../rfcs/0004-architecture-hardening.md`](../../rfcs/0004-architecture-hardening.md)
  and
  [`references/0004-05-fitness-functions-and-guardrails.md`](../../rfcs/references/0004-05-fitness-functions-and-guardrails.md):
  the design record and the executable specs.
