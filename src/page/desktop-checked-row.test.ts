// A check box's state from the macOS helper's JSON to the printed snapshot row.
// The tree is the JSON the helper's encoder writes for a web check box (nil
// optionals left out), sent over the real protocol client, composed by
// `composeDesktopTree` and printed by `serialise`, the snapshot formatter.

import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  DesktopNode,
  DesktopSessionHandle,
  DesktopToggleGaps,
  DesktopWindow,
} from "../engine/index.js";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { SessionWindowLock } from "../engine/adapters/desktop/desktop-lease.js";
import { defaultDesktop, fakeHelper } from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import { composeDesktopTree } from "./desktop-hierarchy.js";
import { DesktopScreen } from "./desktop-screen.js";
import { RefRegistry } from "./refs.js";
import { serialise } from "./snapshot.js";

/** One node as the helper encodes it. */
function wireNode(over: Record<string, unknown>): Record<string, unknown> {
  return {
    type: over.role,
    secure: false,
    enabled: true,
    visible: true,
    rect: { x: 10, y: 10, width: 16, height: 16 },
    windowId: "4201",
    pid: 5100,
    children: [],
    ...over,
  };
}

const HELPER_JSON = JSON.stringify(
  wireNode({
    role: "AXWindow",
    label: "Scratch",
    children: [
      wireNode({
        role: "AXWebArea",
        children: [
          wireNode({ role: "AXCheckBox", label: "Alpha Checked", value: "1", checked: "true" }),
          wireNode({
            role: "AXCheckBox",
            label: "Beta Unchecked",
            value: "0",
            checked: "false",
            focused: true,
          }),
          wireNode({ role: "AXCheckBox", label: "Gamma Mixed", value: "2", checked: "mixed" }),
          wireNode({ role: "AXCheckBox", label: "Delta No State" }),
        ],
      }),
    ],
  }),
);

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function snapshotRows(): Promise<string[]> {
  const root = JSON.parse(HELPER_JSON) as DesktopNode;
  const desktop = defaultDesktop();
  desktop.windows[0] = { ...desktop.windows[0]!, windowId: "4201", pid: 5100, tree: root };
  const { transport } = fakeHelper(desktop);
  const client = new DesktopHelperClient(transport);
  closers.push(() => transport.close());
  const tree = await client.tree(5100, "4201", {
    maxNodes: 100,
    maxDepth: 10,
    maxMs: 1000,
    includeHidden: false,
    scope: "window",
  });
  const { root: composed } = composeDesktopTree("macos", tree.root, new RefRegistry(), {
    prune: true,
  });
  return serialise(composed).split("\n");
}

function rowFor(rows: string[], name: string): string {
  const row = rows.find((r) => r.includes(`"${name}"`));
  if (!row) throw new Error(`no row for ${name} in:\n${rows.join("\n")}`);
  return row;
}

describe("desktop check box row, helper JSON to snapshot text", () => {
  it("prints checked=true, checked=false and checked=mixed", async () => {
    const rows = await snapshotRows();
    expect(rowFor(rows, "Alpha Checked")).toMatch(
      /^\s*checkbox "Alpha Checked" \[ref=e\d+\] \[checked=true\]$/,
    );
    expect(rowFor(rows, "Beta Unchecked")).toMatch(
      /^\s*checkbox "Beta Unchecked" \[ref=e\d+\] \[checked=false, focused\]$/,
    );
    expect(rowFor(rows, "Gamma Mixed")).toMatch(
      /^\s*checkbox "Gamma Mixed" \[ref=e\d+\] \[checked=mixed\]$/,
    );
  });

  it("prints no state and no value for a check box the helper sent neither for", async () => {
    const rows = await snapshotRows();
    expect(rowFor(rows, "Delta No State")).toMatch(/^\s*checkbox "Delta No State" \[ref=e\d+\]$/);
  });
});

describe("toggle gaps from the helper", () => {
  /** The daemon log lines about toggles without a state, after two reads of
   *  one window whose tree carries `toggleGaps`. */
  async function gapLogLines(toggleGaps: DesktopToggleGaps): Promise<string[]> {
    const root = JSON.parse(HELPER_JSON) as DesktopNode;
    const window: DesktopWindow = {
      windowId: "4201",
      pid: 5100,
      title: "Scratch",
      frame: { x: 0, y: 0, width: 400, height: 300 },
      onScreen: true,
      focused: true,
      minimized: false,
    };
    const handle = {
      platform: "macos",
      target: { identity: "com.example.browser", pid: 5100, name: "Browser", launched: false },
      driver: {
        windows: async () => [window],
        tree: async () => ({ root, nodes: 7, ms: 1, toggleGaps }),
      },
      windowLock: new SessionWindowLock(),
    } as unknown as DesktopSessionHandle;
    const writes: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    try {
      const screen = new DesktopScreen(handle, {}, () => 0);
      await screen.read(new RefRegistry(), { maxAgeMs: 0 });
      await screen.read(new RefRegistry(), { maxAgeMs: 0 });
    } finally {
      spy.mockRestore();
    }
    return writes.filter((w) => w.includes("without a checked state"));
  }

  it("writes the gap count and the reads to the daemon log once per count, never a title", async () => {
    const lines = await gapLogLines({
      count: 1,
      samples: [
        {
          role: "AXCheckBox",
          reads: [
            { attribute: "AXValue", call: "multiple", error: "kAXErrorNoValue", valueType: "none" },
          ],
        },
      ],
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('"count":1');
    expect(lines[0]).toContain("kAXErrorNoValue");
    expect(lines[0]).not.toContain("Alpha Checked");
  });

  it("adds the role description flag, the attribute names and the scalar attributes", async () => {
    const lines = await gapLogLines({
      count: 3,
      samples: [
        {
          role: "AXCheckBox",
          reads: [
            {
              attribute: "AXValue",
              call: "multiple",
              error: "kAXErrorSuccess",
              valueType: "CFString",
            },
          ],
          hasRoleDescription: true,
          attributes: ["AXARIAChecked", "AXEnabled", "AXRole", "AXValue"],
          scalars: [
            { attribute: "AXARIAChecked", type: "CFNumber", value: 1 },
            { attribute: "AXEnabled", type: "CFBoolean", value: true },
            { attribute: "AXRole", type: "CFString" },
            // A helper that sent a string anyway: the daemon drops the value.
            {
              attribute: "AXChecked",
              type: "CFString",
              value: "Alpha Checked" as unknown as boolean,
            },
          ],
        },
      ],
    });
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!.slice(lines[0]!.indexOf("{"))) as Record<string, unknown>;
    expect(entry.count).toBe(3);
    expect(entry.samples).toEqual([
      {
        role: "AXCheckBox",
        reads: [
          {
            attribute: "AXValue",
            call: "multiple",
            error: "kAXErrorSuccess",
            valueType: "CFString",
          },
        ],
        hasRoleDescription: true,
        attributes: ["AXARIAChecked", "AXEnabled", "AXRole", "AXValue"],
        scalars: [
          { attribute: "AXARIAChecked", type: "CFNumber", value: 1 },
          { attribute: "AXEnabled", type: "CFBoolean", value: true },
          { attribute: "AXRole", type: "CFString" },
          { attribute: "AXChecked", type: "CFString" },
        ],
      },
    ]);
    expect(lines[0]).not.toContain("Alpha Checked");
  });
});
