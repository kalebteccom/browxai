import { afterEach, describe, expect, it } from "vitest";
import { ES } from "../../i18n/catalog-es.js";
import { BANNER_ART, TAGLINE } from "./banner.js";
import type { UiEvent } from "./events.js";
import { createOutput, logThresholdFor, parseOutputFlags, type OutputStream } from "./output.js";
import { resetStdoutLockForTests } from "./stdio-guard.js";
import type { Env } from "./terminal.js";

/** A stdout stand-in that keeps what was written. */
function stream(isTTY: boolean, columns?: number): OutputStream & { text: () => string } {
  const chunks: string[] = [];
  return {
    isTTY,
    columns,
    write: (chunk: string) => chunks.push(chunk),
    text: () => chunks.join(""),
  };
}

const UTF8: Env = { LANG: "en_US.UTF-8", TERM: "xterm-256color" };

afterEach(() => resetStdoutLockForTests());

describe("parseOutputFlags", () => {
  it("takes --json and --verbose out and keeps the rest in order", () => {
    expect(parseOutputFlags(["--verbose", "a", "--json", "b"])).toEqual({
      json: true,
      verbose: true,
      rest: ["a", "b"],
    });
  });

  it("is off with neither flag", () => {
    expect(parseOutputFlags(["x"])).toEqual({ json: false, verbose: false, rest: ["x"] });
  });

  it("takes --lang with its value, in both spellings", () => {
    expect(parseOutputFlags(["--lang", "es", "x"])).toEqual({
      json: false,
      verbose: false,
      lang: "es",
      rest: ["x"],
    });
    expect(parseOutputFlags(["--lang=es_MX", "--json"]).lang).toBe("es_MX");
  });

  it("sets no language for a bare --lang or one followed by a flag", () => {
    expect(parseOutputFlags(["--lang"])).toEqual({ json: false, verbose: false, rest: [] });
    const flags = parseOutputFlags(["--lang", "--json"]);
    expect(flags.lang).toBeUndefined();
    expect(flags.json).toBe(true);
  });

  it("leaves everything after -- alone", () => {
    expect(parseOutputFlags(["--json", "--", "--verbose"])).toEqual({
      json: true,
      verbose: false,
      rest: ["--", "--verbose"],
    });
  });
});

describe("logThresholdFor", () => {
  it("keeps info logs off a terminal for an interactive command", () => {
    expect(logThresholdFor({ interactive: true, stderrIsTTY: true, verbose: false })).toBe("warn");
  });

  it("brings them back with --verbose", () => {
    expect(logThresholdFor({ interactive: true, stderrIsTTY: true, verbose: true })).toBe("info");
  });

  it("keeps info when logs go to a file or a pipe", () => {
    expect(logThresholdFor({ interactive: true, stderrIsTTY: false, verbose: false })).toBe("info");
  });

  it("keeps today's level for the server and other non-interactive commands", () => {
    for (const stderrIsTTY of [true, false]) {
      for (const verbose of [true, false]) {
        expect(logThresholdFor({ interactive: false, stderrIsTTY, verbose })).toBe("info");
      }
    }
  });
});

describe("createOutput", () => {
  it("picks tty with colour and glyphs on a UTF-8 terminal", () => {
    const out = stream(true, 100);
    const ui = createOutput({ stdout: out, env: UTF8 });
    expect(ui.mode).toBe("tty");
    expect(ui.colour).toBe(true);
    ui.emit({ kind: "ok", text: "ready" });
    expect(out.text()).toBe("      \u001b[32m✓\u001b[0m ready\n");
  });

  it("picks plain on a pipe and prints words with no colour and no banner", () => {
    const out = stream(false);
    const ui = createOutput({ stdout: out, env: { ...UTF8, FORCE_COLOR: undefined } });
    expect(ui.mode).toBe("plain");
    ui.banner("1.0.0");
    ui.emit({ kind: "ok", text: "ready" });
    expect(out.text()).toBe("      ok ready\n");
  });

  it("picks json with --json and prints one object per line, no banner", () => {
    const out = stream(true, 100);
    const ui = createOutput({ stdout: out, env: UTF8, json: true });
    ui.banner("1.0.0");
    ui.emit({ kind: "step", index: 1, total: 2, title: "Browser" });
    ui.emit({ kind: "fail", text: "none" });
    const lines = out.text().trimEnd().split("\n");
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      { event: "step", index: 1, total: 2, title: "Browser" },
      { event: "fail", text: "none" },
    ]);
  });

  it("renders the tty layout with FORCE_COLOR on a pipe, and NO_COLOR strips its colour", () => {
    const forced = stream(false);
    createOutput({ stdout: forced, env: { ...UTF8, FORCE_COLOR: "1" } }).emit({
      kind: "warn",
      text: "x",
    });
    expect(forced.text()).toBe("      \u001b[33m⚠\u001b[0m x\n");

    const noColour = stream(true, 80);
    createOutput({ stdout: noColour, env: { ...UTF8, NO_COLOR: "1" } }).emit({
      kind: "warn",
      text: "x",
    });
    expect(noColour.text()).toBe("      ⚠ x\n");
  });

  it("prints the banner in tty mode, and the version line alone when narrow", () => {
    const wide = stream(true, 120);
    createOutput({ stdout: wide, env: { ...UTF8, NO_COLOR: "" } }).banner("2.0.0");
    const lines = wide.text().trimEnd().split("\n");
    expect(lines.slice(0, BANNER_ART.length)).toEqual(BANNER_ART);
    expect(lines[BANNER_ART.length]).toBe("browxai 2.0.0");
    expect(lines).toHaveLength(BANNER_ART.length + 2);

    const narrow = stream(true, 40);
    createOutput({ stdout: narrow, env: { ...UTF8, NO_COLOR: "" } }).banner("2.0.0");
    expect(narrow.text()).toBe("browxai 2.0.0\n");
  });

  it("prints detail lines only with --verbose", () => {
    const quiet = stream(false);
    createOutput({ stdout: quiet, env: {} }).emit({ kind: "detail", text: "path" });
    expect(quiet.text()).toBe("");

    const loud = stream(false);
    const ui = createOutput({ stdout: loud, env: {}, verbose: true });
    expect(ui.verbose).toBe(true);
    ui.emit({ kind: "detail", text: "path" });
    expect(loud.text()).toBe("        path\n");
  });

  it("shows HOME as ~", () => {
    const out = stream(false);
    createOutput({ stdout: out, env: { HOME: "/home/ana" } }).emit({
      kind: "note",
      text: "linked /home/ana/.local/bin/browxai",
    });
    expect(out.text()).toBe("      linked ~/.local/bin/browxai\n");
  });

  it("writes one chunk per event", () => {
    const chunks: string[] = [];
    const ui = createOutput({
      stdout: { isTTY: true, columns: 30, write: (c: string) => chunks.push(c) },
      env: UTF8,
    });
    ui.emit({ kind: "ok", text: "a fairly long line that has to wrap at thirty" });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.split("\n").length).toBeGreaterThan(2);
  });
});

