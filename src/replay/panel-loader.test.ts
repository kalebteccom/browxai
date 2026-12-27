import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  embedPanels,
  loadPanelText,
  mergePanels,
  PANEL_LOAD_LIMITS,
  PanelRefusedError,
  PANELS_SLOT_ID,
  readPanels,
  serializePanels,
  type PanelTextResult,
} from "./panel-loader.js";
import { parsePanelManifest, type PanelManifest } from "./panel-manifest.js";
import { PLAYER_PAGE_POLICY } from "./player/panels/panel-sandbox.js";

const SHELL = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "player", "shell.html"),
  "utf8",
);

function manifest(id: string, script = "registerPanel({ id: 'x', mount() {} });"): PanelManifest {
  const result = parsePanelManifest({
    manifestVersion: 1,
    id,
    title: `Panel ${id}`,
    version: "1.0.0",
    data: { eventTypes: ["console/message"], minTier: "actions" },
    extensionPoints: ["list"],
    entry: { script },
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.manifest;
}

function ok(m: PanelManifest): PanelTextResult {
  return { ok: true, manifest: m };
}

function errorsOf(result: PanelTextResult): readonly string[] {
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.errors;
}

/** A player shell as the build leaves it before any panel is embedded. */
function emptyPlayer(): string {
  return SHELL.replace("/*__PLAYER_PANELS__*/", "[]");
}

describe("loadPanelText", () => {
  it("loads a valid manifest", () => {
    const result = loadPanelText(JSON.stringify(manifest("clicks")));
    expect(result.ok).toBe(true);
  });

  it("refuses text that is not JSON, naming the parse error", () => {
    const errors = errorsOf(loadPanelText("{ not json"));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^manifest: not valid JSON \(/);
  });

  it("refuses a file over the text cap before parsing it", () => {
    const text = JSON.stringify({ pad: "x".repeat(PANEL_LOAD_LIMITS.manifestTextBytes) });
    const errors = errorsOf(loadPanelText(text));
    expect(errors[0]).toContain(`over the ${PANEL_LOAD_LIMITS.manifestTextBytes} byte limit`);
  });

  it("counts bytes, not characters, against the text cap", () => {
    // 3 bytes per character, so this is under the cap in characters and over it in bytes.
    const text = JSON.stringify({ pad: "€".repeat(PANEL_LOAD_LIMITS.manifestTextBytes / 2) });
    expect(errorsOf(loadPanelText(text))[0]).toContain("byte limit");
  });

  it("passes the schema's refusals through with their field path", () => {
    const bad = { ...manifest("clicks"), entry: { script: "fetch('/x')" } };
    const errors = errorsOf(loadPanelText(JSON.stringify(bad)));
    expect(errors.some((e) => e.startsWith("entry.script: calls fetch()"))).toBe(true);
  });

  it("refuses an unknown key and a reserved id", () => {
    const withKey = { ...manifest("clicks"), permissions: ["network"] };
    expect(errorsOf(loadPanelText(JSON.stringify(withKey)))[0]).toContain(
      'unknown key "permissions"',
    );
    const reserved = { ...manifest("clicks"), id: "network" };
    expect(errorsOf(loadPanelText(JSON.stringify(reserved)))[0]).toContain("reserved");
  });

  it("refuses a manifest version it does not read", () => {
    const future = { ...manifest("clicks"), manifestVersion: 2 };
    expect(errorsOf(loadPanelText(JSON.stringify(future)))[0]).toContain("manifestVersion");
  });
});

describe("mergePanels", () => {
  it("keeps order and reports each refusal with the name it was given", () => {
    const set = mergePanels(
      [manifest("first")],
      [
        { name: "a.json", result: ok(manifest("second")) },
        { name: "b.json", result: { ok: false, errors: ["id: is required"] } },
        { name: "c.json", result: ok(manifest("third")) },
      ],
    );
    expect(set.panels.map((p) => p.id)).toEqual(["first", "second", "third"]);
    expect(set.refused).toEqual([{ name: "b.json", errors: ["id: is required"] }]);
  });

  it("refuses a repeated id and keeps the first panel", () => {
    const set = mergePanels(
      [manifest("same")],
      [{ name: "again.json", result: ok(manifest("same", "registerPanel({});")) }],
    );
    expect(set.panels).toHaveLength(1);
    expect(set.refused[0]?.errors[0]).toContain('"same" is already used');
  });

  it("refuses a ninth panel", () => {
    const existing = Array.from({ length: PANEL_LOAD_LIMITS.panels }, (_, i) =>
      manifest(`panel-${i}`),
    );
    const set = mergePanels(existing, [{ name: "extra.json", result: ok(manifest("one-more")) }]);
    expect(set.panels).toHaveLength(PANEL_LOAD_LIMITS.panels);
    expect(set.refused[0]?.errors[0]).toContain(`at most ${PANEL_LOAD_LIMITS.panels} panels`);
  });

  it("refuses a panel that would pass the total content cap", () => {
    const big = (id: string): PanelManifest =>
      manifest(id, `registerPanel({ id: '${id}' }); //${"x".repeat(200 * 1024)}`);
    const set = mergePanels(
      [],
      ["one", "two", "three", "four", "five", "six"].map((id) => ({
        name: `${id}.json`,
        result: ok(big(id)),
      })),
    );
    // 200 KiB each: five fit under 1 MiB, the sixth does not.
    expect(set.panels).toHaveLength(5);
    expect(set.refused).toHaveLength(1);
    expect(set.refused[0]?.errors[0]).toContain("across all panels");
  });
});

describe("serializePanels and readPanels", () => {
  it("writes no raw `<`, so no panel content can end or comment out the slot", () => {
    const m = manifest("tricky", "registerPanel({}); var s = '<!-- <script>';");
    const json = serializePanels([m]);
    expect(json).not.toContain("<");
    expect(readPanels(json).panels[0]?.entry.script).toBe(m.entry.script);
  });

  it("reads an unfilled slot as no panels", () => {
    expect(readPanels("/*__PLAYER_PANELS__*/").panels).toEqual([]);
    expect(readPanels("  \n  ").panels).toEqual([]);
  });

  it("validates the slot again, so an edited file cannot smuggle a panel past the schema", () => {
    const evil = { ...manifest("evil"), entry: { script: "fetch('/leak')" } };
    const set = readPanels(JSON.stringify([evil]));
    expect(set.panels).toEqual([]);
    expect(set.refused[0]?.errors.some((e) => e.includes("fetch()"))).toBe(true);
  });

  it("refuses a slot that is not an array", () => {
    expect(readPanels("{}").refused[0]?.errors[0]).toContain("array");
    expect(readPanels("[").refused[0]?.errors[0]).toContain("not valid JSON");
  });

  it("refuses an oversized embedded panel slot before parsing it", () => {
    const cap = PANEL_LOAD_LIMITS.panels * PANEL_LOAD_LIMITS.manifestTextBytes;
    const huge = `[${" ".repeat(cap)}]`;
    const set = readPanels(huge);
    expect(set.panels).toEqual([]);
    expect(set.refused[0]?.errors[0]).toContain(`over the ${cap} byte limit`);
  });
});

describe("embedPanels", () => {
  it("puts panels in the shell's slot and reads them back in order", () => {
    const html = embedPanels(embedPanels(emptyPlayer(), [manifest("one")]), [manifest("two")]);
    const slot = html.match(new RegExp(`id="${PANELS_SLOT_ID}">([\\s\\S]*?)</script>`));
    expect(readPanels(slot?.[1] ?? "").panels.map((p) => p.id)).toEqual(["one", "two"]);
    // The rest of the shell is untouched.
    expect(html).toContain('id="browx-embedded-artifact"');
  });

  it("throws a PanelRefusedError for a repeated id instead of dropping it", () => {
    const once = embedPanels(emptyPlayer(), [manifest("one")]);
    expect(() => embedPanels(once, [manifest("one")])).toThrow(PanelRefusedError);
  });

  it("re-checks a manifest it is handed, so an unvalidated object cannot pass", () => {
    const forged = { ...manifest("forged"), entry: { script: "new WebSocket('x')" } };
    expect(() => embedPanels(emptyPlayer(), [forged])).toThrow(/opens a network connection/);
  });

  it("throws when the shell has no slot", () => {
    expect(() => embedPanels("<html></html>", [manifest("one")])).toThrow(/no panel slot/);
  });
});

describe("the player shell", () => {
  it("carries the page policy, which holds a panel's frame and a recorded page's remote URLs", () => {
    expect(SHELL).toContain('http-equiv="Content-Security-Policy"');
    expect(SHELL).toContain(`content="${PLAYER_PAGE_POLICY}"`);
    // In force before the first style and script.
    expect(SHELL.indexOf("Content-Security-Policy")).toBeLessThan(SHELL.indexOf("<style>"));
  });

  it("sets a blank base URL, which is what a panel frame inherits", () => {
    expect(SHELL).toContain('<base href="about:blank" />');
  });
});
