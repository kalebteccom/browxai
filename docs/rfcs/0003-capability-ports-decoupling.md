# RFC 0003: Engine-blind tool surface via capability ports

**Date:** 2026-06-13
**Status:** Implemented and verified through P5 (2026-12-25). P1 to P3 landed the first seven capability ports (`SnapshotSubstrate`, `NetworkSubstrate`, `ActionSubstrate`, `CaptureSubstrate`, `StorageSubstrate`, `ScriptSubstrate`, `EmulationSubstrate`). P4 and P5 were completed across RFC 0004 (`EngineRegistry`, dependency-cruiser layering, module splits) and RFC 0009 (`TargetSubstrate`, `ElementSubstrate`, `EventSubstrate`, and deletion of `BrowserSession.page()`). Ten vendor-free capability ports now ship under `src/page/*-substrate-types.ts`, `src/server.ts` has zero `page()` or `src/page/` references, engine-literal dispatch above the seam is banned at `error`, and project-wide dependency-inversion boundaries across `src/session/`, `src/policy/`, `src/plugin/`, and `src/sdk/` are enforced and documented in `docs/ai-context/architecture/`. **Author:** Claude (architecture).
**Trigger:** Owner directive. The MCP server (`src/server.ts`) and the page tools are hard-coupled to Playwright `Page` / CDP and now carry per-engine `if (engine === "safari")` branches. Make the whole tool surface depend on **capability ports**, not on a concrete engine. Apply SOLID across the project, conforming to [`docs/ai-context/agent-process/code-quality.md`](../ai-context/agent-process/code-quality.md) and [`docs/ai-context/architecture/architecture-principles.md`](../ai-context/architecture/architecture-principles.md).

This extends [RFC 0002](0002-multi-engine-bidi.md): that RFC introduced the `BrowserEngine` port + the `SnapshotSubstrate` / `NetworkSubstrate` capability ports and proved the strangler-fig migration with five engines. This RFC generalises that **proven** pattern to **every** capability family so no tool handler, and ultimately no module above the engine seam, names Playwright, CDP, or an engine.

## SRP decomposition: RESOLVED (2026-06-13)

The line-count half of the problem below is **fixed**: `src/server.ts` is now **382 lines**, a pure composition root (resolve config/policy → `buildSessionRegistry` → `buildHost` → `register*Tools(host)` → `wirePluginRuntime` → return). All ~190 `register()` blocks moved into per-family modules under `src/tools/*` (read-observe, action, gesture-network, deep, capture-report, canvas, storage, forms-recording, session-policy, emulation-config, input, extensions-batch), each taking a single `ToolHost` seam (`src/tools/host.ts`) that bundles the shared closures; the host closures themselves moved to `buildHost` (`src/tools/host-build.ts`), the session factory to `buildSessionRegistry` (`src/tools/session-registry.ts`), and the plugin runtime to `wirePluginRuntime` (`src/tools/plugin-runtime.ts`). Pure structural refactor: 1834 unit tests + the five-engine keystones (incl. real Safari) stayed green at every step. The engine-blindness work below (capability ports) is the orthogonal, already-landed half.

## The problem (measured, original framing)

`src/server.ts` was 13,247 lines and is supposed to be **registry composition only** (per code-quality.md §SRP). It was not:

- **135** direct `sess.page()` / `.context()` calls in tool handlers, every one a hard dependency on a Playwright `Page`.
- **15** `ctxFor(e)` sites build an `ActionContext { page, … }` and hand it to `actions.*`; the action path is Playwright-typed end to end.
- **11** `if (engine === "safari")` / `sess.safari?.()` branches (added landing Safari, the first non-Playwright engine). A handler that branches on engine is an **open/closed violation**: a sixth engine means editing every branched handler again.
- **32** `requireCdp()` sites, the **correctly-gated** CDP-deep tools (perf/coverage/heap/…); they genuinely require CDP and refuse on engines without it. That is the honest-gating pattern, **not** a coupling smell, and is out of scope here.

