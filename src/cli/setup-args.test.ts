import { describe, expect, it } from "vitest";
import { parseSetupArgs, SETUP_USAGE } from "./setup-args.js";

describe("parseSetupArgs", () => {
  it("parses empty args to defaults", () => {
    expect(parseSetupArgs([])).toEqual({ yes: false, json: false, verbose: false });
  });

  it("parses all supported flags in both space and equals forms", () => {
    expect(
      parseSetupArgs([
        "--yes",
        "--json",
        "--verbose",
        "--lang",
        "es",
        "--device",
        "server",
        "--clients",
        "cursor,codex",
      ]),
    ).toEqual({
      yes: true,
      json: true,
      verbose: true,
      lang: "es",
      device: "server",
      clients: ["cursor", "codex"],
    });

    expect(parseSetupArgs(["--lang=en", "--device=personal", "--clients=none"])).toEqual({
      yes: false,
      json: false,
      verbose: false,
      lang: "en",
      device: "personal",
      clients: "none",
    });
  });

  it("deduplicates repeated valid client ids", () => {
    expect(parseSetupArgs(["--clients=cursor,cursor,claude-code"])?.clients).toEqual([
      "cursor",
      "claude-code",
    ]);
  });

  it("rejects unknown, duplicate, or malformed flags", () => {
    expect(parseSetupArgs(["--unknown"])).toBeNull();
    expect(parseSetupArgs(["--yes", "--yes"])).toBeNull();
    expect(parseSetupArgs(["--json", "--json"])).toBeNull();
    expect(parseSetupArgs(["--verbose", "--verbose"])).toBeNull();
    expect(parseSetupArgs(["--lang"])).toBeNull();
    expect(parseSetupArgs(["--lang="])).toBeNull();
    expect(parseSetupArgs(["--lang", "--yes"])).toBeNull();
    expect(parseSetupArgs(["--device", "tablet"])).toBeNull();
    expect(parseSetupArgs(["--device="])).toBeNull();
    expect(parseSetupArgs(["--clients", "unknown-tool"])).toBeNull();
    expect(parseSetupArgs(["--clients="])).toBeNull();
    expect(parseSetupArgs(["positional"])).toBeNull();
  });

  it("documents every supported flag in SETUP_USAGE", () => {
    for (const flag of ["--yes", "--device", "--clients", "--lang", "--verbose", "--json"]) {
      expect(SETUP_USAGE).toContain(flag);
    }
  });
});
