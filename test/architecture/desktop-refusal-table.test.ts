// RFC 0016 section 4, the refusal table, for all three desktop-app kinds: which
// tools the engine gate refuses and on which dimension, and which tools it lets
// through to the (later) desktop substrates.
//
// No desktop session can open in this build, so this file asserts the
// DECLARATION, through the same three gate functions every handler calls: the
// `refusedTools` dimension (`assertEngineRefuses`), the sub-interface dimension
// (`assertEngineSubInterface`) and the `deep` dimension (`assertEngineSupports`).
// The handlers that call them are pinned by `refused-tools-gate`,
// `sub-interface-conformance` and `deep-tools-engine-matrix`.
//
// Rows whose refusal lives in a substrate (the touch tools, `screenshot_marks`,
// `jpeg` screenshots) land with the substrate that refuses them, in the slices
// that ship a helper.

import { beforeAll, describe, expect, it } from "vitest";
import "../../src/tools/tool-metadata.js";
import {
  assertEngineRefuses,
  assertEngineSubInterface,
  assertEngineSupports,
  capabilitiesFor,
  DESKTOP_PLATFORM_OF,
  type DesktopEngineKind,
  type EngineKind,
  type EngineSubInterface,
} from "../../src/engine/index.js";
import { DESKTOP_EXTRA_CODES } from "../../src/engine/adapters/desktop/desktop-errors.js";
import {
  DESKTOP_FEATURE_AX_ENHANCED,
  DESKTOP_FEATURE_AX_TREE,
  DESKTOP_METHODS,
} from "../../src/engine/adapters/desktop/desktop-protocol.js";
import { DESKTOP_ACTION_FALLBACK_CODES } from "../../src/page/desktop-action-guard.js";
import { registeredToolNames, toolRegistrations } from "./_surface.js";

const KINDS: readonly EngineKind[] = ["macos-app", "windows-app", "linux-app"];

/** Refused by name (D24 and the `act_and_diff` row). */
const BY_NAME = ["navigate", "go_back", "go_forward", "set_viewport", "act_and_diff"];

/** Refused because the sub-interface is omitted. The tool lists match the
 *  CONSUMERS table in `sub-interface-conformance.test.ts`, which proves each
 *  handler calls `subInterfaceGate` with that sub-interface. */
const BY_SUB_INTERFACE: ReadonlyArray<[EngineSubInterface, readonly string[]]> = [
  ["script", ["eval_js"]],
  ["network", ["network_read", "ws_read", "network_body", "route", "route_queue", "unroute"]],
  ["storage", ["cookies_list", "localstorage_list", "idb_list_databases", "caches_list_storages"]],
  ["emulation", ["set_geolocation", "set_color_scheme", "set_reduced_motion"]],
  ["page", ["frames_list"]],
];

/** Refused because the engine has no raw-CDP escape hatch (`deep: false`). */
const BY_DEEP = [
  "pdf_save",
  "shadow_trees",
  "perf_start",
  "coverage_start",
  "heap_snapshot",
  "cpu_emulate",
  "network_emulate",
  "set_locale",
  "set_timezone",
  "set_user_agent",
  "sw_intercept_fetch",
  "clock",
];

/** Section 4 says these run. The gate lets each one through on every desktop
 *  kind, and each needs a sub-interface the row declares. */
const RUNS: ReadonlyArray<[string, EngineSubInterface]> = [
  ["snapshot", "snapshot"],
  ["find", "snapshot"],
  ["text_search", "snapshot"],
  ["click", "input"],
  ["double_click", "input"],
  ["hover", "input"],
  ["fill", "input"],
  ["press", "input"],
  ["shortcut", "input"],
  ["scroll", "input"],
  ["wait_for", "snapshot"],
  ["verify_visible", "element"],
  ["verify_text", "element"],
  ["verify_count", "element"],
  ["screenshot", "capture"],
  ["screenshot_region", "capture"],
];

/** The helper errors after which an element verb may send pointer or key
 *  events instead (RFC 0021 section 3.5). On macOS only a missing action or a
 *  value that is not settable does; a failed Accessibility call never does.
 *  Windows and Linux keep the codes their helpers send for a missing pattern
 *  or action. */
const ACTION_FALLBACK: ReadonlyArray<[DesktopEngineKind, readonly string[]]> = [
  ["macos-app", ["desktop-action-unsupported"]],
  ["windows-app", ["desktop-action-failed", "desktop-action-unsupported"]],
  [
    "linux-app",
    ["desktop-action-failed", "desktop-action-unsupported", "linux-app-action-unsupported"],
  ],
];

beforeAll(async () => {
  await toolRegistrations();
});