describe("createOutput: language", () => {
  const EVENTS: UiEvent[] = [
    { kind: "step", index: 3, total: 6, title: "Browser" },
    { kind: "ok", text: "done" },
    { kind: "warn", text: "Chrome isn't installed", next: "install Chrome, then press Enter" },
    { kind: "fail", text: "none" },
  ];

  /** Everything the layer prints for the banner and EVENTS, per renderer. */
  function bytes(lang: "en" | "es" | undefined, tty: boolean, env: Env): string {
    const out = stream(tty, 80);
    const ui = createOutput({ stdout: out, env, ...(lang ? { lang } : {}) });
    ui.banner("1.2.3");
    for (const e of EVENTS) ui.emit(e);
    return out.text();
  }

  const ENVS: Record<string, readonly [boolean, Env]> = {
    "tty, colour": [true, UTF8],
    "tty, word marks": [true, { LANG: "C", TERM: "xterm", NO_COLOR: "1" }],
    plain: [false, {}],
  };

  it.each(Object.keys(ENVS))("English output is byte for byte the S2 output (%s)", (name) => {
    const [tty, env] = ENVS[name]!;
    expect(bytes("en", tty, env)).toBe(bytes(undefined, tty, env));
  });

  it("English keeps the S2 words and tagline exactly", () => {
    expect(TAGLINE).toBe("Drives web pages and native apps for AI agents.");
    expect(bytes("en", false, {})).toBe(
      [
        "[3/6] Browser",
        "      ok done",
        "      warn Chrome isn't installed; next: install Chrome, then press Enter",
        "      fail none",
        "",
      ].join("\n"),
    );
    const wordMarks = bytes("en", true, { LANG: "C", TERM: "xterm", NO_COLOR: "1" });
    expect(wordMarks).toContain(`browxai 1.2.3\n${TAGLINE}\n`);
    expect(wordMarks).toContain("      warn Chrome isn't installed\n        next: install Chrome");
  });

  it("Spanish swaps only the layer's own words and the tagline", () => {
    expect(bytes("es", false, {})).toBe(
      [
        "[3/6] Browser",
        "      ok done",
        "      aviso Chrome isn't installed; luego: install Chrome, then press Enter",
        "      error none",
        "",
      ].join("\n"),
    );
    const tty = bytes("es", true, { LANG: "C", TERM: "xterm", NO_COLOR: "1" });
    expect(tty).toContain(`browxai 1.2.3\n${ES["ui.banner.tagline"]}\n`);
    expect(tty).toContain("      aviso Chrome isn't installed\n        luego: install Chrome");
  });

  it("keeps JSON free of words in every language", () => {
    const en = stream(false);
    const es = stream(false);
    createOutput({ stdout: en, env: {}, json: true, lang: "en" }).emit(EVENTS[2]!);
    createOutput({ stdout: es, env: {}, json: true, lang: "es" }).emit(EVENTS[2]!);
    expect(es.text()).toBe(en.text());
  });

  it("reports the language it speaks", () => {
    expect(createOutput({ stdout: stream(false), env: {} }).lang).toBe("en");
    expect(createOutput({ stdout: stream(false), env: {}, lang: "es" }).lang).toBe("es");
  });
});
