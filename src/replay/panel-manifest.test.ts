import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  PANEL_MANIFEST_LIMITS,
  parsePanelManifest,
  type PanelManifestResult,
} from "./panel-manifest.js";

const OFFLINE = "the player runs offline and a panel gets no network access";

const SCRIPT = [
  "registerPanel({",
  "  id: 'response-times',",
  "  title: 'Responses',",
  "  eventTypes: ['net/response'],",
  "  mount(root, api) {",
  "    const rows = api.events('net/response').map((e) => {",
  "      const row = document.createElement('div');",
  "      row.className = 'response-row';",
  "      row.dataset.t = String(e.t);",
  "      row.textContent = (e.t / 1000).toFixed(2) + ' s';",
  "      root.append(row);",
  "      return row;",
  "    });",
  "    api.onSeek((t) => rows.forEach((r) => r.toggleAttribute('data-past', Number(r.dataset.t) <= t)));",
  "  },",
  "});",
].join("\n");

/** A fresh valid manifest per call, so a test can mutate its copy. */
function valid(): Record<string, unknown> & {
  data: Record<string, unknown>;
  entry: Record<string, unknown>;
} {
  return {
    manifestVersion: 1,
    id: "response-times",
    title: "Responses",
    version: "0.1.0",
    description: "Every response on the timeline. Rows already played are dimmed.",
    data: { eventTypes: ["net/response"], minTier: "replay" },
    extensionPoints: ["list", "playhead-marker", "seek-on-select"],
    entry: {
      script: SCRIPT,
      style:
        ".response-row { font-variant-numeric: tabular-nums; }\n.response-row[data-past] { opacity: 0.6; }",
    },
  };
}

function errorsOf(result: PanelManifestResult): readonly string[] {
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.errors;
}

function withScript(script: string): Record<string, unknown> {
  const m = valid();
  m.entry.script = script;
  return m;
}

function withStyle(style: string): Record<string, unknown> {
  const m = valid();
  m.entry.style = style;
  return m;
}

describe("parsePanelManifest: a valid manifest", () => {
  it("returns the typed manifest", () => {
    const result = parsePanelManifest(valid());
    expect(result).toEqual({ ok: true, manifest: valid() });
  });

  it("accepts a manifest without the optional description and style", () => {
    const m = valid();
    delete m.description;
    delete m.entry.style;
    expect(parsePanelManifest(m).ok).toBe(true);
  });

  it("accepts the SVG namespace name, which is never fetched", () => {
    const m = withScript("document.createElementNS('http://www.w3.org/2000/svg', 'svg');");
    expect(parsePanelManifest(m).ok).toBe(true);
  });

  it("accepts the complete example in docs/plugin-authoring.md", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
    const doc = readFileSync(join(root, "docs/plugin-authoring.md"), "utf8");
    const block = /```json\n(\{\n {2}"manifestVersion"[\s\S]*?)\n```/.exec(doc);
    expect(block, "no manifest example in docs/plugin-authoring.md").not.toBeNull();
    const result = parsePanelManifest(JSON.parse(block?.[1] ?? "null"));
    expect(result.ok ? [] : result.errors).toEqual([]);
  });
});

describe("parsePanelManifest: shape", () => {
  it("rejects a non-object", () => {
    expect(errorsOf(parsePanelManifest(null))).toEqual(["manifest: must be an object"]);
  });

  it("rejects an unknown top-level key, so no permission can be declared", () => {
    const m = { ...valid(), permissions: ["network"] };
    expect(errorsOf(parsePanelManifest(m))).toEqual([
      'manifest: unknown key "permissions"; only the documented fields are accepted',
    ]);
  });

  it("rejects an unknown key inside entry, so no src path can be given", () => {
    const m = valid();
    m.entry.src = "panel.js";
    expect(errorsOf(parsePanelManifest(m))).toEqual([
      'entry: unknown key "src"; only the documented fields are accepted',
    ]);
  });

  it("rejects a missing or different manifestVersion", () => {
    const missing = valid();
    delete missing.manifestVersion;
    expect(errorsOf(parsePanelManifest(missing))).toEqual(["manifestVersion: is required"]);
    expect(errorsOf(parsePanelManifest({ ...valid(), manifestVersion: 2 }))).toEqual([
      "manifestVersion: must be 1; this browxai reads panel manifest version 1 only",
    ]);
  });

  it("rejects a missing minimum tier", () => {
    const m = valid();
    delete m.data.minTier;
    expect(errorsOf(parsePanelManifest(m))).toEqual(["data.minTier: is required"]);
  });

  it("rejects a minimum tier below the tier that records a declared type", () => {
    const m = valid();
    m.data.minTier = "actions";
    expect(errorsOf(parsePanelManifest(m))).toEqual([
      'data.minTier: is "actions", but net/response is recorded only from the "replay" tier up',
    ]);
  });

  it("rejects a malformed event type and an unknown extension point, with the index", () => {
    const m = { ...valid(), extensionPoints: ["list", "network"] };
    m.data.eventTypes = ["NetResponse"];
    expect(errorsOf(parsePanelManifest(m))).toEqual([
      "data.eventTypes[0]: must look like `source/name`, for example `net/response`",
      "extensionPoints[1]: must be one of list, details, playhead-marker, seek-on-select",
    ]);
  });
});

