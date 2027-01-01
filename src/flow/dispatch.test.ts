import { describe, expect, it } from "vitest";
import { failedBeforeDispatch } from "./dispatch.js";

const timeout = (op: string, ...log: string[]): string =>
  [
    `locator.${op}: Timeout 5000ms exceeded.`,
    "Call log:",
    "  - waiting for locator('#a')",
    ...log,
  ].join("\n");
const found = "    - locator resolved to <button>Go</button>";

describe("failedBeforeDispatch", () => {
  it.each([
    "click: the element is disabled, so it was not clicked.",
    "click: another element (<div>) covers the target, so it was not clicked. Close it.",
    timeout("click"),
    timeout("fill", found, "    - element is not enabled"),
    timeout("selectOption", found, "    - did not find some options"),
  ])("holds for %s", (message) => {
    expect(failedBeforeDispatch(message)).toBe(true);
  });

  it.each([
    timeout("click", found, "    - performing click action"),
    timeout("click", found),
    timeout("press", '    - locator resolved to <button aria-label="element is not enabled">'),
    "page.goto: Timeout 5000ms exceeded.",
    'anti-wedge timeout: "click" did not complete within 5000ms.',
    "A dialog was raised",
    [
      "locator.click: Timeout 5000ms exceeded.",
      "Call log:",
      "  - waiting for locator('[data-hint=\"element is not enabled\"]')",
      found,
    ].join("\n"),
  ])("does not hold for %s", (message) => {
    expect(failedBeforeDispatch(message)).toBe(false);
  });
});
