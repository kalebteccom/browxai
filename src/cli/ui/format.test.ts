import { describe, expect, it } from "vitest";
import type { UiEvent } from "./events.js";
import { formatEvent, type Style } from "./format.js";

const TTY: Style = { mode: "tty", colour: false, glyphs: true, width: 80, verbose: false };
const PLAIN: Style = { ...TTY, mode: "plain", glyphs: false };
const JSON_STYLE: Style = { ...TTY, mode: "json", glyphs: false };

/** The design's own example, in event form. */
const EXAMPLE: UiEvent[] = [
  { kind: "step", index: 2, total: 6, title: "Command on your PATH" },
  { kind: "ok", text: "browxai runs in this terminal" },
  { kind: "step", index: 3, total: 6, title: "Browser" },
  { kind: "warn", text: "Chrome isn't installed", next: "install Chrome, then press Enter" },
];

const render = (events: UiEvent[], style: Style): string =>
  events.flatMap((e) => formatEvent(e, style)).join("\n");

describe("formatEvent: tty", () => {
  it("prints the step layout of the design", () => {
    expect(render(EXAMPLE, TTY)).toBe(
      [
        "[2/6] Command on your PATH",
        "      ✓ browxai runs in this terminal",
        "[3/6] Browser",
        "      ⚠ Chrome isn't installed",
        "        next: install Chrome, then press Enter",
      ].join("\n"),
    );
  });

  it("prints the fail mark", () => {
    expect(formatEvent({ kind: "fail", text: "No browser" }, TTY)).toEqual(["      ✗ No browser"]);
  });

  it("uses the words when glyphs are off", () => {
    expect(formatEvent({ kind: "ok", text: "done" }, { ...TTY, glyphs: false })).toEqual([
      "      ok done",
    ]);
  });

  it("prints a note under the step and a detail further in", () => {
    const style = { ...TTY, verbose: true };
    expect(formatEvent({ kind: "note", text: "Picked up at step 4." }, style)).toEqual([
      "      Picked up at step 4.",
    ]);
    expect(formatEvent({ kind: "detail", text: "errno ENOENT" }, style)).toEqual([
      "        errno ENOENT",
    ]);
  });

  it("wraps a long status line under its text, within the width", () => {
    const text = "word ".repeat(30).trim();
    const lines = formatEvent({ kind: "warn", text, next: text }, { ...TTY, width: 40 });
    expect(lines[0]!.startsWith("      ⚠ word")).toBe(true);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(40);
    const nextAt = lines.findIndex((l) => l.startsWith("        next: "));
    expect(nextAt).toBeGreaterThan(1);
    for (const line of lines.slice(1, nextAt)) expect(line.startsWith("        word")).toBe(true);
    for (const line of lines.slice(nextAt + 1))
      expect(line.startsWith("          word")).toBe(true);
  });

  it("paints the counter, title, mark and next line when colour is on", () => {
    const style = { ...TTY, colour: true };
    expect(render(EXAMPLE, style)).toBe(
      [
        "\u001b[2m[2/6]\u001b[0m \u001b[1mCommand on your PATH\u001b[0m",
        "      \u001b[32m✓\u001b[0m browxai runs in this terminal",
        "\u001b[2m[3/6]\u001b[0m \u001b[1mBrowser\u001b[0m",
        "      \u001b[33m⚠\u001b[0m Chrome isn't installed",
        "\u001b[2m        next: install Chrome, then press Enter\u001b[0m",
      ].join("\n"),
    );
  });

  it("writes no escape code at all with colour off", () => {
    expect(render(EXAMPLE, TTY)).not.toContain("\u001b");
  });
});

describe("formatEvent: plain", () => {
  it("prints one line per event with words and no colour", () => {
    expect(render(EXAMPLE, { ...PLAIN, colour: true })).toBe(
      [
        "[2/6] Command on your PATH",
        "      ok browxai runs in this terminal",
        "[3/6] Browser",
        "      warn Chrome isn't installed; next: install Chrome, then press Enter",
      ].join("\n"),
    );
  });

  it("does not wrap, whatever the width", () => {
    const text = "word ".repeat(40).trim();
    expect(formatEvent({ kind: "fail", text }, { ...PLAIN, width: 20 })).toEqual([
      `      fail ${text}`,
    ]);
  });

  it("never draws a glyph even when asked to", () => {
    const out = render(EXAMPLE, { ...PLAIN, glyphs: true });
    expect(out).not.toMatch(/[✓⚠✗]/);
  });
});

describe("formatEvent: json", () => {
  it("prints one JSON object per event, nothing else", () => {
    const lines = EXAMPLE.flatMap((e) => formatEvent(e, JSON_STYLE));
    expect(lines).toHaveLength(EXAMPLE.length);
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { event: "step", index: 2, total: 6, title: "Command on your PATH" },
      { event: "ok", text: "browxai runs in this terminal" },
      { event: "step", index: 3, total: 6, title: "Browser" },
      { event: "warn", text: "Chrome isn't installed", next: "install Chrome, then press Enter" },
    ]);
  });

  it("keeps a JSON line on one line even with newlines in the text", () => {
    const lines = formatEvent({ kind: "note", text: "a\nb" }, JSON_STYLE);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
  });
});

describe("formatEvent: detail and home", () => {
  it("prints a detail only with --verbose, in every mode", () => {
    const detail: UiEvent = { kind: "detail", text: "launcher at /opt/x" };
    for (const style of [TTY, PLAIN, JSON_STYLE]) {
      expect(formatEvent(detail, style)).toEqual([]);
      expect(formatEvent(detail, { ...style, verbose: true })).toHaveLength(1);
    }
  });

  it("shows home as ~ in every field and every mode, --verbose included", () => {
    const home = "/Users/ana";
    const events: UiEvent[] = [
      { kind: "step", index: 1, total: 1, title: "Link /Users/ana/.local/bin" },
      { kind: "warn", text: "in /Users/ana/bin", next: "add /Users/ana/bin" },
      { kind: "note", text: "/Users/ana" },
      { kind: "detail", text: "/Users/ana/.config/browxai" },
    ];
    for (const style of [TTY, PLAIN, JSON_STYLE]) {
      const out = render(events, { ...style, verbose: true, home });
      expect(out).not.toContain(home);
      expect(out).toContain("~/.local/bin");
      expect(out).toContain("~/.config/browxai");
    }
  });
});

describe("formatEvent: no spinner", () => {
  it("never writes a carriage return or a cursor movement", () => {
    for (const style of [TTY, { ...TTY, colour: true }, PLAIN, JSON_STYLE]) {
      const out = render(EXAMPLE, style);
      expect(out).not.toContain("\r");
      // Every escape sequence is a colour (SGR, ending in `m`), never a cursor move.
      for (const seq of out.split("\u001b[").slice(1)) expect(seq).toMatch(/^\d*m/);
    }
  });
});
