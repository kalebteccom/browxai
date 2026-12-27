import { describe, it, expect } from "vitest";
import { snapshotSubstrateFor } from "./snapshot-substrate-select.js";
import { networkSubstrateFor } from "./network-substrate-select.js";
import { SafariClassicSnapshotSubstrate } from "./snapshot-substrate-safari.js";
import { CdpSnapshotSubstrate, PlaywrightSnapshotSubstrate } from "./snapshot-substrate.js";
import {
  CdpNetworkSubstrate,
  PlaywrightNetworkSubstrate,
  SafariNoopNetworkSubstrate,
} from "./network-substrate.js";
import { RefRegistry } from "./refs.js";
import { registerEngine } from "../engine/registry.js";
import { engineDeclares } from "../engine/sub-interface.js";
import type { EngineKind, SafariSessionHandle } from "../engine/index.js";
import type { CDPSession, Page } from "playwright-core";

// RFC 0009 P1 — the substrate selectors key on the DECLARED `page` sub-interface,
// never on an engine name.
//
// The two selectors used to open with `session.engine === "safari"`, which was a
// second spelling of `caps.subInterfaces.has("page")` (RFC 0004 D5). Two spellings
// of one fact is the L2 violation, and the literal is the spelling that needs a
// new branch per engine — so `ios-app` and `android-app` (RFC 0008) would each
// have cost an edit here.
//
// The proof that the literal is really gone has to come from an engine the
// selectors have never heard of. A synthetic engine registered at runtime with no
// `page` sub-interface takes the no-Page branch on both selectors; the same
// synthetic engine declaring `page` takes the Playwright branch. No string in
// either file names either of them.

const NO_PAGE = "declaration-test-nopage" as EngineKind;
const WITH_PAGE = "declaration-test-withpage" as EngineKind;

const bundle = () => ({}) as never;
registerEngine({
  kind: NO_PAGE,
  capabilities: {
    engine: NO_PAGE,
    subInterfaces: new Set(["lifecycle", "navigation", "snapshot", "input"]),
    deep: false,
  },
  makeAdapter: () => Promise.reject(new Error("never launched")),
  makeSubstrates: bundle,
  postWire: () => {},
});
registerEngine({
  kind: WITH_PAGE,
  capabilities: {
    engine: WITH_PAGE,
    subInterfaces: new Set(["lifecycle", "navigation", "snapshot", "input", "page", "network"]),
    deep: false,
  },
  makeAdapter: () => Promise.reject(new Error("never launched")),
  makeSubstrates: bundle,
  postWire: () => {},
});

/** A Safari-shaped native handle: the two WebDriver endpoints the no-Page
 *  snapshot substrate is wired from. `execCalls` records what the substrate
 *  sent, and `executeScript` answers one DOM-walk entry. */
function nativeHandle(execCalls: Array<{ sessionId: string; scriptBody: string }> = []) {
  return {
    sessionId: "SID-42",
    webDriver: {
      executeScript: (sessionId: string, scriptBody: string) => {
        execCalls.push({ sessionId, scriptBody });
        return Promise.resolve([
          {
            role: "button",
            name: "Go",
            testId: "go",
            testIdAttr: "data-testid",
            tag: "button",
            id: "",
            structuralPath: "body[0]/button[0]",
            cssPath: "body > button",
          },
        ]);
      },
      currentUrl: () => Promise.resolve("https://example.com/"),
    },
  } as unknown as SafariSessionHandle;
}

/** A Page fake that fails loudly. Any selector branch that reaches for a Page on
 *  a no-Page engine must blow up here rather than degrade quietly. */
function forbiddenPage(): () => Page {
  return () => {
    throw new Error("selector reached for a Page on an engine that declares none");
  };
}

describe("substrate selection keys on the declared `page` sub-interface", () => {
  it("routes an unknown engine that declares no `page` to the no-Page substrates", async () => {
    const execCalls: Array<{ sessionId: string; scriptBody: string }> = [];
    const session = {
      engine: NO_PAGE,
      page: forbiddenPage(),
      safari: () => nativeHandle(execCalls),
    };
    // The engine is synthetic, registered at runtime, and named nowhere in either
    // selector — the declaration is the only thing steering this.
    expect(engineDeclares(NO_PAGE, "page")).toBe(false);
    const substrate = snapshotSubstrateFor(session);
    expect(substrate).toBeInstanceOf(SafariClassicSnapshotSubstrate);
    expect(networkSubstrateFor(session)).toBeInstanceOf(SafariNoopNetworkSubstrate);

    // Driving it routes execute/sync through the handle's WebDriver with the
    // session's id, so the IO bridge is wired and page() is never touched.
    const snap = await substrate.compose(new RefRegistry(), ["data-testid"]);
    expect(snap.tree?.children).toHaveLength(1);
    expect(execCalls[0]?.sessionId).toBe("SID-42");
    expect(execCalls[0]?.scriptBody).toContain("arguments[0]");
  });

  it("routes an unknown engine that DOES declare `page` to the Playwright substrates", () => {
    const context = { on: () => undefined } as unknown as ReturnType<Page["context"]>;
    const page = {
      context: () => context,
      on: () => undefined,
    } as unknown as Page;
    const session = { engine: WITH_PAGE, playwright: () => ({ page, context }) };
    expect(engineDeclares(WITH_PAGE, "page")).toBe(true);
    expect(snapshotSubstrateFor(session)).toBeInstanceOf(PlaywrightSnapshotSubstrate);
    expect(networkSubstrateFor(session)).toBeInstanceOf(PlaywrightNetworkSubstrate);
  });

  it("prefers the CDP substrates when the engine exposes the raw handle", () => {
    const context = { on: () => undefined } as unknown as ReturnType<Page["context"]>;
    const page = {
      context: () => context,
      on: () => undefined,
    } as unknown as Page;
    const cdp = { on: () => undefined, send: () => Promise.resolve({}) } as unknown as CDPSession;
    const session = { engine: WITH_PAGE, playwright: () => ({ page, context }), cdp: () => cdp };
    expect(snapshotSubstrateFor(session)).toBeInstanceOf(CdpSnapshotSubstrate);
    expect(networkSubstrateFor(session)).toBeInstanceOf(CdpNetworkSubstrate);
  });
});
