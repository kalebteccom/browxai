import { describe, it, expect, vi } from "vitest";
import { SeededRandomRegistry, _internal } from "./seed-random.js";

function fakeContext() {
  const activeScripts: Array<{ content: string; disposed: boolean }> = [];
  const ctx = {
    addInitScript: vi.fn(async (arg: { content: string }) => {
      const rec = { content: arg.content, disposed: false };
      activeScripts.push(rec);
      return {
        dispose: async () => {
          rec.disposed = true;
        },
      };
    }),
  };
  return {
    ctx,
    activeScripts,
    liveScripts: () => activeScripts.filter((s) => !s.disposed).map((s) => s.content),
  };
}

function fakePage() {
  const handlers: Record<string, Array<(arg: unknown) => unknown>> = {};
  const evaluates: string[] = [];
  const page = {
    on: vi.fn((event: string, h: (arg: unknown) => unknown) => {
      (handlers[event] ??= []).push(h);
    }),
    evaluate: vi.fn(async (script: string) => {
      evaluates.push(script);
      return undefined;
    }),
    _emit: async (event: string, arg: unknown): Promise<void> => {
      for (const h of handlers[event] ?? []) {
        await h(arg);
      }
    },
  };
  return { page, evaluates };
}

/** Evaluate init-script source(s) in an isolated Math-like sandbox. Keeps the
 *  host's Math.random untouched. */
function runInitScripts(scripts: string[]): {
  math: { random: () => number };
  globalThis: Record<string, unknown>;
} {
  const fakeMath: { random: () => number } & Record<string, unknown> = {
    random: () => 0,
    imul: Math.imul,
  };
  const sandbox: Record<string, unknown> = { Math: fakeMath };
  sandbox.Object = Object;
  sandbox.globalThis = sandbox;
  for (const script of scripts) {
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const fn = new Function("sandbox", `with (sandbox) { ${script} }`);
    fn(sandbox);
  }
  return { math: fakeMath, globalThis: sandbox };
}

function runInitScript(script: string) {
  return runInitScripts([script]);
}

describe("SeededRandomRegistry: init script", () => {
  it("produces a deterministic stream for a given seed", () => {
    const { math: m1 } = runInitScript(_internal.buildInitScript(42));
    const { math: m2 } = runInitScript(_internal.buildInitScript(42));
    const a = [m1.random(), m1.random(), m1.random(), m1.random(), m1.random()];
    const b = [m2.random(), m2.random(), m2.random(), m2.random(), m2.random()];
    expect(a).toEqual(b);
    expect(new Set(a).size).toBeGreaterThan(1);
    a.forEach((n) => {
      expect(n).toBeGreaterThanOrEqual(0);
      expect(n).toBeLessThan(1);
    });
  });

  it("re-running with a different seed resets state without stacking overrides", () => {
    const { math, globalThis: g } = runInitScript(_internal.buildInitScript(7));
    const first = math.random();
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const fn = new Function("sandbox", `with (sandbox) { ${_internal.buildInitScript(99)} }`);
    fn(g);
    const { math: fresh } = runInitScript(_internal.buildInitScript(99));
    expect(math.random()).toBe(fresh.random());
    expect(first).not.toBe(math.random());
  });

  it("re-running with the same unchanged seed is a no-op and does not rewind mid-document", () => {
    const { math: reference } = runInitScript(_internal.buildInitScript(42));
    const expected = Array.from({ length: 6 }, () => reference.random());

    const { math, globalThis: g } = runInitScript(_internal.buildInitScript(42));
    const before = [math.random(), math.random(), math.random()];
    // Re-evaluating the same seed mid-document must leave the PRNG cursor intact.
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const rerun = new Function("sandbox", `with (sandbox) { ${_internal.buildInitScript(42)} }`);
    rerun(g);
    const after = [math.random(), math.random(), math.random()];

    const combined = [...before, ...after];
    expect(combined).toEqual(expected);
    expect(new Set(combined).size).toBe(6);
  });
});

describe("SeededRandomRegistry: explicit re-seed", () => {
  it("restarts the stream on an explicit call with the same seed", async () => {
    const { ctx } = fakeContext();
    const { page, evaluates } = fakePage();
    const reg = new SeededRandomRegistry();
    await reg.apply(ctx as never, page as never, { seed: 1337 });
    await reg.apply(ctx as never, page as never, { seed: 1337 });
    expect(evaluates).toHaveLength(2);

    const { math, globalThis: g } = runInitScript(evaluates[0]!);
    const first = [math.random(), math.random(), math.random()];
    // eslint-disable-next-line @typescript-eslint/no-implied-eval
    const rerun = new Function("sandbox", `with (sandbox) { ${evaluates[1]!} }`);
    rerun(g);
    expect([math.random(), math.random(), math.random()]).toEqual(first);
  });
});

