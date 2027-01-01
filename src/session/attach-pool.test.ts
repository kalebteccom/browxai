import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import type { Page } from "playwright-core";
import { DeadlineError } from "../util/deadline.js";
import {
  AttachLeaseTable,
  acquireTarget,
  attachLeases,
  touchAttachLease,
  releaseTarget,
  type PoolTarget,
  type TargetSource,
} from "./attach-pool.js";

interface FakePage {
  close: ReturnType<typeof vi.fn>;
  isClosed: () => boolean;
}

function fakePage(closed = false): FakePage {
  let isClosed = closed;
  return {
    close: vi.fn(async () => {
      isClosed = true;
    }),
    isClosed: () => isClosed,
  };
}

function target(targetId: string, page: FakePage): PoolTarget {
  return { targetId, page: page as unknown as Page };
}

function source(existing: PoolTarget[], minted: PoolTarget[] = []): TargetSource {
  const queue = [...minted];
  return {
    list: () => Promise.resolve(existing),
    create: () => {
      const next = queue.shift();
      if (!next) throw new Error("test source: no target left to create");
      existing.push(next);
      return Promise.resolve(next);
    },
  };
}

const ENDPOINT = "http://127.0.0.1:9222";

describe("AttachLeaseTable", () => {
  it("claims a lease and reports it as taken on its endpoint", () => {
    const leases = new AttachLeaseTable();
    const lease = leases.claim({
      sessionId: "a",
      targetId: "T1",
      endpoint: ENDPOINT,
      owned: false,
    });
    expect(lease.acquiredAt).toBe(lease.renewedAt);
    expect(leases.leasedTargets(ENDPOINT)).toEqual(new Set(["T1"]));
    expect(leases.leasedTargets("http://127.0.0.1:9333")).toEqual(new Set());
  });

  it("renews on demand and reports nothing for an unknown session", () => {
    const leases = new AttachLeaseTable();
    leases.claim({ sessionId: "a", targetId: "T1", endpoint: ENDPOINT, owned: false, now: 1_000 });
    expect(leases.renew("a", 4_000)?.renewedAt).toBe(4_000);
    expect(leases.renew("missing", 4_000)).toBeUndefined();
  });

  it("reclaims only the leases idle past the TTL", () => {
    const leases = new AttachLeaseTable();
    leases.claim({ sessionId: "idle", targetId: "T1", endpoint: ENDPOINT, owned: false, now: 0 });
    leases.claim({ sessionId: "busy", targetId: "T2", endpoint: ENDPOINT, owned: false, now: 0 });
    leases.renew("busy", 19_000);
    const dead = leases.reclaimExpired(ENDPOINT, 5_000, 20_000);
    expect(dead.map((l) => l.sessionId)).toEqual(["idle"]);
    expect(leases.get("busy")).toBeDefined();
    expect(leases.get("idle")).toBeUndefined();
  });

  it("leaves another endpoint's idle leases alone", () => {
    const leases = new AttachLeaseTable();
    leases.claim({ sessionId: "a", targetId: "T1", endpoint: ENDPOINT, owned: false, now: 0 });
    leases.claim({
      sessionId: "b",
      targetId: "T2",
      endpoint: "http://127.0.0.1:9333",
      owned: false,
      now: 0,
    });
    leases.reclaimExpired(ENDPOINT, 5_000, 20_000);
    expect(leases.get("b")).toBeDefined();
  });
});