describe("parsePanelManifest: id", () => {
  it.each([
    ["Response Times", "uppercase and a space"],
    ["9lives", "a leading digit"],
    ["r", "one character"],
    ["a".repeat(PANEL_MANIFEST_LIMITS.idMax + 1), "33 characters"],
  ])("rejects %j (%s)", (id) => {
    expect(errorsOf(parsePanelManifest({ ...valid(), id }))).toEqual([
      "id: must be 2 to 32 characters of a-z, 0-9 and '-', starting with a letter",
    ]);
  });

  it("rejects a built-in panel id", () => {
    expect(errorsOf(parsePanelManifest({ ...valid(), id: "network" }))).toEqual([
      "id: is reserved for a built-in panel",
    ]);
  });
});

describe("parsePanelManifest: no network access", () => {
  it("rejects a remote URL in the script", () => {
    const m = withScript("img.src = 'https://cdn.example.test/x.png';");
    expect(errorsOf(parsePanelManifest(m))).toEqual([
      `entry.script: holds a remote URL; ${OFFLINE}`,
    ]);
  });

  it("rejects a remote URL in the title", () => {
    const m = { ...valid(), title: "See http://example.test" };
    expect(errorsOf(parsePanelManifest(m))).toEqual([`title: holds a remote URL; ${OFFLINE}`]);
  });

  it("rejects a protocol-relative reference in the script", () => {
    const m = withScript('const src = "//cdn.example.test/panel.js";');
    expect(errorsOf(parsePanelManifest(m))).toEqual([
      `entry.script: holds a protocol-relative reference; ${OFFLINE}`,
    ]);
  });

  it("rejects a protocol-relative url() in the style", () => {
    const m = withStyle(".row { background: url(//cdn.example.test/a.png); }");
    expect(errorsOf(parsePanelManifest(m))).toEqual([
      `entry.style: holds a protocol-relative reference; ${OFFLINE}`,
      "entry.style: references a file through url(); only data: and #fragment URLs are embedded",
    ]);
  });

  it.each([
    ["fetch('data.json')", `calls fetch(); ${OFFLINE}`],
    ["new WebSocket(url)", `opens a network connection; ${OFFLINE}`],
    ["new XMLHttpRequest()", `opens a network connection; ${OFFLINE}`],
    ["navigator.sendBeacon(url, body)", `sends or loads over the network; ${OFFLINE}`],
    ["new Worker('w.js')", "starts a worker, which loads a separate script"],
    ["import('./more.js')", "imports a module; content must be one embedded script"],
    [
      "window.showOpenFilePicker()",
      "reaches the filesystem; a panel reads only the event log the player holds",
    ],
    ["'</script><b>'", "contains a closing script tag, which ends the inlined script"],
  ])("rejects %j in the script", (script, message) => {
    expect(errorsOf(parsePanelManifest(withScript(script)))).toEqual([`entry.script: ${message}`]);
  });

  it.each([
    ["@import 'theme.css';", "uses @import; content must be one embedded stylesheet"],
    [
      ".a { background: url(bg.png); }",
      "references a file through url(); only data: and #fragment URLs are embedded",
    ],
    ["</style><b>", "contains a closing style tag, which ends the inlined style"],
  ])("rejects %j in the style", (style, message) => {
    expect(errorsOf(parsePanelManifest(withStyle(style)))).toEqual([`entry.style: ${message}`]);
  });

  it("accepts data: and #fragment url() in the style, quoted or not", () => {
    const m = withStyle(
      [
        ".a { background: url(data:image/png;base64,AAAA); mask: url(#m); }",
        ".b { background: url( \"data:image/gif;base64,AAAA\" ); mask: url('#n'); }",
      ].join("\n"),
    );
    expect(parsePanelManifest(m).ok).toBe(true);
  });

  it("rejects a quoted relative url() in the style", () => {
    expect(errorsOf(parsePanelManifest(withStyle(".a { background: url('bg.png'); }")))).toEqual([
      "entry.style: references a file through url(); only data: and #fragment URLs are embedded",
    ]);
  });
});

