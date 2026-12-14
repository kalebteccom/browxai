// `BrowxBridge.completeDetected` ends a pending human wait without a person's
// answer (RFC 0029 sign-in detection). The bridge refuses every wait but an
// `acknowledge`; this scan pins who may ask it at all. A new caller (a confirm
// hook, a policy, a plugin seam) fails here before it ships. It is a regex scan
// of `src/`, not a sandbox: the unit tests in src/helper/bridge-detection.test.ts
// pin the refusal itself.

import { describe, it, expect } from "vitest";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { readCachedFile, walkCachedTsSources } from "./_source-cache.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
const SRC = walkCachedTsSources(join(ROOT, "src")).filter((p) => !p.endsWith(".test.ts"));
const rel = (p: string): string => relative(ROOT, p).split("\\").join("/");
const holding = (re: RegExp): string[] =>
  SRC.filter((p) => re.test(readCachedFile(p)))
    .map(rel)
    .sort();

describe("detected completion", () => {
  it("is asked for only by await_human", () => {
    // `endWhenDetected` in await_human's `until` module is the one caller, and
    // only the await_human handler runs it.
    expect(holding(/\.completeDetected\s*\(/)).toEqual(["src/tools/await-human-until.ts"]);
    expect(holding(/(?<!function )\bendWhenDetected\s*\(/)).toEqual([
      "src/tools/batch-human-tools.ts",
    ]);
  });

  it("is defined only on the bridge, over the detection desk", () => {
    expect(holding(/^\s+completeDetected\s*\(/m)).toEqual(["src/helper/bridge.ts"]);
    expect(holding(/new DetectionDesk\(/)).toEqual(["src/helper/bridge.ts"]);
  });

  it("withdraws an operator request with outcome detected from the operator channel only", () => {
    expect(holding(/["']detected["']\s*,\s*["']browxai["']/)).toEqual([
      "src/helper/operator-channel.ts",
    ]);
  });
});
