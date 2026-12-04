// Drift guard between the Rust helper protocol crate and TypeScript's
// `desktop-protocol.ts`: every golden frame under
// `helpers/desktop/crates/protocol/tests/golden/` must decode cleanly through
// `decodeResponse` and match the TypeScript wire contract.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DESKTOP_CODES } from "./desktop-errors.js";
import { decodeResponse, RPC_ERRORS } from "./desktop-protocol.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const GOLDEN_DIR = join(ROOT, "helpers", "desktop", "crates", "protocol", "tests", "golden");

describe("desktop protocol golden frames (Rust <-> TypeScript drift guard)", () => {
  const files = readdirSync(GOLDEN_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort();

  it("discovers golden frames in helpers/desktop/crates/protocol/tests/golden/", () => {
    expect(files.length).toBeGreaterThanOrEqual(8);
  });

  for (const file of files) {
    it(`decodes ${file} cleanly with decodeResponse`, () => {
      const raw = readFileSync(join(GOLDEN_DIR, file), "utf8");
      const oneLine = JSON.stringify(JSON.parse(raw));
      const frame = decodeResponse(oneLine);
      expect(frame.jsonrpc).toBe("2.0");
      expect(typeof frame.id).toBe("number");
      if (file.startsWith("refusal-")) {
        expect("error" in frame).toBe(true);
        if ("error" in frame) {
          expect(frame.error.code).toBe(RPC_ERRORS.refused);
          expect(typeof frame.error.data?.code).toBe("string");
        }
      } else {
        expect("result" in frame).toBe(true);
      }
    });
  }

  it("refusal-target-window-not-frontmost carries the window-lock code", () => {
    const raw = readFileSync(join(GOLDEN_DIR, "refusal-target-window-not-frontmost.json"), "utf8");
    const frame = decodeResponse(JSON.stringify(JSON.parse(raw)));
    expect("error" in frame).toBe(true);
    if ("error" in frame) {
      expect(frame.error.data?.code).toBe(DESKTOP_CODES.windowNotFrontmost);
      expect(frame.error.message.startsWith(`${DESKTOP_CODES.windowNotFrontmost}: `)).toBe(true);
    }
  });

  it("refusal-focus-moved carries numeric sent count in error.data", () => {
    const raw = readFileSync(join(GOLDEN_DIR, "refusal-focus-moved.json"), "utf8");
    const frame = decodeResponse(JSON.stringify(JSON.parse(raw)));
    expect("error" in frame).toBe(true);
    if ("error" in frame) {
      expect(frame.error.data?.code).toBe("desktop-focus-moved");
      expect(frame.error.data?.sent).toBe(32);
    }
  });
});
