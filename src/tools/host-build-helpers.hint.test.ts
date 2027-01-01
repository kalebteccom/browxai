import type { Frame } from "playwright-core";
import { describe, expect, it } from "vitest";
import { bindRefFrame } from "../page/ref-frames.js";
import { RefRegistry } from "../page/refs.js";
import { hintFromTarget } from "./host-build-helpers.js";

type Entry = Parameters<typeof hintFromTarget>[0];

describe("hintFromTarget", () => {
  const refs = new RefRegistry();
  const entry = { refs } as unknown as Entry;

  it("marks a ref inside an iframe", () => {
    const ref = refs.forKey("pay", { role: "button", name: "Pay", frameId: "f1" });
    bindRefFrame(refs, ref, {} as Frame);
    expect(hintFromTarget(entry, { ref })).toMatchObject({ lostScope: "frame" });
  });

  it("marks a selector scoped by contextRef, and not a bare one", () => {
    expect(hintFromTarget(entry, { selector: "#go", contextRef: "e1" })).toEqual({
      selectorHint: "#go",
      lostScope: "context",
    });
    expect(hintFromTarget(entry, { selector: "#go" })).toEqual({ selectorHint: "#go" });
  });

  it("escapes quotes in names and test ids", () => {
    const name = refs.forKey("q", { role: "button", name: 'Say "hi"' });
    expect(hintFromTarget(entry, { ref: name })?.selectorHint).toBe(
      'role=button[name="Say \\"hi\\""]',
    );
    const id = refs.forKey("t", { role: "button", testId: 'a"b' });
    expect(hintFromTarget(entry, { ref: id })?.selectorHint).toBe('[data-testid="a\\"b"]');
  });
});