describe("acquireTarget by default: a fresh tab per session", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("creates a tab and leaves the pre-existing one unclaimed", async () => {
    const leases = new AttachLeaseTable();
    const operatorTab = fakePage();
    const src = source([target("T1", operatorTab)], [target("T2", fakePage())]);
    const a = await acquireTarget(leases, src, { sessionId: "a", endpoint: ENDPOINT });
    expect(a.targetId).toBe("T2");
    expect(a.created).toBe(true);
    expect(leases.leasedTargets(ENDPOINT)).toEqual(new Set(["T2"]));
    await releaseTarget(leases, "a", a);
    expect(operatorTab.close).not.toHaveBeenCalled();
  });

  it("gives concurrent sessions two created tabs", async () => {
    const leases = new AttachLeaseTable();
    const src = source(
      [target("T1", fakePage())],
      [target("T2", fakePage()), target("T3", fakePage())],
    );
    const [a, b] = await Promise.all([
      acquireTarget(leases, src, { sessionId: "a", endpoint: ENDPOINT }),
      acquireTarget(leases, src, { sessionId: "b", endpoint: ENDPOINT }),
    ]);
    expect(new Set([a.targetId, b.targetId])).toEqual(new Set(["T2", "T3"]));
    expect(a.created && b.created).toBe(true);
  });

  it("leaves an idle session its lease, since a new tab takes nothing from it", async () => {
    vi.stubEnv("BROWX_ATTACH_LEASE_TTL_MS", "1000");
    const leases = new AttachLeaseTable();
    leases.claim({ sessionId: "idle", targetId: "T1", endpoint: ENDPOINT, owned: true, now: 0 });
    const src = source([], [target("T2", fakePage())]);
    await acquireTarget(leases, src, { sessionId: "b", endpoint: ENDPOINT });
    expect(leases.get("idle")?.targetId).toBe("T1");
  });

  it.each(["0", "", "yes"])("does not claim with BROWX_ATTACH_CLAIM_EXISTING=%j", async (v) => {
    vi.stubEnv("BROWX_ATTACH_CLAIM_EXISTING", v);
    const leases = new AttachLeaseTable();
    const src = source([target("T1", fakePage())], [target("T2", fakePage())]);
    const a = await acquireTarget(leases, src, { sessionId: "a", endpoint: ENDPOINT });
    expect(a.targetId).toBe("T2");
  });
});

