import { describe, expect, it } from "vitest";
import { trimFilenameEdges } from "./filename-edges.js";

describe("trimFilenameEdges", () => {
  it("trims both ends and keeps the inside", () => {
    expect(trimFilenameEdges(" ._a._b_. ")).toBe("a._b");
    expect(trimFilenameEdges("._ ")).toBe("");
  });

  it("stays linear on a long inner run", () => {
    const name = `a${"._".repeat(100_000)}b`;
    const start = performance.now();
    expect(trimFilenameEdges(name)).toBe(name);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
