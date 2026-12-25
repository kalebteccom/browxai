import { describe, it, expect } from "vitest";
import {
  assertValidProfileName,
  invalidNameRefusal,
  isValidProfileName,
  MAX_PROFILE_NAME_LENGTH,
} from "./profile-name.js";

describe("isValidProfileName", () => {
  it("accepts plain names", () => {
    for (const ok of [
      "work",
      "job-search_2.0",
      "A",
      "9lives",
      "a.b",
      "console",
      "nullify",
      "com10",
      "lpt0",
      "x".repeat(128),
    ]) {
      expect(isValidProfileName(ok)).toBe(true);
    }
  });

  it("rejects names that are not one plain directory name", () => {
    const badAlways = [
      "",
      ".",
      "..",
      "../x",
      "a/../b",
      "a/b",
      "a\\b",
      "..\\x",
      "/etc",
      "/tmp/x",
      "C:\\Users\\x",
      "a..b",
      ".hidden",
      "-flag",
      "_x",
      "a\0b",
      "a\nb",
      "a b",
      "report ",
      "x".repeat(MAX_PROFILE_NAME_LENGTH + 1),
      "x".repeat(10_000),
    ];
    for (const name of badAlways) {
      expect(isValidProfileName(name, "linux"), JSON.stringify(name)).toBe(false);
      expect(isValidProfileName(name, "win32"), JSON.stringify(name)).toBe(false);
    }

    const badWin32 = [
      "con",
      "CON",
      "prn",
      "aux",
      "nul",
      "NUL.txt",
      "com1",
      "COM9.log",
      "lpt1",
      "lpt9.json",
      "report.",
      "a.",
    ];
    for (const name of badWin32) {
      expect(isValidProfileName(name, "win32"), `win32:${name}`).toBe(false);
      expect(isValidProfileName(name, "linux"), `linux:${name}`).toBe(true);
      expect(isValidProfileName(name, "darwin"), `darwin:${name}`).toBe(true);
    }
  });
});

describe("assertValidProfileName", () => {
  it("throws a named refusal that says how to fix the name", () => {
    expect(() => assertValidProfileName("profile", "../x")).toThrow(
      /^invalid-name: profile "\.\.\/x"/,
    );
    expect(() => assertValidProfileName("profile", "../x")).toThrow(/no path separators/);
    expect(() => assertValidProfileName("profile", "work")).not.toThrow();
  });

  it("quotes a NUL byte and cuts a very long name short in the message", () => {
    expect(invalidNameRefusal("profile", "a\0b")).toContain('"a\\u0000b"');
    const msg = invalidNameRefusal("session id", "y".repeat(10_000));
    expect(msg.length).toBeLessThan(400);
    expect(msg).toMatch(/^invalid-name: session id "y{64}…"/);
  });
});
