// Deterministic Math.random (capability `action`).
//
// Wraps Playwright `context.addInitScript` via `ContextBindingBudget` to inject
// a Mulberry32 PRNG that replaces `Math.random` at every realm bootstrap. Each
// navigation gets a fresh deterministic stream starting from the active seed,
// without any `framenavigated` re-push that could rewind mid-document draws.
//
// Reset semantics:
//   - `seed_random({ seed })` with a finite, non-negative integer seed installs
//     a keyed init script (`seed-random:init`) on the `BrowserContext` and
//     updates the current page realm immediately.
//   - Re-seeding with a different seed disposes the previous init script (when
//     Playwright returns a `Disposable`) and registers the new seed so future
//     documents boot directly on the updated seed.
//   - Re-applying the same unchanged seed is a no-op both for the context init
//     script and for the current document, so `Math.random` never rewinds
//     mid-document.
//
// Scope notes:
//   - `crypto.randomUUID` / `crypto.getRandomValues` are untouched.
//   - Workers do not run document init scripts.
//   - On attached sessions the init script goes on the session's own page and
//     the popups opened from it, before or after the call, and stays there while
//     the page lives (surfaced as a `warning` on the tool result).

import type { Page } from "playwright-core";
import { contextBindingBudget, type BindingHost } from "../session/context-binding-budget.js";

const SEED_RANDOM_INIT_SCRIPT_KEY = "seed-random:init";

export interface SeedRandomInput {
  /** Non-negative finite integer seed. 0 is valid. */
  seed: number;
}

export interface SeedRandomState {
  seed: number;
}

const MAX_SEED = 0xffffffff; // 2^32 - 1, Mulberry32's state domain

/**
 * The page-side init script. Defined as a string so Playwright can serialise
 * it intact to every new document. Tracks the configured initial seed
 * (`__browxSeedInit`) separately from the advancing PRNG state (`__browxSeed`)
 * so the init script re-run with the same seed is a no-op and never rewinds
 * mid-document, while a new seed resets the stream immediately. `reset` is set
 * for an explicit `seed_random` call, which restarts the stream even when the
 * seed is unchanged, so a rerun in the same document reproduces it.
 *
 * Mulberry32 is small, fast, and deterministic for reproducing test flakes;
 * it is not cryptographic and does not replace `crypto`.
 */
function buildInitScript(seed: number, reset = false): string {
  return `(() => {
  const nextSeed = ${seed} >>> 0;
  // Idempotent: a repeat run with the same seed is a no-op unless it resets;
  // a different seed resets state.
  if (Object.prototype.hasOwnProperty.call(globalThis, "__browxSeed")) {
    if (!${reset} && globalThis.__browxSeedInit === nextSeed) return;
    globalThis.__browxSeedInit = nextSeed;
    globalThis.__browxSeed = nextSeed;
    return;
  }
  let state = nextSeed;
  let initSeed = nextSeed;
  Object.defineProperty(globalThis, "__browxSeedInit", {
    configurable: true,
    enumerable: false,
    get() { return initSeed; },
    set(v) { initSeed = (v | 0) >>> 0; },
  });
  Object.defineProperty(globalThis, "__browxSeed", {
    configurable: true,
    enumerable: false,
    get() { return state; },
    set(v) { state = (v | 0) >>> 0; },
  });
  const mulberry32 = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  try {
    Object.defineProperty(Math, "random", {
      configurable: true,
      writable: true,
      value: mulberry32,
    });
  } catch {
    // Fallback if Math.random is non-configurable in some embedder; assign anyway.
    Math.random = mulberry32;
  }
})();`;
}

function normalize(input: SeedRandomInput): SeedRandomState {
  const s = input.seed;
  if (
    s === undefined ||
    s === null ||
    !Number.isFinite(s) ||
    !Number.isInteger(s) ||
    s < 0 ||
    s > MAX_SEED
  ) {
    throw new Error(
      `seed_random: seed must be a non-negative integer in [0, ${MAX_SEED}] (got ${JSON.stringify(s)})`,
    );
  }
  return { seed: s };
}

/** Per-session seeded-random controller. One per SessionEntry. */
export class SeededRandomRegistry {
  private state: SeedRandomState | undefined;

  /** Apply a seed override and remember it. `target` is where the init script
   *  goes: the context, or for an attached session its own page, because the
   *  context holds tabs of other sessions and of the person. */
  async apply(
    target: BindingHost,
    page: Page,
    input: SeedRandomInput,
  ): Promise<{ state: SeedRandomState }> {
    const state = normalize(input);
    const script = buildInitScript(state.seed);

    // Keyed init script via ContextBindingBudget: disposes the prior seed's
    // script when Playwright returns a Disposable and is a no-op when unchanged.
    await contextBindingBudget.installInitScript(target, SEED_RANDOM_INIT_SCRIPT_KEY, script);

    // Apply to the current page immediately so callers do not need to navigate
    // first. An explicit call restarts the stream, also for an unchanged seed.
    await page.evaluate(buildInitScript(state.seed, true)).catch(() => undefined);

    this.state = state;
    return { state };
  }

  /** Seed a popup of an attached session, which the script on the session's own
   *  page does not reach. Nothing happens when no seed was set. `restart` is for a
   *  popup that was open when the seed was set: its stream starts over, as on the
   *  session's page. */
  async applyToPopup(page: Page, restart = false): Promise<void> {
    if (!this.state) return;
    const script = buildInitScript(this.state.seed);
    await contextBindingBudget.installInitScript(page, SEED_RANDOM_INIT_SCRIPT_KEY, script);
    await page.evaluate(buildInitScript(this.state.seed, restart)).catch(() => undefined);
  }

  /** Test introspection. */
  current(): SeedRandomState | undefined {
    return this.state;
  }
}

/** Test-only: expose the script-builder so tests can assert determinism by
 *  evaluating the produced source in a sandbox without launching a browser. */
export const _internal = { buildInitScript };
