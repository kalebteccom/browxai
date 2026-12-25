import { describe, it, expect, vi } from "vitest";
import type { BrowserContext } from "playwright-core";
import {
  BindingBudgetExceededError,
  ContextBindingBudget,
  MAX_BINDINGS_PER_CONTEXT,
  MAX_INIT_SCRIPTS_PER_CONTEXT,
} from "./context-binding-budget.js";
import { attachPermissionPolicy } from "./permission-attach.js";
import { PermissionPolicyState } from "./permission-policy.js";
import { propagateSyncDecision } from "./notification-attach.js";
import { NotificationPolicyState } from "./notification-policy.js";

function fakeContext(opts: { disposable?: boolean; failExpose?: boolean } = {}) {
  const exposeCalls: string[] = [];
  const initScripts: string[] = [];
  let activeDisposables = 0;
  let disposedCount = 0;
  const ctx = {
    exposeBinding: vi.fn(async (name: string) => {
      exposeCalls.push(name);
      if (opts.failExpose) throw new Error(`Function "${name}" has been already registered`);
    }),
    addInitScript: vi.fn(async (script: { content: string }) => {
      initScripts.push(script.content);
      if (!opts.disposable) return undefined;
      activeDisposables += 1;
      return {
        dispose: async () => {
          activeDisposables -= 1;
          disposedCount += 1;
        },
      };
    }),
    pages: () => [],
  } as unknown as BrowserContext;
  return {
    ctx,
    exposeCalls,
    initScripts,
    get activeDisposables() {
      return activeDisposables;
    },
    get disposedCount() {
      return disposedCount;
    },
  };
}

