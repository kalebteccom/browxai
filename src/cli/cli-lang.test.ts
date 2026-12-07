import { describe, expect, it, vi } from "vitest";
import { resolveCliLang } from "./cli-lang.js";
import type { SetupRecordRead } from "../setup/setup-record-file.js";

const AT = "2026-12-06T10:05:40Z";

/** A reader that returns a valid record holding `language`. */
const withLanguage = (value: "en" | "es") => (): SetupRecordRead => ({
  state: "ok",
  record: { version: 1, language: { value, by: "app", at: AT } },
});

describe("resolveCliLang", () => {
  it("lets the flag decide without reading the record", () => {
    const read = vi.fn(withLanguage("en"));
    expect(resolveCliLang({ flag: "es", env: {}, readRecord: read })).toEqual({
      lang: "es",
      source: "flag",
    });
    expect(read).not.toHaveBeenCalled();
  });

  it("uses the record's language over the locale variables", () => {
    const env = { LANG: "en_US.UTF-8" };
    expect(resolveCliLang({ env, readRecord: withLanguage("es") })).toEqual({
      lang: "es",
      source: "record",
    });
  });

  it("falls to the locale when the record holds no language", () => {
    const read = (): SetupRecordRead => ({ state: "ok", record: { version: 1 } });
    expect(resolveCliLang({ env: { LANG: "es_ES" }, readRecord: read }).source).toBe("LANG");
  });

  it("treats an absent or ignored record as no record", () => {
    const absent = (): SetupRecordRead => ({ state: "absent" });
    const ignored = (): SetupRecordRead => ({ state: "ignored", reason: "invalid", detail: "x" });
    for (const read of [absent, ignored])
      expect(resolveCliLang({ env: { LC_ALL: "es_MX" }, readRecord: read })).toEqual({
        lang: "es",
        source: "LC_ALL",
      });
  });

  it("never throws when the reader does, and falls back to English", () => {
    const boom = (): SetupRecordRead => {
      throw new Error("EACCES");
    };
    expect(resolveCliLang({ env: {}, readRecord: boom })).toEqual({
      lang: "en",
      source: "default",
    });
  });
});
