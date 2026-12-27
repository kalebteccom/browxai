// L1 (the closed core) — a new engine adapter plugs in with ZERO core edits.
//
// THE fitness function for the open-closed claim: a synthetic 6th engine,
// defined only in this file, must drive the engine-agnostic core through the
// post-D1 EngineRegistry — with no edit to any session factory (managed.ts /
// incognito.ts / byob.ts), the session registry, host-build.ts, or the tool-gate.
//
// P0 stance (.todo, not .skip-of-a-static-import): `registerEngine`
// (src/engine/registry.ts) does NOT exist until P1. A top-level
// `import { registerEngine } from "../../src/engine/registry.js"` would fail
// MODULE RESOLUTION even under describe.todo (todo skips execution, not the static
// import graph), breaking the P0 collection. So the registry is pulled in via a
// DYNAMIC `await import(...)` INSIDE the test body — P0 never resolves the missing
// module, the gate stays green, and the test activates and goes green in P1 the
// moment registry.ts lands.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import type { EngineCapabilities, EngineKind } from "../../src/engine/index.js";
import type { BrowserSession } from "../../src/session/types.js";
import { readArtifact } from "../../src/replay/artifact.js";
import { createServer } from "../../src/server.js";

// A 6th engine that exists ONLY in this test file. If adding it required editing
// any src/session/*.ts or src/tools/host-build.ts, this test could not be written
// without that edit — and the OCP claim would be false. The registration in the
// activated body below is meant to be the ONLY new line a 6th engine needs.
const SYNTH = "synthetic" as EngineKind;

/** The synthetic engine is Page-FREE. It declares no `"page"` sub-interface and
 *  implements no `page()`, which is the acceptance criterion RFC 0009 states for
 *  this test: the open-closed claim has to hold on an engine that has no
 *  Playwright `Page` at all, not on one holding a fake.
 *
 *  It carried a `fakePage()` until P1. What kept it alive was `snapshot`/`find`
 *  reading `page().url()` / `page().title()` for the header, and `find`'s
 *  best-effort locator probes. P1 moved the first two onto `TargetSubstrate` and
 *  made `find` read the `"page"` DECLARATION before asking for a handle, so an
 *  engine that declares none ranks from the substrate tree and never reaches for
 *  one. A regression that puts a Page read back on any of these paths fails here
 *  with a `TypeError` naming the method, on a test that already runs in
 *  `pnpm test`. */
class InMemoryBrowserSession implements BrowserSession {
  readonly mode = "managed" as const; // SessionMode = "managed" | "byob" (session/types.ts:9)
  readonly ownsBrowser = true;
  readonly engine = SYNTH;
  // Carried as an EXTRA field (not a BrowserSession member) so the registration
  // can read `.capabilities`; deep:false ⇒ no CDP escape hatch.
  readonly capabilities: EngineCapabilities = {
    engine: SYNTH,
    // Plus `element` (RFC 0009 P2): the synthetic engine resolves and reads
    // elements through `InMemoryElementSubstrate`, entirely from the ref registry.
    // That is the phase's acceptance criterion — the verify family must run on an
    // engine with no Playwright `Page`, which it could not while the gate asked
    // about one.
    subInterfaces: new Set(["lifecycle", "navigation", "snapshot", "input", "element"]),
    deep: false, // no CDP — proves the gate refuses deep tools without a per-engine edit
  };
  // No `page`, no `playwright`, no `cdp`, no `safari`. Every read the contract
  // drives goes through the engine's in-memory substrates (see
  // _synthetic-engine.ts); requireCdp() and requirePlaywright() both
  // structured-refuse, and the declaration above is the single oracle for both.
  async close(): Promise<void> {}
}