describe("acquireTarget with BROWX_ATTACH_CLAIM_EXISTING=1", () => {
  beforeEach(() => {
    vi.stubEnv("BROWX_ATTACH_CLAIM_EXISTING", "1");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(["1", "true", " TRUE "])("claims the pre-existing tab for %j", async (v) => {
    vi.stubEnv("BROWX_ATTACH_CLAIM_EXISTING", v);
    const leases = new AttachLeaseTable();
    const src = source([target("T1", fakePage())], [target("T2", fakePage())]);
    const a = await acquireTarget(leases, src, { sessionId: "a", endpoint: ENDPOINT });
    expect(a.targetId).toBe("T1");
    expect(a.created).toBe(false);
  });

  it("serializes concurrent acquisitions so neither claims the same target", async () => {
    const leases = new AttachLeaseTable();
    const src = source([target("T1", fakePage()), target("T2", fakePage())]);
    const [a, b] = await Promise.all([
      acquireTarget(leases, src, { sessionId: "a", endpoint: ENDPOINT }),
      acquireTarget(leases, src, { sessionId: "b", endpoint: ENDPOINT }),
    ]);
    expect(new Set([a.targetId, b.targetId]).size).toBe(2);
  });

  it("creates a target when every existing one is leased", async () => {
    const leases = new AttachLeaseTable();
    const src = source([target("T1", fakePage())], [target("T2", fakePage())]);
    await acquireTarget(leases, src, { sessionId: "a", endpoint: ENDPOINT });
    const b = await acquireTarget(leases, src, { sessionId: "b", endpoint: ENDPOINT });
    expect(b.targetId).toBe("T2");
    expect(b.created).toBe(true);
  });

  it("skips a closed target rather than leasing a dead page", async () => {
    const leases = new AttachLeaseTable();
    const src = source([target("T1", fakePage(true)), target("T2", fakePage())]);
    const a = await acquireTarget(leases, src, { sessionId: "a", endpoint: ENDPOINT });
    expect(a.targetId).toBe("T2");
  });

  it("reports attach-target-gone when the only claimable target is already dead", async () => {
    const leases = new AttachLeaseTable();
    const dead = target("T9", fakePage(true));
    await expect(
      acquireTarget(leases, source([], [dead]), { sessionId: "a", endpoint: ENDPOINT }),
    ).rejects.toThrow(/attach-target-gone/);
  });

  it("leases the same target id independently per endpoint", async () => {
    const leases = new AttachLeaseTable();
    const one = source([target("T1", fakePage())]);
    const two = source([target("T1", fakePage())]);
    await acquireTarget(leases, one, { sessionId: "a", endpoint: ENDPOINT });
    const b = await acquireTarget(leases, two, { sessionId: "b", endpoint: "android://SERIAL" });
    expect(b.targetId).toBe("T1");
    expect(b.created).toBe(false);
  });
});

describe("releaseTarget", () => {
  beforeEach(() => {
    vi.stubEnv("BROWX_ATTACH_CLAIM_EXISTING", "1");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { label: "closes a target the session created", created: true },
    { label: "leaves a pre-existing target the session merely claimed open", created: false },
  ])("$label", async ({ created }) => {
    const leases = new AttachLeaseTable();
    const page = fakePage();
    const src = created ? source([], [target("T1", page)]) : source([target("T1", page)]);
    const acquired = await acquireTarget(leases, src, { sessionId: "a", endpoint: ENDPOINT });
    expect(acquired.created).toBe(created);
    await releaseTarget(leases, "a", acquired);
    expect(page.close).toHaveBeenCalledTimes(created ? 1 : 0);
    expect(leases.leasedTargets(ENDPOINT).size).toBe(0);
  });
});

describe("releaseTarget after an idle session lost its lease", () => {
  async function reclaimed(): Promise<{
    leases: AttachLeaseTable;
    page: FakePage;
    idle: Awaited<ReturnType<typeof acquireTarget>>;
  }> {
    const leases = new AttachLeaseTable();
    const page = fakePage();
    const spec = { sessionId: "idle", endpoint: ENDPOINT };
    const idle = await acquireTarget(leases, source([], [target("T1", page)]), spec);
    leases.reclaimExpired(ENDPOINT, -1);
    expect(leases.get("idle")).toBeUndefined();
    return { leases, page, idle };
  }

  it("still closes the tab the session created", async () => {
    const { leases, page, idle } = await reclaimed();
    await releaseTarget(leases, "idle", idle);
    expect(page.close).toHaveBeenCalledTimes(1);
  });

  it("leaves the tab open when another session has leased it", async () => {
    const { leases, page, idle } = await reclaimed();
    leases.claim({ sessionId: "next", targetId: "T1", endpoint: ENDPOINT, owned: false });
    await releaseTarget(leases, "idle", idle);
    expect(page.close).not.toHaveBeenCalled();
    expect(leases.get("next")).toBeDefined();
  });
});

describe("pool ceiling", () => {
  it("refuses acquisition once the endpoint is at BROWX_ATTACH_POOL_MAX", async () => {
    vi.stubEnv("BROWX_ATTACH_POOL_MAX", "2");
    const leases = new AttachLeaseTable();
    const pages = [fakePage(), fakePage(), fakePage()];
    const source: TargetSource = {
      list: async () => pages.map((p, i) => target(`T${i}`, p)),
      create: async () => target("T-new", fakePage()),
    };
    const ep = "http://127.0.0.1:9400";
    await acquireTarget(leases, source, { sessionId: "a", endpoint: ep });
    await acquireTarget(leases, source, { sessionId: "b", endpoint: ep });
    await expect(acquireTarget(leases, source, { sessionId: "c", endpoint: ep })).rejects.toThrow(
      /attach-pool-exhausted/,
    );
    vi.unstubAllEnvs();
  });

  it("frees a slot by reclaiming an idle lease rather than refusing", async () => {
    vi.stubEnv("BROWX_ATTACH_POOL_MAX", "1");
    vi.stubEnv("BROWX_ATTACH_LEASE_TTL_MS", "1");
    const leases = new AttachLeaseTable();
    const source: TargetSource = {
      list: async () => [target("T0", fakePage())],
      create: async () => target("T-new", fakePage()),
    };
    const ep = "http://127.0.0.1:9401";
    await acquireTarget(leases, source, { sessionId: "stale", endpoint: ep });
    await new Promise((r) => setTimeout(r, 5));
    const second = await acquireTarget(leases, source, { sessionId: "fresh", endpoint: ep });
    expect(second.targetId).toBeTruthy();
    expect(leases.get("stale")).toBeUndefined();
    expect(leases.get("fresh")).toBeDefined();
    vi.unstubAllEnvs();
  });
});

describe("touchAttachLease", () => {
  const EP = "http://127.0.0.1:9500";
  afterEach(() => {
    for (const l of attachLeases.list()) attachLeases.release(l.sessionId);
  });

  it("renews the lease of a session still holding its target", () => {
    attachLeases.claim({ sessionId: "live", targetId: "T1", endpoint: EP, owned: false, now: 0 });
    expect(() => touchAttachLease("live", "T1")).not.toThrow();
    expect(attachLeases.get("live")!.renewedAt).toBeGreaterThan(0);
  });

  it.each([
    { label: "the lease was reclaimed out from under the session", held: "T1", released: true },
    { label: "another session now holds that target id", held: "T2", released: false },
  ])("refuses when $label", ({ held, released }) => {
    attachLeases.claim({ sessionId: "s", targetId: held, endpoint: EP, owned: false, now: 0 });
    if (released) attachLeases.release("s");
    expect(() => touchAttachLease("s", "T1")).toThrow(/attach-lease-expired/);
  });
});

/** A source with no `create` — the shape `browserTargetSource(browser,
 *  { canCreate: false })` returns for an attached Electron app, whose
 *  `Target.createTarget` answers "Not supported" (measured, Electron 39.8.8).
 *  The refusal has to be STRUCTURAL: the pool reads the absent member and names
 *  the limitation. Calling through and relaying the raw protocol string is what
 *  the Electron attach did before, and `Protocol error (Target.createTarget):
 *  Not supported` tells an agent nothing it can act on. */
function creationlessSource(existing: PoolTarget[]): TargetSource {
  return { list: () => Promise.resolve(existing) };
}

describe("acquireTarget on a source that cannot create targets", () => {
  it("refuses with attach-target-creation-unavailable once every target is leased", async () => {
    const leases = new AttachLeaseTable();
    const ep = "http://127.0.0.1:9602";
    const only = [target("R1", fakePage())];
    await acquireTarget(leases, creationlessSource(only), { sessionId: "one", endpoint: ep });
    await expect(
      acquireTarget(leases, creationlessSource(only), { sessionId: "two", endpoint: ep }),
    ).rejects.toThrow(/attach-target-creation-unavailable/);
  });
});

describe("acquireTarget bounded list/create deadlines", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("times out a hung create(), unblocks the next attach, and closes any late page", async () => {
    const leases = new AttachLeaseTable();
    const ep = "http://127.0.0.1:9610";
    let resolveLate!: (t: PoolTarget) => void;
    const goodPage = fakePage();
    let calls = 0;
    const src: TargetSource = {
      list: async () => [],
      create: () => {
        calls++;
        if (calls === 1) {
          return new Promise<PoolTarget>((r) => {
            resolveLate = r;
          });
        }
        return Promise.resolve(target("T-good", goodPage));
      },
    };

    await expect(
      acquireTarget(leases, src, { sessionId: "first", endpoint: ep, timeoutMs: 30 }),
    ).rejects.toThrow(DeadlineError);

    // Queue advanced cleanly: a subsequent attach succeeds immediately.
    const second = await acquireTarget(leases, src, {
      sessionId: "second",
      endpoint: ep,
      timeoutMs: 200,
    });
    expect(second.targetId).toBe("T-good");

    // Late page from the timed-out create is closed automatically.
    const latePage = fakePage();
    resolveLate(target("T-late", latePage));
    await vi.waitFor(() => expect(latePage.close).toHaveBeenCalledTimes(1));
  });

  it("times out a hung list() and lets a later attach proceed", async () => {
    vi.stubEnv("BROWX_ATTACH_CLAIM_EXISTING", "1");
    const leases = new AttachLeaseTable();
    const ep = "http://127.0.0.1:9611";
    let calls = 0;
    const goodPage = fakePage();
    const src: TargetSource = {
      list: () => {
        calls++;
        if (calls === 1) return new Promise<PoolTarget[]>(() => undefined);
        return Promise.resolve([target("T-ok", goodPage)]);
      },
    };

    await expect(
      acquireTarget(leases, src, { sessionId: "hung-list", endpoint: ep, timeoutMs: 30 }),
    ).rejects.toThrow(DeadlineError);

    const recovered = await acquireTarget(leases, src, {
      sessionId: "ok-list",
      endpoint: ep,
      timeoutMs: 200,
    });
    expect(recovered.targetId).toBe("T-ok");
  });
});