The smell is concentrated in the **capability families that have NO port yet**: action, capture, storage, script, input, emulation. Snapshot and network already have ports (RFC 0002 P2a/P2b) and are engine-blind today.

## The principle: dependency inversion at the capability boundary

A tool handler must depend on **what it needs done** (an abstract capability), never on **who does it** (Playwright / CDP / WebDriver). The dependency arrow points inward: `tool handler → capability port (interface) → engine adapter → Playwright | CDP | safaridriver`. No arrow ever points back out toward a concrete engine from a handler.

This is already true for snapshot (`ctx.snapshotSubstrate.compose(...)`) and network (`ctx.networkSubstrate.openActionTap()`). The target is that it is true for **all** capabilities.

## The target port surface

Each capability family is a segregated port (interface segregation: a handler asks for the one capability it needs). Engines declare which they implement via the existing `EngineCapabilities`; a tool whose capability the engine lacks structured-refuses through the existing gate, never crashes.

| Port                   | Methods (representative)                                                                                     | Status                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| `SnapshotSubstrate`    | `compose`, `a11yTree`                                                                                        | ✅ shipped (`src/page/snapshot-substrate-types.ts`)                     |
| `NetworkSubstrate`     | `http`/`ws` rings, `openActionTap`, `fetchBody`, `route`/`routeQueue`/`unroute`                              | ✅ shipped (`src/page/network-substrate-types.ts`)                      |
| **`ActionSubstrate`**  | `navigate`, `click`, `fill`, `press`, `hover`, `select`, `scroll`, `goBack`, `goForward`, `mouse`, `gesture` | ✅ shipped (`src/page/action-substrate-types.ts`; absorbs input/touch)  |
| **`CaptureSubstrate`** | `screenshot`, `pdf`, `video`                                                                                 | ✅ shipped (`src/page/capture-substrate-types.ts`)                      |
| **`StorageSubstrate`** | `cookies` (get/set/list/delete/clear), `localStorage`, `sessionStorage`, `idb`, `caches`                     | ✅ shipped (`src/page/storage-substrate-types.ts`)                      |
| **`ScriptSubstrate`**  | `evaluate`, `exposeBinding`, `addInitScript`                                                                 | ✅ shipped (`src/page/script-substrate-types.ts`)                       |
| `EmulationSubstrate`   | viewport / locale / timezone / UA / geolocation / colour-scheme                                              | ✅ shipped (`src/page/emulation-substrate-types.ts`)                    |
| `TargetSubstrate`      | `url`, `title`                                                                                               | ✅ shipped (`src/page/target-substrate-types.ts`, RFC 0009 P1)          |
| `ElementSubstrate`     | element resolution, box measurement, state/text/count probes (`verify_*`, `find`, `plan`)                    | ✅ shipped (`src/page/element-substrate-types.ts`, RFC 0009 P2)         |
| `EventSubstrate`       | vendor-free console and lifecycle event stream (`ConsoleBuffer`, `ReplaySession`)                            | ✅ shipped (`src/page/event-substrate-types.ts`, RFC 0009 P4)           |
| `InputSubstrate`       | coordinate mouse/touch/wheel/gesture                                                                         | ✅ folded into `ActionSubstrate` (RFC 0009 P3; no separate port needed) |
| `Deep` (raw CDP)       | perf / coverage / heap / clock / SW-intercept / virtual-authenticator                                        | ✅ gated escape hatch (`requireCdp`); stays gated, NOT ported           |