describe("parsePanelManifest: size caps", () => {
  it("rejects a script over the cap, counted in UTF-8 bytes", () => {
    const cap = PANEL_MANIFEST_LIMITS.scriptBytes;
    // 131,073 two-byte characters: under the cap in characters, over it in bytes.
    const m = withScript("é".repeat(cap / 2 + 1));
    expect(errorsOf(parsePanelManifest(m))).toEqual([
      `entry.script: exceeds ${cap} bytes of UTF-8`,
    ]);
  });

  it("accepts a script exactly at the cap", () => {
    expect(parsePanelManifest(withScript("x".repeat(PANEL_MANIFEST_LIMITS.scriptBytes))).ok).toBe(
      true,
    );
  });

  it("rejects a style over the cap", () => {
    const cap = PANEL_MANIFEST_LIMITS.styleBytes;
    expect(errorsOf(parsePanelManifest(withStyle("x".repeat(cap + 1))))).toEqual([
      `entry.style: exceeds ${cap} bytes of UTF-8`,
    ]);
  });

  it("rejects a title over 40 characters", () => {
    const m = { ...valid(), title: "T".repeat(41) };
    expect(errorsOf(parsePanelManifest(m))).toEqual(["title: must be at most 40 characters"]);
  });

  it("rejects a version over 32 characters", () => {
    const m = { ...valid(), version: `${"1".repeat(30)}.0.0` };
    expect(errorsOf(parsePanelManifest(m))).toEqual([
      `version: must be at most ${PANEL_MANIFEST_LIMITS.versionMax} characters`,
    ]);
  });
});

describe("bidirectional and invisible characters", () => {
  const CHARS = [
    ["arabic letter mark", "\u061c"],
    ["left-to-right mark", "\u200e"],
    ["right-to-left mark", "\u200f"],
    ["embedding start", "\u202a"],
    ["override", "\u202e"],
    ["isolate", "\u2066"],
    ["pop isolate", "\u2069"],
    ["line separator", "\u2028"],
    ["paragraph separator", "\u2029"],
    ["byte order mark", "\ufeff"],
    ["C1 control start", "\u0080"],
    ["C1 next line", "\u0085"],
    ["C1 CSI", "\u009b"],
    ["C1 control end", "\u009f"],
  ] as const;

  for (const [name, char] of CHARS) {
    it(`refuses a ${name} in the title, the author and the description`, () => {
      for (const field of ["title", "author", "description"]) {
        const m = { ...valid(), [field]: `Safe${char}name` };
        const errors = errorsOf(parsePanelManifest(m));
        expect(
          errors.some((e) => e.startsWith(`${field}:`)),
          `${field} with ${name}`,
        ).toBe(true);
      }
    });
  }

  it("rejects C0 control characters such as NUL, ESC and CR in description", () => {
    for (const [name, char] of [
      ["NUL", "\u0000"],
      ["ESC", "\u001b"],
      ["CR", "\r"],
    ] as const) {
      const m = { ...valid(), description: `Safe${char}text` };
      const errors = errorsOf(parsePanelManifest(m));
      expect(
        errors.some((e) => e.startsWith("description:")),
        `description with ${name}`,
      ).toBe(true);
    }
  });

  it("still accepts ordinary non-ascii text, tabs and a newline in the description", () => {
    const m = {
      ...valid(),
      title: "R\u00e9sum\u00e9",
      author: "Se\u00f1or \u4f8b",
      description: "line one\n\tline two",
    };
    expect(parsePanelManifest(m).ok).toBe(true);
  });
});
