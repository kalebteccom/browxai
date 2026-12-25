// Per-context binding and init-script registration budget.
//
// Playwright bindings (`exposeBinding`) and init scripts (`addInitScript`) live
// on a `BrowserContext` (or `Page`) for its lifetime unless disposed. Repeated
// session attaches on a shared/BYOB context or repeated runtime policy updates
// (`set_notification_policy`, replay start/stop cycles) could otherwise stack
// duplicate bindings or unbounded init scripts on the same context.
//
// This tracker keeps WeakMap-scoped state per context/page:
//   - Deduplicates bindings by name and caps distinct bindings per target.
//   - Deduplicates init scripts by logical key, disposes the prior script when
//     Playwright returns a `Disposable`, and hard-caps distinct keys and
//     undisposed raw registrations so accumulation is strictly bounded.

import type { BrowserContext, Disposable, Page } from "playwright-core";
import type { BindingSource } from "./binding-guard.js";

/** Max distinct `exposeBinding` registrations tracked per context or page. */
export const MAX_BINDINGS_PER_CONTEXT = 16;

/** Max distinct init-script keys (and max undisposed raw `addInitScript` calls)
 *  tracked per context or page. */
export const MAX_INIT_SCRIPTS_PER_CONTEXT = 32;

export type BindingHost = BrowserContext | Page;

export type BindingBudgetKind = "binding" | "init-script";

export class BindingBudgetExceededError extends Error {
  readonly code = "binding-budget-exceeded" as const;
  readonly kind: BindingBudgetKind;
  readonly key: string;
  readonly limit: number;

  constructor(kind: BindingBudgetKind, key: string, limit: number) {
    super(
      `binding-budget-exceeded: context ${kind} budget (${limit}) exceeded while installing "${key}".`,
    );
    this.name = "BindingBudgetExceededError";
    this.kind = kind;
    this.key = key;
    this.limit = limit;
  }
}

interface InitScriptRecord {
  content: string;
  disposable?: Disposable;
}

interface TargetBudgetState {
  bindings: Set<string>;
  inFlightBindings: Map<string, Promise<void>>;
  initScripts: Map<string, InitScriptRecord>;
  initScriptQueue: Promise<void>;
  undisposedInitScripts: number;
}

export interface ContextBindingBudgetOptions {
  readonly maxBindings?: number;
  readonly maxInitScripts?: number;
}

export interface ContextBindingStats {
  readonly bindings: number;
  readonly initScripts: number;
  readonly undisposedInitScripts: number;
}

function isDisposable(value: unknown): value is Disposable {
  return (
    typeof value === "object" &&
    value !== null &&
    "dispose" in value &&
    typeof (value as { dispose?: unknown }).dispose === "function"
  );
}

/** Deduplicated per-context/per-page binding and init-script registration guard. */
export class ContextBindingBudget {
  readonly maxBindings: number;
  readonly maxInitScripts: number;
  private readonly targets = new WeakMap<object, TargetBudgetState>();

  constructor(opts: ContextBindingBudgetOptions = {}) {
    this.maxBindings = opts.maxBindings ?? MAX_BINDINGS_PER_CONTEXT;
    this.maxInitScripts = opts.maxInitScripts ?? MAX_INIT_SCRIPTS_PER_CONTEXT;
  }

  private stateOf(target: BindingHost): TargetBudgetState {
    let st = this.targets.get(target);
    if (!st) {
      st = {
        bindings: new Set(),
        inFlightBindings: new Map(),
        initScripts: new Map(),
        initScriptQueue: Promise.resolve(),
        undisposedInitScripts: 0,
      };
      this.targets.set(target, st);
    }
    return st;
  }

  /** Register `name` on `target` at most once, enforcing `maxBindings`.
   *  Concurrent calls for the same `(target, name)` share the in-flight
   *  registration so `exposeBinding` is never invoked twice. Returns `false`
   *  if `name` was already installed (or installed by an earlier concurrent
   *  caller) on this target. */
  async installBinding<R>(
    target: BindingHost,
    name: string,
    fn: (source: BindingSource, payload: string) => R | Promise<R>,
  ): Promise<boolean> {
    const st = this.stateOf(target);
    if (st.bindings.has(name)) return false;
    const inFlight = st.inFlightBindings.get(name);
    if (inFlight) {
      await inFlight;
      return false;
    }
    if (st.bindings.size + st.inFlightBindings.size >= this.maxBindings) {
      throw new BindingBudgetExceededError("binding", name, this.maxBindings);
    }
    const work = (async () => {
      await target.exposeBinding(name, fn);
      st.bindings.add(name);
    })();
    st.inFlightBindings.set(name, work);
    try {
      await work;
      return true;
    } finally {
      if (st.inFlightBindings.get(name) === work) {
        st.inFlightBindings.delete(name);
      }
    }
  }

  /** Register or update an init script under logical `key` on `target`.
   *  Operations on the same target are serialized so concurrent updates never
   *  leak a superseded `Disposable`, reorder scripts, or bypass `maxInitScripts`.
   *  - Identical content for the same key is a no-op (`false`).
   *  - Different content for an existing key disposes the prior `Disposable`
   *    when available so Playwright's active list stays O(1); when no
   *    `Disposable` is returned, raw registrations are still capped at
   *    `maxInitScripts`.
   *  - A new key past `maxInitScripts` throws `BindingBudgetExceededError`. */
  async installInitScript(target: BindingHost, key: string, content: string): Promise<boolean> {
    const st = this.stateOf(target);
    const run = st.initScriptQueue.then(() =>
      this.installInitScriptLocked(st, target, key, content),
    );
    st.initScriptQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  private async installInitScriptLocked(
    st: TargetBudgetState,
    target: BindingHost,
    key: string,
    content: string,
  ): Promise<boolean> {
    const prev = st.initScripts.get(key);
    if (prev && prev.content === content) return false;
    if (prev?.disposable) {
      await prev.disposable.dispose().catch(() => undefined);
      st.initScripts.delete(key);
    } else if (
      (!prev && st.initScripts.size >= this.maxInitScripts) ||
      st.undisposedInitScripts >= this.maxInitScripts
    ) {
      throw new BindingBudgetExceededError("init-script", key, this.maxInitScripts);
    }
    const maybeDisp: unknown = await target.addInitScript({ content });
    const disposable = isDisposable(maybeDisp) ? maybeDisp : undefined;
    if (!disposable) st.undisposedInitScripts += 1;
    st.initScripts.set(key, { content, ...(disposable ? { disposable } : {}) });
    return true;
  }

  /** Snapshot of tracked registrations for diagnostics and tests. */
  stats(target: BindingHost): ContextBindingStats {
    const st = this.targets.get(target);
    if (!st) return { bindings: 0, initScripts: 0, undisposedInitScripts: 0 };
    return {
      bindings: st.bindings.size,
      initScripts: st.initScripts.size,
      undisposedInitScripts: st.undisposedInitScripts,
    };
  }
}

/** Shared singleton tracker used by all session and replay Playwright adapters. */
export const contextBindingBudget = new ContextBindingBudget();