describe("ContextBindingBudget", () => {
  it("exports clear default per-context binding and init-script limits", () => {
    expect(MAX_BINDINGS_PER_CONTEXT).toBe(16);
    expect(MAX_INIT_SCRIPTS_PER_CONTEXT).toBe(32);
  });

  it("deduplicates repeated binding registrations by name on the same context", async () => {
    const budget = new ContextBindingBudget({ maxBindings: 3 });
    const f = fakeContext();
    const fn = () => "ok";
    expect(await budget.installBinding(f.ctx, "__browx_a", fn)).toBe(true);
    expect(await budget.installBinding(f.ctx, "__browx_a", fn)).toBe(false);
    expect(f.exposeCalls).toEqual(["__browx_a"]);
    expect(budget.stats(f.ctx).bindings).toBe(1);
  });

  it("enforces maxBindings per context while keeping other contexts independent", async () => {
    const budget = new ContextBindingBudget({ maxBindings: 2 });
    const a = fakeContext();
    const b = fakeContext();
    const fn = () => "ok";
    await budget.installBinding(a.ctx, "b1", fn);
    await budget.installBinding(a.ctx, "b2", fn);
    await expect(budget.installBinding(a.ctx, "b3", fn)).rejects.toThrow(
      BindingBudgetExceededError,
    );
    const err = await budget.installBinding(a.ctx, "b3", fn).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BindingBudgetExceededError);
    expect((err as BindingBudgetExceededError).code).toBe("binding-budget-exceeded");
    expect((err as BindingBudgetExceededError).kind).toBe("binding");
    expect(a.exposeCalls).toEqual(["b1", "b2"]);

    // Context B has its own fresh budget.
    expect(await budget.installBinding(b.ctx, "b1", fn)).toBe(true);
  });

  it("does not consume a binding slot when exposeBinding throws", async () => {
    const budget = new ContextBindingBudget({ maxBindings: 1 });
    const f = fakeContext({ failExpose: true });
    await expect(budget.installBinding(f.ctx, "dup", () => "ok")).rejects.toThrow(
      /already registered/,
    );
    expect(budget.stats(f.ctx).bindings).toBe(0);
  });

  it("disposes prior init script when updating a keyed script with a Disposable", async () => {
    const budget = new ContextBindingBudget({ maxInitScripts: 2 });
    const f = fakeContext({ disposable: true });
    for (let i = 0; i < 10; i++) {
      expect(await budget.installInitScript(f.ctx, "sync", `seed=${i}`)).toBe(true);
    }
    // Same content is a no-op.
    expect(await budget.installInitScript(f.ctx, "sync", "seed=9")).toBe(false);
    expect(f.activeDisposables).toBe(1);
    expect(f.disposedCount).toBe(9);
    expect(budget.stats(f.ctx).initScripts).toBe(1);
    expect(budget.stats(f.ctx).undisposedInitScripts).toBe(0);
  });

  it("caps undisposed raw init script accumulation when target returns no Disposable", async () => {
    const budget = new ContextBindingBudget({ maxInitScripts: 3 });
    const f = fakeContext({ disposable: false });
    expect(await budget.installInitScript(f.ctx, "sync", "v1")).toBe(true);
    expect(await budget.installInitScript(f.ctx, "sync", "v2")).toBe(true);
    expect(await budget.installInitScript(f.ctx, "sync", "v3")).toBe(true);
    await expect(budget.installInitScript(f.ctx, "sync", "v4")).rejects.toThrow(
      BindingBudgetExceededError,
    );
    expect(f.initScripts).toHaveLength(3);
  });

  it("caps distinct init script keys even when targets return Disposables", async () => {
    const budget = new ContextBindingBudget({ maxInitScripts: 2 });
    const f = fakeContext({ disposable: true });
    await budget.installInitScript(f.ctx, "k1", "a");
    await budget.installInitScript(f.ctx, "k2", "b");
    await expect(budget.installInitScript(f.ctx, "k3", "c")).rejects.toThrow(
      BindingBudgetExceededError,
    );
  });

  it("deduplicates bindings across separate policy states attached to the same context", async () => {
    const f = fakeContext({ disposable: true });
    const ask = async () => "deny" as const;
    await attachPermissionPolicy(f.ctx, new PermissionPolicyState({ mode: "deny" }), ask);
    await attachPermissionPolicy(f.ctx, new PermissionPolicyState({ mode: "raise" }), ask);
    expect(f.exposeCalls).toEqual(["__browx_permission_check", "__browx_permission_observe"]);
    expect(f.initScripts).toHaveLength(1);
  });

  it("keeps active init scripts bounded at 1 across repeated propagateSyncDecision flips", async () => {
    const f = fakeContext({ disposable: true });
    const state = new NotificationPolicyState({ mode: "allow" });
    const modes = ["allow", "deny", "raise", "ask-human"] as const;
    for (let i = 0; i < 40; i++) {
      state.set({ mode: modes[i % modes.length]! });
      await propagateSyncDecision(f.ctx, state);
    }
    expect(f.activeDisposables).toBe(1);
  });

  it("serializes concurrent installInitScript updates on the same key without leaking Disposables", async () => {
    const budget = new ContextBindingBudget({ maxInitScripts: 4 });
    let activeDisposables = 0;
    let disposedCount = 0;
    const activeScripts = new Set<string>();
    let callIdx = 0;

    // Deliberately make earlier calls take longer than later calls to expose
    // out-of-order completion and TOCTOU leaks if calls are not serialized.
    const delays = [30, 5, 20, 1];
    const ctx = {
      exposeBinding: vi.fn(async () => undefined),
      addInitScript: vi.fn(async (script: { content: string }) => {
        const delay = delays[callIdx++] ?? 1;
        await new Promise((r) => setTimeout(r, delay));
        activeDisposables += 1;
        activeScripts.add(script.content);
        return {
          dispose: async () => {
            activeDisposables -= 1;
            disposedCount += 1;
            activeScripts.delete(script.content);
          },
        };
      }),
      pages: () => [],
    } as unknown as BrowserContext;

    const results = await Promise.all([
      budget.installInitScript(ctx, "sync", "v1"),
      budget.installInitScript(ctx, "sync", "v2"),
      budget.installInitScript(ctx, "sync", "v3"),
      budget.installInitScript(ctx, "sync", "v4"),
    ]);

    expect(results).toEqual([true, true, true, true]);
    expect(activeDisposables).toBe(1);
    expect(disposedCount).toBe(3);
    expect([...activeScripts]).toEqual(["v4"]);
    expect(budget.stats(ctx).initScripts).toBe(1);
  });

  it("enforces maxInitScripts across concurrent distinct keys", async () => {
    const budget = new ContextBindingBudget({ maxInitScripts: 2 });
    const f = fakeContext({ disposable: true });
    const settled = await Promise.allSettled([
      budget.installInitScript(f.ctx, "k1", "a"),
      budget.installInitScript(f.ctx, "k2", "b"),
      budget.installInitScript(f.ctx, "k3", "c"),
    ]);
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    expect(settled.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(budget.stats(f.ctx).initScripts).toBe(2);
  });

  it("deduplicates concurrent installBinding calls for the same name and enforces maxBindings", async () => {
    const budget = new ContextBindingBudget({ maxBindings: 2 });
    const registered = new Set<string>();
    const exposeCalls: string[] = [];
    const ctx = {
      exposeBinding: vi.fn(async (name: string) => {
        exposeCalls.push(name);
        await new Promise((r) => setTimeout(r, 15));
        if (registered.has(name)) {
          throw new Error(`Function "${name}" has been already registered`);
        }
        registered.add(name);
      }),
      addInitScript: vi.fn(async () => undefined),
      pages: () => [],
    } as unknown as BrowserContext;

    const fn = () => "ok";
    const sameNameResults = await Promise.all([
      budget.installBinding(ctx, "__browx_shared", fn),
      budget.installBinding(ctx, "__browx_shared", fn),
      budget.installBinding(ctx, "__browx_shared", fn),
    ]);
    expect(sameNameResults).toEqual([true, false, false]);
    expect(exposeCalls).toEqual(["__browx_shared"]);

    // Concurrent distinct names cannot both pass maxBindings=2 when 1 slot remains.
    const distinctResults = await Promise.allSettled([
      budget.installBinding(ctx, "__browx_two", fn),
      budget.installBinding(ctx, "__browx_three", fn),
    ]);
    expect(distinctResults.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(distinctResults.filter((r) => r.status === "rejected")).toHaveLength(1);
    expect(budget.stats(ctx).bindings).toBe(2);
  });
});