Each port is selected **by capability** at session creation (the engine's declaration), captured once per session, so the hot path is a captured-handle delegate with no per-call allocation, identical to how `snapshotSubstrateFor` / `networkSubstrateFor` work today.

## The engine-blind handler contract

After migration a handler reads:

```ts
register("click", { … }, async (args) => {
  const g = gateCheck("click"); if (g) return g;
  const e = await entryFor(args.session);
  const c = await confirmByobAction("click", confirmCtxFor(e)); if (!c.ok) return denyContent("click", c);
  return asActionResultText(actionsFor(e).click(asTarget(args, "click", e.refs), opts(args)));
});
```

No `sess.page()`, no `ctxFor`, no `if (engine === …)`. `actionsFor(e)` returns the engine's `ActionSubstrate` (the same selector-by-capability shape as `snapshotSubstrateFor(e.session)`). `server.ts` is back to registry composition + gate composition only; the engine specifics live in the adapters.

## Phasing (strangler-fig: gate green every step, the RFC 0002-proven discipline)

Each phase introduces ONE port, ports BOTH the existing Playwright/CDP behaviour (byte-identical for the four Playwright engines, verified by their keystones) AND the Safari behaviour (the branches added in the Safari landing collapse INTO the Safari adapter), then deletes the now-dead handler branches. No phase changes external behaviour; the engine keystones (chromium/firefox/webkit/android/safari) are the regression gate.

- **P1: `ActionSubstrate`** (the hottest, most-coupled path; the 15 `ctxFor` sites + the 8 Safari action branches). `PlaywrightActionSubstrate` wraps today's `actions.*` verbatim; `SafariActionSubstrate` wraps `safari-actions.*` verbatim; `actionsFor(e)` selects. Handlers lose `ctxFor` + the safari branches.
- **P2: `CaptureSubstrate` + `StorageSubstrate` + `ScriptSubstrate`** (screenshot / cookies+web-storage / eval). Collapses the remaining Safari handler branches (screenshot/cookies/eval) + the page() leakage in those families.
- **P3: `EmulationSubstrate` + `InputSubstrate`** (viewport/locale/UA/…, coordinate input). Most are CDP-deep and already gate off-Chromium; the port makes the gating declarative instead of per-handler.
- **P4: residual `sess.page()` sweep**, the long tail (frames, workers, downloads, dialogs, …). Each either moves behind an existing port or is honestly gated. Target: **zero** `sess.page()` in `server.ts`.
- **P5: project-wide application**. Apply the same dependency-inversion review to `src/session/`, `src/policy/`, `src/plugin/` (the plugin runtime is already DI'd via `PluginApi`), `src/sdk/` (already on a `Transport` abstraction). Document the per-module port boundaries in `docs/ai-context/architecture/`.

## SOLID mapping

- **SRP**: `server.ts` returns to registry-composition-only; capability logic lives in its port impl, one family per module.
- **Open/closed**: a new engine adds adapters, never edits a handler. The `if (engine === "safari")` branches (an OCP violation) are deleted.
- **Liskov**: every adapter returns the universal `ActionResult` / substrate shapes; an adapter that returns a partial shape is a bug the keystone catches.
- **Interface segregation**: segregated per-capability ports; a handler depends only on the family it uses.
- **Dependency inversion**: handlers depend on the port interfaces; adapters depend on Playwright/CDP/WebDriver. The arrow never reverses.

## Scope + non-goals

In scope: the capability-port surface for `server.ts` + the page tools + the session layer. Out of scope: the 32 CDP-deep tools (correctly gated already), the `Deep` escape hatch (a deliberate raw-CDP capability, not a leak), and any behaviour change (this is a pure decoupling; outputs are byte-identical per engine).

## P4 and P5 verification (2026-12-25)

Static source verification against the codebase confirms P4 and P5 are complete (carried to completion alongside RFC 0004 and RFC 0009):

- **P4 (`sess.page()` sweep and long-tail gating):**
  - `src/server.ts` has zero `page()`, zero `requirePlaywright`, and zero `src/page/` imports, enforced by `.dependency-cruiser.cjs` (`no-server-to-page`, `severity: "error"`) and `eslint.config.js:812` (`max-lines: 280` code lines).
  - `BrowserSession.page()` was deleted from `src/session/types.ts` (RFC 0009 P5) and replaced by the optional engine-named `playwright?(): PlaywrightSessionHandle` escape hatch. `test/architecture/port-conformance.test.ts` asserts `"page" in session` is `false` for all 11 `EngineKind` values and `playwright?()` presence matches `subInterfaces.has("page")`.
  - The six engine-check sites remaining after P3 are eliminated: all substrate selectors folded into `EngineRegistry` (`src/engine/registry.ts`, `EngineEntry.makeSubstrates`), enforced by `.dependency-cruiser.cjs:113` (`only-the-engine-bundle-selects-a-substrate`) and `eslint.config.js:158` (`no-engine-literal-branches`, `error`), and the `open_session` URL read (`src/tools/session-lifecycle-tools.ts:304`, `openedUrlFor(targetFor(e))` in `src/tools/session-lifecycle-format.ts:88-90`) routes through `TargetSubstrate`.
  - Ten vendor-free capability ports live in `src/page/*-substrate-types.ts`, enforced by `.dependency-cruiser.cjs:85` (`ports-name-no-vendor-type`, `reachable: true`, `severity: "error"`) and `test/architecture/port-module-naming.test.ts` (floor pinned at `>= 10` ports). `verify_*` moved onto `ElementSubstrate`; touch/mouse/gesture moved onto `ActionSubstrate`; pdf/video moved onto `CaptureSubstrate`; route/unroute moved onto `NetworkSubstrate`; console/lifecycle events moved onto `EventSubstrate`.
  - Residual Playwright-only tools (`frames_list` via `subInterfaceGate("frames_list", "page", e)` at `src/tools/read-observe-dom-tools.ts:362`, plus Playwright-only paths in workers, HAR, downloads, dialogs, and DOM export) route exclusively through `requirePlaywright` / `requirePlaywrightPage` (`src/engine/session-playwright.ts`), which throws a structured engine-naming refusal on non-Playwright engines, and stay bounded by `test/architecture/page-bypass-budget.test.ts` (`BUDGET = 85` handle uses across 33 Playwright-only files above the seam; `src/tools/*` has zero `playwright-core` type imports under `.dependency-cruiser.cjs:129`).
- **P5 (project-wide dependency inversion and architecture docs):**
  - `src/session/`: `managed.ts`, `incognito.ts`, and `byob.ts` (24/26/27 lines) are pure mode factories delegating to `engineEntry(engine).makeAdapter({ ...opts, launchMode })`; policy state classes (`*-policy.ts`, `device-emu-state.ts`) share `PolicyRecordBuffer<T>` (`src/session/policy-buffer.ts`) and are separated from Playwright attach adapters (`*-attach.ts`) and page scripts (`*-page-script.ts`); post-creation wiring lives in engine-owned `postWire`.
  - `src/policy/`: zero `playwright-core` and zero `engine`/`session`/`page`/`tools`/`sdk`/`cli` imports; imports only `src/util/*` and `src/helper/*`, enforced by `.dependency-cruiser.cjs:181` (`helper-and-policy-stay-below-the-core`, `error`).
  - `src/plugin/`: DI'd via `PluginApi` (`src/plugin/types.ts`) with add-only registries (`command-registry.ts`, `package-manager.ts`), zero `playwright-core` imports, and cross-directory imports limited to `src/util/*`.
  - `src/sdk/`: DI'd via `SdkTransport` (`src/sdk/transport.ts`) and `src/sdk/transport-registry.ts`, zero `playwright-core`/`page`/`session`/`engine` imports, enforced by `.dependency-cruiser.cjs:49` (`no-sdk-to-handler-internals`, `error`, single bootstrap exception `src/tools/tool-metadata.ts`).
  - Per-module port boundaries are documented in `docs/ai-context/architecture/hexagonal-and-ddd.md`, `docs/ai-context/architecture/fitness-functions.md`, `docs/ai-context/architecture/engine-adapters.md`, and `docs/ai-context/architecture/repo-map.md`.

## References

- [RFC 0002](0002-multi-engine-bidi.md): the `BrowserEngine` port + the first two capability ports (snapshot, network) + the five-engine proof.
- [`docs/ai-context/architecture/engine-adapters.md`](../ai-context/architecture/engine-adapters.md): the per-engine capability matrix.
- [`docs/ai-context/agent-process/code-quality.md`](../ai-context/agent-process/code-quality.md): the SOLID bar this conforms to.
