import { describe, expect, it } from "vitest";
import {
  decideColor,
  decideGlyphs,
  decideMode,
  homeFrom,
  MAX_WIDTH,
  outputWidth,
  type Env,
  type TerminalFacts,
} from "./terminal.js";

const tty = (env: Env = {}, columns?: number): TerminalFacts => ({
  env,
  stdoutIsTTY: true,
  columns,
});
const pipe = (env: Env = {}): TerminalFacts => ({ env, stdoutIsTTY: false });

describe("decideMode", () => {
  it("--json wins on a terminal and on a pipe", () => {
    expect(decideMode(true, tty())).toBe("json");
    expect(decideMode(true, pipe({ FORCE_COLOR: "1" }))).toBe("json");
  });

  it("a terminal gets tty and a pipe gets plain", () => {
    expect(decideMode(false, tty({ TERM: "xterm-256color" }))).toBe("tty");
    expect(decideMode(false, pipe({ TERM: "xterm-256color" }))).toBe("plain");
  });

  it("TERM=dumb gets plain even on a terminal", () => {
    expect(decideMode(false, tty({ TERM: "dumb" }))).toBe("plain");
  });

  it("FORCE_COLOR selects tty on a pipe and on a dumb terminal", () => {
    expect(decideMode(false, pipe({ FORCE_COLOR: "1" }))).toBe("tty");
    expect(decideMode(false, tty({ TERM: "dumb", FORCE_COLOR: "3" }))).toBe("tty");
  });

  it("FORCE_COLOR=0 or false does not select tty on a pipe", () => {
    expect(decideMode(false, pipe({ FORCE_COLOR: "0" }))).toBe("plain");
    expect(decideMode(false, pipe({ FORCE_COLOR: "false" }))).toBe("plain");
  });

  it("NO_COLOR beats FORCE_COLOR on a pipe", () => {
    expect(decideMode(false, pipe({ FORCE_COLOR: "1", NO_COLOR: "1" }))).toBe("plain");
  });
});

describe("decideColor", () => {
  it("is on in tty mode with nothing set", () => {
    expect(decideColor("tty", {})).toBe(true);
  });

  it("is off in plain and json mode whatever the environment says", () => {
    expect(decideColor("plain", { FORCE_COLOR: "1" })).toBe(false);
    expect(decideColor("json", { FORCE_COLOR: "1" })).toBe(false);
  });

  it.each(["1", "true", "", "0"])("NO_COLOR=%j turns it off", (value) => {
    expect(decideColor("tty", { NO_COLOR: value })).toBe(false);
    expect(decideColor("tty", { NO_COLOR: value, FORCE_COLOR: "1" })).toBe(false);
  });

  it("FORCE_COLOR=0 or false turns it off on a terminal", () => {
    expect(decideColor("tty", { FORCE_COLOR: "0" })).toBe(false);
    expect(decideColor("tty", { FORCE_COLOR: " FALSE " })).toBe(false);
  });

  it("FORCE_COLOR with any other value keeps it on", () => {
    expect(decideColor("tty", { FORCE_COLOR: "1" })).toBe(true);
    expect(decideColor("tty", { FORCE_COLOR: "" })).toBe(true);
  });
});

describe("decideGlyphs", () => {
  it("draws glyphs on a UTF-8 terminal", () => {
    expect(decideGlyphs("tty", { LANG: "en_US.UTF-8" })).toBe(true);
    expect(decideGlyphs("tty", { LANG: "es_ES.utf8" })).toBe(true);
  });

  it("uses words when the charset is not UTF-8 or the locale is unset", () => {
    expect(decideGlyphs("tty", { LANG: "en_US.ISO8859-1" })).toBe(false);
    expect(decideGlyphs("tty", { LANG: "C" })).toBe(false);
    expect(decideGlyphs("tty", {})).toBe(false);
  });

  it("reads LC_ALL, then LC_CTYPE, then LANG, skipping empty values", () => {
    expect(decideGlyphs("tty", { LC_ALL: "C", LANG: "en_US.UTF-8" })).toBe(false);
    expect(decideGlyphs("tty", { LC_ALL: "", LC_CTYPE: "UTF-8", LANG: "C" })).toBe(true);
    expect(decideGlyphs("tty", { LC_ALL: "", LC_CTYPE: "", LANG: "en_GB.UTF-8" })).toBe(true);
  });

  it("never draws glyphs outside tty mode", () => {
    expect(decideGlyphs("plain", { LANG: "en_US.UTF-8" })).toBe(false);
    expect(decideGlyphs("json", { LANG: "en_US.UTF-8" })).toBe(false);
  });
});

describe("outputWidth", () => {
  it("follows a narrow terminal", () => {
    expect(outputWidth(tty({}, 42))).toBe(42);
  });

  it("caps a wide terminal at 80", () => {
    expect(outputWidth(tty({}, 200))).toBe(MAX_WIDTH);
    expect(MAX_WIDTH).toBe(80);
  });

  it("uses 80 when the width is unknown or nonsense", () => {
    expect(outputWidth(pipe())).toBe(80);
    expect(outputWidth(tty({}, 0))).toBe(80);
    expect(outputWidth(tty({}, Number.NaN))).toBe(80);
  });
});

describe("homeFrom", () => {
  it("prefers HOME, then USERPROFILE", () => {
    expect(homeFrom({ HOME: "/Users/ana", USERPROFILE: "C:\\Users\\ana" })).toBe("/Users/ana");
    expect(homeFrom({ USERPROFILE: "C:\\Users\\ana" })).toBe("C:\\Users\\ana");
  });

  it("ignores an unset, empty or root home", () => {
    expect(homeFrom({})).toBeUndefined();
    expect(homeFrom({ HOME: "" })).toBeUndefined();
    expect(homeFrom({ HOME: "/" })).toBeUndefined();
  });
});
