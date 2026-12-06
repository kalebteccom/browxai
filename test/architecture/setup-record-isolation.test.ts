// The shared setup record (RFC 0024 section 2.4) is read and written by the CLI
// wizard and Browxai.app only. No daemon code and no tool reads or writes it, so
// a forged record can change what a wizard shows and nothing the server enforces.
// This scan fails when a module outside src/setup/ names the file, or when the
// server side of the tree imports the setup modules. It is a regex scan of src/,
// so it catches a regression in this repository and is not a sandbox.

import { describe, expect, it } from "vitest";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { readCachedFile, walkCachedTsSources } from "./_source-cache.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = walkCachedTsSources(join(ROOT, "src"));
const rel = (p: string): string => relative(ROOT, p).split("\\").join("/");
const holding = (re: RegExp): string[] =>
  SRC.filter((p) => re.test(readCachedFile(p)))
    .map(rel)
    .filter((f) => !f.endsWith(".test.ts"));

describe("setup record isolation", () => {
  it("is named only under src/setup/", () => {
    expect(holding(/setup-record\.json/).filter((f) => !f.startsWith("src/setup/"))).toEqual([]);
  });

  it("names the file in the setup module, so the scan above has something to find", () => {
    expect(holding(/setup-record\.json/)).toContain("src/setup/setup-record-schema.ts");
  });

  it("is imported by no server, tool, session, engine or page module", () => {
    const importers = holding(/from\s+["'][./]*(?:\.\.\/)*setup\/[^"']+["']/).filter(
      (f) => !f.startsWith("src/setup/") && !f.startsWith("src/cli/") && f !== "src/cli.ts",
    );
    expect(importers).toEqual([]);
  });
});
