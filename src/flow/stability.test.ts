import { describe, expect, it } from "vitest";
import {
  classifySelectorStability,
  defaultMissPolicy,
  evaluateLocatorContract,
  evaluateLocatorMatch,
  normalizeFlowLocator,
} from "./stability.js";

describe("classifySelectorStability", () => {
  it("classifies tier-1 data-* attributes as high", () => {
    expect(classifySelectorStability('[data-testid="submit-btn"]')).toBe("high");
    expect(classifySelectorStability("[data-cy='login-form']")).toBe("high");
  });

  it("classifies role+name selectors as medium", () => {
    expect(classifySelectorStability('role=button[name="Reply"]')).toBe("medium");
    expect(classifySelectorStability("role=textbox[name='Message Body']")).toBe("medium");
  });

  it("classifies role-only, positional, and raw CSS selectors as low", () => {
    expect(classifySelectorStability("role=button")).toBe("low");
    expect(classifySelectorStability("div.card > button:nth-child(2)")).toBe("low");
    expect(classifySelectorStability("button >> nth=0")).toBe("low");
    expect(classifySelectorStability("#app .compose-btn")).toBe("low");
    expect(classifySelectorStability("")).toBe("low");
  });
});

describe("normalizeFlowLocator and defaultMissPolicy", () => {
  it("defaults bare string locators to snapshot-only durability", () => {
    const high = normalizeFlowLocator("submit", '[data-testid="submit"]');
    expect(high.stability).toBe("high");
    expect(high.inferredStability).toBe("high");
    expect(high.durability).toBe("snapshot-only");
    expect(high.onMiss).toBe("warn");
    expect(high.explicitOnMiss).toBe(false);

    const low = normalizeFlowLocator("any_btn", "role=button");
    expect(low.stability).toBe("low");
    expect(low.durability).toBe("snapshot-only");
    expect(low.onMiss).toBe("refuse");
  });

  it("refuses by default for verified-durable locators and respects explicit overrides", () => {
    expect(defaultMissPolicy("high", "verified-durable")).toBe("refuse");
    expect(defaultMissPolicy("medium", "snapshot-only")).toBe("warn");
    expect(defaultMissPolicy("low", "snapshot-only")).toBe("refuse");

    const overridden = normalizeFlowLocator("reply", {
      selector: "role=button",
      onMiss: "warn",
      fallback: '[data-testid="reply"]',
    });
    expect(overridden.onMiss).toBe("warn");
    expect(overridden.explicitOnMiss).toBe(true);
    expect(overridden.fallback).toBe('[data-testid="reply"]');
  });
});

describe("evaluateLocatorContract", () => {
  it("flags snapshot-only durability even when stability is high", () => {
    const locators = {
      submit: normalizeFlowLocator("submit", '[data-testid="submit"]'),
    };
    const report = evaluateLocatorContract(locators, { strict: true });
    expect(report.ok).toBe(true);
    expect(report.summary).toEqual({
      total: 1,
      high: 1,
      medium: 0,
      low: 0,
      unverifiedDurability: 1,
    });
    expect(report.diagnostics).toHaveLength(1);
    expect(report.diagnostics[0]!.code).toBe("unverified-durability");
    expect(report.diagnostics[0]!.severity).toBe("warning");
  });

  it("refuses low-stability locators in strict mode unless allowLowStability is set", () => {
    const locators = {
      fragile: normalizeFlowLocator("fragile", "role=button"),
    };
    const strictReport = evaluateLocatorContract(locators, { strict: true });
    expect(strictReport.ok).toBe(false);
    expect(
      strictReport.diagnostics.some(
        (d) => d.code === "low-stability-locator" && d.severity === "error",
      ),
    ).toBe(true);

    const allowedReport = evaluateLocatorContract(locators, {
      strict: true,
      allowLowStability: true,
    });
    expect(allowedReport.ok).toBe(true);
    expect(
      allowedReport.diagnostics.some(
        (d) => d.code === "low-stability-locator" && d.severity === "warning",
      ),
    ).toBe(true);
  });

  it("detects overstated stability declarations and fails them in strict mode", () => {
    const locators = {
      fake_high: normalizeFlowLocator("fake_high", {
        selector: "role=button",
        stability: "high",
        durability: "verified-durable",
      }),
    };
    const lenient = evaluateLocatorContract(locators, { strict: false });
    expect(lenient.ok).toBe(true);
    expect(lenient.diagnostics.some((d) => d.code === "stability-overstated")).toBe(true);

    const strict = evaluateLocatorContract(locators, { strict: true, allowLowStability: true });
    expect(strict.ok).toBe(false);
    expect(
      strict.diagnostics.some((d) => d.code === "stability-overstated" && d.severity === "error"),
    ).toBe(true);
  });
});

describe("evaluateLocatorMatch", () => {
  it("accepts an exact single match", () => {
    const loc = normalizeFlowLocator("reply", 'role=button[name="Reply"]');
    expect(evaluateLocatorMatch(loc, 1)).toEqual({ ok: true, matched: 1 });
  });

  it("applies onMiss policy on zero matches (refuse for low stability, warn for medium)", () => {
    const low = normalizeFlowLocator("btn", "role=button");
    const lowMiss = evaluateLocatorMatch(low, 0);
    expect(lowMiss.ok).toBe(false);
    if (!lowMiss.ok) {
      expect(lowMiss.code).toBe("locator-miss");
      expect(lowMiss.action).toBe("refuse");
      expect(lowMiss.stability).toBe("low");
    }

    const medium = normalizeFlowLocator("reply", 'role=button[name="Reply"]');
    const medMiss = evaluateLocatorMatch(medium, 0);
    expect(medMiss.ok).toBe(false);
    if (!medMiss.ok) {
      expect(medMiss.code).toBe("locator-miss");
      expect(medMiss.action).toBe("warn");
    }
  });

  it("always refuses ambiguous multi-matches regardless of stability", () => {
    const high = normalizeFlowLocator("item", {
      selector: '[data-testid="row-edit"]',
      durability: "verified-durable",
      onMiss: "warn",
    });
    const outcome = evaluateLocatorMatch(high, 3);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("locator-ambiguous");
      expect(outcome.action).toBe("refuse");
      expect(outcome.matchCount).toBe(3);
    }
  });
});
