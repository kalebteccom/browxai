import { describe, expect, it } from "vitest";
import { trimTrailingDots } from "./trailing-dots.js";

describe("trimTrailingDots", () => {
  it("drops only the trailing run", () => {
    expect(trimTrailingDots("a.example..")).toBe("a.example");
    expect(trimTrailingDots("a..b")).toBe("a..b");
    expect(trimTrailingDots("...")).toBe("");
  });

  it("stays linear on a long inner run of dots", () => {
    const name = `a${".".repeat(200_000)}b`;
    const start = performance.now();
    expect(trimTrailingDots(name)).toBe(name);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