// Activated in P1: the `registerEngine` it dynamically imports now exists. The
// dynamic import inside the body keeps the static graph resolvable in any earlier
// phase; here it resolves the real registry module.
describe("L1 — a new engine adapter plugs in with zero core edits", () => {
  it("registers via registerEngine and drives navigate/snapshot/find/click", async () => {
    // Dynamic import: resolves only when this test runs (P1), never at P0 collection.
    const { registerEngine } = await import("../../src/engine/registry.js"); // lands D1/P1
    const { inMemorySubstrateBundle, SYNTHETIC_TITLE, SYNTHETIC_CONSOLE_LINE, emitSyntheticEvent } =
      await import("./_synthetic-engine.js"); // lands with P1

    // The ONE line that adds an engine. No edit to managed.ts / incognito.ts /
    // byob.ts / session-registry.ts / host-build.ts. This is the documented
    // registry API (0004-03 §1 / 0004-04 P1), not an EngineRegistry.register method.
    registerEngine({
      kind: SYNTH,
      capabilities: new InMemoryBrowserSession().capabilities,
      usesBrowserProfile: false, // in memory, so its sessions share no profile directory
      makeAdapter: async () => new InMemoryBrowserSession(), // Promise<BrowserSession>
      // `deps` is the composition root's per-server SubstrateDeps; the in-memory
      // substrates need no host config, so the synthetic engine ignores them.
      makeSubstrates: (deps) => inMemorySubstrateBundle(deps), // all 7 SubstrateBundle fields, in-memory
      postWire: () => {}, // the synthetic engine needs no extra bookkeeping (ignores deps)
    });

    // Select the synthetic engine the only way the surface allows: at the SERVER
    // level (createServer's opts.browserType, server.ts:284). open_session has no
    // `browserType` — the engine is the server's, the session inherits it.
    const server = await createServer({ headless: true, browserType: SYNTH });
    const open = await server.handlers.open_session({ session: "synth-a" });
    const session = JSON.parse((open.content[0] as { text: string }).text);
    expect(session.ok).toBe(true); // the synthetic session opened with zero core edits
    // The engine tag is reported correctly through the real surface that carries it
    // (`list_sessions` reports `engine` per row — open_session's envelope omits it).
    const listed = JSON.parse((await server.handlers.list_sessions({})).content[0]!.text as string);
    const row = (listed.sessions as Array<{ id: string; engine: string; url: string | null }>).find(
      (r) => r.id === "synth-a",
    );
    expect(row?.engine).toBe(SYNTH); // the tag is reported correctly
    // RFC 0009 P1: the url column comes from the engine's TargetSubstrate. The
    // fake Page carries no `url()` at all, so a value here can only have come
    // through the port.
    expect(row?.url).toBe("about:blank");

    // Core tools must be engine-agnostic — they reach the substrates, never a raw
    // page() branch. If any handler leaked `engine === "chromium"`, the synthetic
    // engine would diverge here.
    await server.handlers.navigate({ url: "about:blank" });
    const snap = await server.handlers.snapshot({});
    expect(snap.content[0]).toBeTruthy();
    // The snapshot header's url/title likewise come from the TargetSubstrate.
    // Before P1 they were `page().url()` / `page().title()`, which is why the
    // fake Page had to carry them.
    const snapText = (snap.content[0] as { text: string }).text;
    expect(snapText).toContain("about:blank");
    // A sentinel only `InMemoryTargetSubstrate.title()` emits. Asserting on
    // `"synthetic"` here proved nothing: that is the engine tag and the a11y
    // root's name, so the assertion held with the port returning an empty string.
    expect(snapText).toContain(SYNTHETIC_TITLE);
    const found = JSON.parse(
      (await server.handlers.find({ query: "button" })).content[0]!.text as string,
    ) as { candidates: Array<{ ref: string }> };
    await server.handlers.click({ ref: "r1" });

    // RFC 0009 P2's row of the enforcement table: the Page-free engine drives the
    // verify family. Before the element port these three reached
    // `locatorFor(page, …)`, so they could only ever have run against a fake Page.
    const ref = found.candidates[0]?.ref;
    expect(ref, "find produced no candidate for the verify family to assert on").toBeTruthy();
    const verified = JSON.parse(
      (await server.handlers.verify_visible({ ref })).content[0]!.text as string,
    );
    expect(verified.ok, "verify_visible must run Page-free through ElementSubstrate").toBe(true);
    const texted = JSON.parse(
      (await server.handlers.verify_text({ ref, text: "Submit", exact: true })).content[0]!
        .text as string,
    );
    expect(texted.ok, "verify_text reads the element's text through the port").toBe(true);
    // `verify_count` by selector goes straight to `ElementSubstrate.count`, so it
    // runs here too. Only its `text:` branch needs CDP, to walk the a11y tree.
    const counted = JSON.parse(
      (await server.handlers.verify_count({ selector: "button", n: 1 })).content[0]!.text as string,
    ) as { ok: boolean };
    expect(counted.ok, "verify_count by selector must run Page-free").toBe(true);

    // RFC 0009 P3's row of the enforcement table: the Page-free engine drives
    // `scroll` and `gesture_swipe`. Scroll already ran here — it is an
    // `ActionSubstrate` verb. `gesture_swipe` could not: it carried `deep: true`,
    // so `assertEngineSupports` refused it on this `deep:false` engine BEFORE the
    // substrate was asked, even though `InMemoryActionSubstrate` can dispatch it.
    // That is the blocker RFC 0008 §1 names — on a native target touch is the
    // primary input and CDP is absent — and the assertion below is what it looks
    // like once the flag is gone and the refusal lives at
    // `ActionSubstrate.gesture` instead.
    const scrolled = JSON.parse(
      (await server.handlers.scroll({ direction: "down" })).content[0]!.text as string,
    ) as { ok: boolean };
    expect(scrolled.ok, "scroll must run through ActionSubstrate on a Page-free engine").toBe(true);
    const swiped = JSON.parse(
      (await server.handlers.gesture_swipe({ from: { x: 0, y: 0 }, to: { x: 40, y: 0 }, steps: 2 }))
        .content[0]!.text as string,
    ) as { ok: boolean; error?: string; steps?: number };
    expect(
      swiped.error,
      "gesture_swipe must not be refused by the engine gate — the deep flag retired in P3",
    ).toBeUndefined();
    expect(swiped.ok).toBe(true);
    expect(swiped.steps, "the swipe reports the substrate's own evidence body").toBe(2);

    // RFC 0009 P4's row of the enforcement table: the Page-free engine drives
    // `console_read` through `EventSubstrate` with `postWire: () => {}`.
    emitSyntheticEvent({ kind: "console", level: "info", text: SYNTHETIC_CONSOLE_LINE });
    const consoleRows = JSON.parse(
      (await server.handlers.console_read({})).content[0]!.text as string,
    ) as Array<{ type: string; text: string }>;
    expect(
      consoleRows.some((r) => r.type === "info" && r.text === SYNTHETIC_CONSOLE_LINE),
      "console_read must receive events through EventSubstrate on a Page-free engine",
    ).toBe(true);

    // RFC 0009 P5's row of the enforcement table: `page()` is gone from
    // BrowserSession, the synthetic engine declares no `"page"` sub-interface
    // and carries no `playwright()` handle, and drives the remaining Page-free
    // core navigation/action/gesture verbs cleanly while Playwright-only tools
    // refuse structurally.
    const syntheticSess = new InMemoryBrowserSession();
    expect("page" in syntheticSess).toBe(false);
    expect("playwright" in syntheticSess).toBe(false);
    for (const [tool, args] of [
      ["go_back", {}],
      ["go_forward", {}],
      ["hover", { ref }],
      ["fill", { ref, value: "hello" }],
      ["press", { key: "Enter" }],
      ["set_viewport", { width: 1024, height: 768 }],
      ["wait_for", { text: "Submit" }],
      ["gesture_pinch", { coords: { x: 50, y: 50 }, scale: 1.5, steps: 2 }],
    ] as const) {
      const res = JSON.parse((await server.handlers[tool](args)).content[0]!.text as string) as {
        ok: boolean;
        error?: string;
      };
      expect(res.ok, `${tool} must run Page-free on a synthetic engine`).toBe(true);
    }
    for (const [tool, args] of [
      ["frames_list", {}],
      ["fill_form", { fields: [{ ref, value: "hello" }] }],
    ] as const) {
      const refBody = JSON.parse(
        (await server.handlers[tool](args)).content[0]!.text as string,
      ) as { ok: boolean; engine?: string; hint?: string };
      expect(
        { ok: refBody.ok, engine: refBody.engine, hasHint: typeof refBody.hint === "string" },
        `${tool} must structurally refuse on a Page-free engine instead of throwing`,
      ).toEqual({ ok: false, engine: SYNTH, hasHint: true });
    }

    // deep:false => a CDP-hard tool structured-refuses, no per-engine gate edit.
    const refusal = JSON.parse(
      (await server.handlers.perf_start({}).then((r) => r.content[0] as { text: string })).text,
    );
    expect(refusal.ok).toBe(false);
    expect(refusal.error).toMatch(/not supported on the "synthetic" engine/);
    await server.handlers.close_session({ session: "synth-a" });
  });

  it("records a .browx replay archive with a console stream through EventSubstrate (RFC 0009 P4)", async () => {
    const { SYNTHETIC_CONSOLE_LINE, emitSyntheticEvent } = await import("./_synthetic-engine.js");
    const wsRoot = mkdtempSync(join(tmpdir(), "browx-ocp-replay-"));
    const prevWs = process.env.BROWX_WORKSPACE;
    const prevCaps = process.env.BROWX_CAPABILITIES;
    process.env.BROWX_WORKSPACE = wsRoot;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,replay";
    try {
      const server = await createServer({ headless: true, browserType: SYNTH });
      await server.handlers.open_session({ session: "synth-replay" });
      const started = JSON.parse(
        (
          await server.handlers.start_recording({
            flowName: "synth-p4-replay",
            session: "synth-replay",
            replay: { tier: "replay" },
          })
        ).content[0]!.text as string,
      ) as { replay?: { ok: boolean; path: string } };
      expect(started.replay?.ok).toBe(true);

      emitSyntheticEvent({ kind: "console", level: "warn", text: SYNTHETIC_CONSOLE_LINE });
      emitSyntheticEvent({
        kind: "navigated",
        url: "https://synthetic.test/after",
        frameId: "main",
      });

      const ended = JSON.parse(
        (await server.handlers.end_recording({ session: "synth-replay" })).content[0]!
          .text as string,
      ) as { replay?: { ok: boolean; path: string } };
      expect(ended.replay?.ok).toBe(true);
      expect(ended.replay?.path).toBeTruthy();

      const art = await readArtifact(wsRoot, ended.replay!.path);
      const consoleEv = art.events.find(
        (e) =>
          e.type === "console/message" &&
          (e.payload as { text?: string }).text === SYNTHETIC_CONSOLE_LINE,
      );
      expect(
        consoleEv,
        "a Page-free engine's replay archive must carry console/message events from EventSubstrate",
      ).toBeDefined();
      const navEv = art.events.find(
        (e) =>
          e.type === "page/lifecycle" &&
          (e.payload as { name?: string; url?: string }).name === "framenavigated" &&
          (e.payload as { url?: string }).url === "https://synthetic.test/after",
      );
      expect(navEv).toBeDefined();
      await server.handlers.close_session({ session: "synth-replay" });
    } finally {
      if (prevWs === undefined) delete process.env.BROWX_WORKSPACE;
      else process.env.BROWX_WORKSPACE = prevWs;
      if (prevCaps === undefined) delete process.env.BROWX_CAPABILITIES;
      else process.env.BROWX_CAPABILITIES = prevCaps;
      rmSync(wsRoot, { recursive: true, force: true });
    }
  });
});