describe("SeededRandomRegistry: apply and navigation stability", () => {
  it("updates keyed init scripts on re-seed, disposes prior scripts, and skips no-op re-applies", async () => {
    const { ctx, activeScripts, liveScripts } = fakeContext();
    const { page } = fakePage();
    const reg = new SeededRandomRegistry();

    await reg.apply(ctx as never, page as never, { seed: 1 });
    expect(ctx.addInitScript).toHaveBeenCalledTimes(1);
    expect(liveScripts()).toHaveLength(1);

    // Same seed again: keyed init script is unchanged (no extra addInitScript).
    await reg.apply(ctx as never, page as never, { seed: 1 });
    expect(ctx.addInitScript).toHaveBeenCalledTimes(1);

    // New seed: disposes seed 1's init script and installs seed 2 so new documents start on seed 2.
    await reg.apply(ctx as never, page as never, { seed: 2 });
    expect(ctx.addInitScript).toHaveBeenCalledTimes(2);
    expect(activeScripts[0]!.disposed).toBe(true);
    expect(liveScripts()).toHaveLength(1);
    expect(reg.current()).toEqual({ seed: 2 });

    // A brand-new document booting with liveScripts() starts on seed 2's exact stream.
    const { math: docMath } = runInitScripts(liveScripts());
    const { math: seed2Ref } = runInitScript(_internal.buildInitScript(2));
    expect([docMath.random(), docMath.random(), docMath.random()]).toEqual([
      seed2Ref.random(),
      seed2Ref.random(),
      seed2Ref.random(),
    ]);

    // No framenavigated listener is attached (prevents mid-document rewind on load).
    expect(
      (page.on as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[0] === "framenavigated"),
    ).toHaveLength(0);
  });

  it("produces identical full-document streams across reloads without mid-document rewind", async () => {
    const { ctx, liveScripts } = fakeContext();
    const { page } = fakePage();
    const reg = new SeededRandomRegistry();
    await reg.apply(ctx as never, page as never, { seed: 42 });

    const load1 = runInitScripts(liveScripts()).math;
    const seq1 = Array.from({ length: 6 }, () => load1.random());
    const load2 = runInitScripts(liveScripts()).math;
    const seq2 = Array.from({ length: 6 }, () => load2.random());

    expect(new Set(seq1).size).toBe(6);
    expect(seq1).toEqual(seq2);
  });

  it("rejects invalid seeds", async () => {
    const { ctx } = fakeContext();
    const { page } = fakePage();
    const reg = new SeededRandomRegistry();
    await expect(reg.apply(ctx as never, page as never, { seed: -1 })).rejects.toThrow(/seed/);
    await expect(reg.apply(ctx as never, page as never, { seed: 1.5 })).rejects.toThrow(/seed/);
    await expect(reg.apply(ctx as never, page as never, { seed: 2 ** 33 })).rejects.toThrow(/seed/);
    await expect(reg.apply(ctx as never, page as never, { seed: NaN })).rejects.toThrow(/seed/);
  });

  it("accepts seed 0", async () => {
    const { ctx } = fakeContext();
    const { page } = fakePage();
    const reg = new SeededRandomRegistry();
    const { state } = await reg.apply(ctx as never, page as never, { seed: 0 });
    expect(state.seed).toBe(0);
  });
});

describe("SeededRandomRegistry: an attached session", () => {
  it("seeds its own page and a popup, each with its own init script", async () => {
    const own = { ...fakePage().page, ...fakeContext().ctx };
    const popup = { ...fakePage().page, ...fakeContext().ctx };
    const reg = new SeededRandomRegistry();
    await reg.applyToPopup(popup as never);
    expect(popup.addInitScript).not.toHaveBeenCalled();

    await reg.apply(own as never, own as never, { seed: 5 });
    await reg.applyToPopup(popup as never);
    for (const page of [own, popup]) {
      expect(page.addInitScript).toHaveBeenCalledWith({ content: _internal.buildInitScript(5) });
      expect(page.evaluate).toHaveBeenCalledTimes(1);
    }
  });

  it("starts the stream over in a popup that was open already", async () => {
    const own = { ...fakePage().page, ...fakeContext().ctx };
    const popup = { ...fakePage().page, ...fakeContext().ctx };
    const reg = new SeededRandomRegistry();
    await reg.apply(own as never, own as never, { seed: 5 });
    await reg.applyToPopup(popup as never, true);
    expect(popup.addInitScript).toHaveBeenCalledWith({ content: _internal.buildInitScript(5) });
    expect(popup.evaluate).toHaveBeenCalledWith(_internal.buildInitScript(5, true));
  });
});
