import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DOCTOR_USAGE, parseDoctorArgs, runDoctor } from "./doctor.js";

let out = "";
let err = "";

beforeEach(() => {
  out = "";
  err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
});

afterEach(() => vi.restoreAllMocks());

describe("browxai doctor arguments", () => {
  it.each([
    ["a flag with a typo", ["--verbos"]],
    ["a bare word", ["verbose"]],
    ["a short flag", ["-v"]],
    ["an extra argument after --verbose", ["--verbose", "extra"]],
    ["an unknown flag before --verbose", ["--jsno", "--verbose"]],
    ["--json twice", ["--json", "--json"]],
    ["--verbose=1", ["--verbose=1"]],
    ["--fix with --json", ["--fix", "--json"]],
    ["--fix code with --json", ["--fix", "command.not-on-path", "--json"]],
    ["--fix twice", ["--fix", "--fix"]],
    ["empty --fix=", ["--fix="]],
    ["bare --lang", ["--lang"]],
    ["empty --lang=", ["--lang="]],
    ["--lang followed by flag", ["--lang", "--json"]],
    ["--lang twice", ["--lang", "es", "--lang", "en"]],
  ])("prints usage and exits 2 for %s, running no check", async (_name, args) => {
    expect(await runDoctor(args)).toBe(2);
    expect(err).toBe(DOCTOR_USAGE);
    expect(err).toContain("usage: browxai doctor [--verbose] [--json]");
    expect(err).toContain("explicit --fix <code> counts as consent");
    expect(err).toContain("explicit interactive confirmation");
    expect(out).toBe("");
  });

  it("parses valid combinations of --verbose, --json, --fix, and --lang", () => {
    expect(parseDoctorArgs([])).toEqual({ verbose: false, json: false, fix: false });
    expect(parseDoctorArgs(["--verbose", "--json"])).toEqual({
      verbose: true,
      json: true,
      fix: false,
    });
    expect(parseDoctorArgs(["--fix"])).toEqual({ verbose: false, json: false, fix: true });
    expect(parseDoctorArgs(["--fix", "command.not-on-path", "--verbose"])).toEqual({
      verbose: true,
      json: false,
      fix: true,
      fixCode: "command.not-on-path",
    });
    expect(parseDoctorArgs(["--fix=service.not-running"])).toEqual({
      verbose: false,
      json: false,
      fix: true,
      fixCode: "service.not-running",
    });
    expect(parseDoctorArgs(["--lang", "es", "--json"])).toEqual({
      verbose: false,
      json: true,
      fix: false,
      lang: "es",
    });
    expect(parseDoctorArgs(["--lang=es_ES", "--fix"])).toEqual({
      verbose: false,
      json: false,
      fix: true,
      lang: "es_ES",
    });
  });
});