describe("RFC 0016 section 4: the desktop refusal table", () => {
  it("every tool named here is a registered tool", async () => {
    const names = new Set(await registeredToolNames());
    const all = [
      ...BY_NAME,
      ...BY_SUB_INTERFACE.flatMap(([, tools]) => tools),
      ...BY_DEEP,
      ...RUNS.map(([t]) => t),
    ];
    expect(all.filter((t) => !names.has(t))).toEqual([]);
  });

  it.each(KINDS)("[%s] declares the shared row: six sub-interfaces, deep false", (kind) => {
    const caps = capabilitiesFor(kind)!;
    expect([...caps.subInterfaces].sort()).toEqual(
      ["capture", "element", "input", "lifecycle", "navigation", "snapshot"].sort(),
    );
    expect(caps.deep).toBe(false);
    expect([...(caps.refusedTools?.keys() ?? [])].sort()).toEqual([...BY_NAME].sort());
  });

  for (const kind of KINDS) {
    it.each(BY_NAME)(`[${kind}] %s is refused by name with a hint`, (tool) => {
      const r = assertEngineRefuses(tool, kind);
      expect(r?.error).toBe(`tool "${tool}" is refused on the "${kind}" engine`);
      expect(r?.hint.length).toBeGreaterThan(20);
    });

    for (const [sub, tools] of BY_SUB_INTERFACE) {
      it.each(tools)(`[${kind}] %s is refused: no "${sub}" sub-interface`, (tool) => {
        expect(assertEngineSubInterface(tool, kind, sub)?.error).toBe(
          `tool "${tool}" is not supported on the "${kind}" engine: it has no "${sub}" sub-interface`,
        );
      });
    }

    it.each(BY_DEEP)(`[${kind}] %s is refused: no raw-CDP escape hatch`, (tool) => {
      expect(assertEngineSupports(tool, kind)?.error).toBe(
        `tool "${tool}" is not supported on the "${kind}" engine`,
      );
    });

    it.each(RUNS)(`[${kind}] %s passes the engine gate`, (tool, sub) => {
      expect(assertEngineSupports(tool, kind)).toBeNull();
      expect(assertEngineRefuses(tool, kind)).toBeNull();
      expect(assertEngineSubInterface(tool, kind, sub)).toBeNull();
    });
  }
});

describe("helper refusals that are not tool refusals", () => {
  it("names the window read error and the busy refusal in the code table", () => {
    expect(DESKTOP_EXTRA_CODES.axError).toBe("desktop-ax-error");
    expect(DESKTOP_EXTRA_CODES.helperBusy).toBe("desktop-helper-busy");
  });

  it.each(Object.entries(DESKTOP_ACTION_FALLBACK_CODES))(
    "[%s] never falls back to the pointer or keys after a window read error",
    (_platform, codes) => {
      expect([...codes]).not.toContain("desktop-ax-error");
      expect([...codes]).not.toContain("desktop-helper-busy");
    },
  );
});

describe("RFC 0025 section 2: the built-in block list refusals", () => {
  it("names both codes in the refusal code table", () => {
    expect(DESKTOP_EXTRA_CODES.selfApp).toBe("desktop-app-self");
    expect(DESKTOP_EXTRA_CODES.permabanned).toBe("desktop-app-permabanned");
    expect(DESKTOP_EXTRA_CODES.promptBusy).toBe("desktop-app-prompt-busy");
    expect(DESKTOP_EXTRA_CODES.promptCooldown).toBe("desktop-app-prompt-cooldown");
  });

  it.each(Object.entries(DESKTOP_ACTION_FALLBACK_CODES))(
    "[%s] never falls back to the pointer or keys after a block list refusal",
    (_platform, codes) => {
      expect([...codes]).not.toContain("desktop-app-self");
      expect([...codes]).not.toContain("desktop-app-permabanned");
      expect([...codes]).not.toContain("desktop-app-prompt-busy");
      expect([...codes]).not.toContain("desktop-app-prompt-cooldown");
    },
  );
});

describe("RFC 0021 section 4 and Q5: the web accessibility tree and enhanced methods", () => {
  it("are on the wire, gated by the helper's ax-tree and ax-enhanced features", () => {
    expect(DESKTOP_METHODS).toContain("axTreeEnable");
    expect(DESKTOP_METHODS).toContain("axTreeRestore");
    expect(DESKTOP_METHODS).toContain("axEnhancedEnable");
    expect(DESKTOP_METHODS).toContain("axEnhancedRestore");
    expect(DESKTOP_FEATURE_AX_TREE).toBe("ax-tree");
    expect(DESKTOP_FEATURE_AX_ENHANCED).toBe("ax-enhanced");
  });

  it("name the journal refusal in the code table", () => {
    expect(DESKTOP_EXTRA_CODES.axTreeJournalFailed).toBe("desktop-ax-tree-journal-failed");
  });

  it.each(Object.entries(DESKTOP_ACTION_FALLBACK_CODES))(
    "[%s] never falls back to the pointer or keys after a tree refusal",
    (_platform, codes) => {
      expect([...codes]).not.toContain("desktop-ax-tree-journal-failed");
      expect([...codes]).not.toContain("desktop-setting-invalid");
    },
  );
});

describe("RFC 0021 section 3.5: which action errors fall back to the pointer or keys", () => {
  it("names both action codes in the refusal code table", () => {
    expect(DESKTOP_EXTRA_CODES.actionUnsupported).toBe("desktop-action-unsupported");
    expect(DESKTOP_EXTRA_CODES.actionFailed).toBe("desktop-action-failed");
  });

  it.each(ACTION_FALLBACK)("[%s] falls back on exactly these codes", (kind, codes) => {
    const allowed = DESKTOP_ACTION_FALLBACK_CODES[DESKTOP_PLATFORM_OF[kind]];
    expect([...allowed].sort()).toEqual([...codes].sort());
  });
});
