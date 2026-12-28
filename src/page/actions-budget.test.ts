import { afterEach, describe, expect, it, vi } from "vitest";
import { innerBudget } from "./actions-budget.js";

describe("innerBudget", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ends before the deadline and shrinks as time passes", () => {
    vi.useFakeTimers();
    const left = innerBudget(5_000);
    expect(left()).toBe(4_750);
    vi.advanceTimersByTime(1_000);
    expect(left()).toBe(3_750);
    vi.advanceTimersByTime(10_000);
    expect(left()).toBe(1);
  });

  it("keeps most of a small deadline", () => {
    vi.useFakeTimers();
    expect(innerBudget(100)()).toBe(90);
    expect(innerBudget(1)()).toBe(1);
  });
});
