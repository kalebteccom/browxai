import { describe, expect, it } from "vitest";
import { Recorder } from "../page/recording.js";
import { flowFromRecordedTrace } from "./recorder-bridge.js";
import { resolveTemplate } from "./interpolation.js";

describe("flowFromRecordedTrace", () => {
  it("bridges a Recorder trace with actions and reads into a validated FlowDocument", () => {
    const r = new Recorder();
    r.start("mail-check");
    r.record({ type: "navigate", url: "https://mail.example.com" }, "https://mail.example.com");
    r.recordRead({ type: "find", query: "reply button" }, "https://mail.example.com", {
      selectorHint: 'role=button[name="Reply"]',
      stability: "medium",
    });
    r.recordRead(
      {
        type: "extract",
        schema: { type: "object", properties: { sender: { type: "string" } } },
      },
      "https://mail.example.com",
    );
    r.record({ type: "fill", ref: "e2", value: "Thanks!" }, "https://mail.example.com", {
      selectorHint: '[data-testid="reply-body"]',
      stability: "high",
    });
    r.record({ type: "click", ref: "e3" }, "https://mail.example.com", {
      selectorHint: "role=button",
      stability: "low",
    });

    const snap = r.inspect();
    expect(snap).not.toBeNull();
    const bridged = flowFromRecordedTrace(snap!.name, snap!.steps, { strict: true });

    expect(bridged.warnings).toEqual([]);
    expect(bridged.flow.name).toBe("mail-check");
    expect(bridged.flow.steps).toHaveLength(5);
    expect(bridged.flow.locators.reply_body!.stability).toBe("high");
    expect(bridged.flow.locators.reply_body!.durability).toBe("snapshot-only");
    expect(bridged.flow.locators.click_5!.stability).toBe("low");
    expect(bridged.flow.locators.click_5!.onMiss).toBe("refuse");
    // Strict report flags the low-stability locator while still returning the normalized flow.
    expect(bridged.stability.ok).toBe(false);
    expect(bridged.stability.summary).toEqual({
      total: 3,
      high: 1,
      medium: 1,
      low: 1,
      unverifiedDurability: 3,
    });
  });

  it("hoists recorded literals containing template braces into default inputs cleanly", () => {
    const r = new Recorder();
    r.start("template-editor");
    r.record(
      { type: "fill", ref: "e1", value: "Hello {{ user_name }}!" },
      "https://cms.example.com",
      {
        selectorHint: '[data-testid="tpl-input"]',
        stability: "high",
      },
    );

    const snap = r.inspect()!;
    const bridged = flowFromRecordedTrace(snap.name, snap.steps);
    expect(bridged.warnings).toHaveLength(1);
    expect(bridged.flow.inputs.literal_1).toEqual({
      type: "string",
      default: "Hello {{ user_name }}!",
      description: "Recorded literal from fill-1.value",
    });
    const step = bridged.flow.steps[0]!;
    expect("action" in step && step.action === "fill" ? step.value : "").toBe("{{ literal_1 }}");
    expect(
      resolveTemplate("{{ literal_1 }}", {
        literal_1: bridged.flow.inputs.literal_1!.default!,
      }),
    ).toBe("Hello {{ user_name }}!");
  });

  it("skips targeted actions without selectorHint with a warning instead of failing", () => {
    const r = new Recorder();
    r.start("missing-hint");
    r.record({ type: "click", ref: "e1" }, "https://example.com");
    const snap = r.inspect()!;
    const bridged = flowFromRecordedTrace(snap.name, snap.steps);
    expect(bridged.flow.steps).toEqual([]);
    expect(bridged.warnings).toHaveLength(1);
    expect(bridged.warnings[0]).toContain("without selectorHint");
  });

  it("prefixes denied locator names and separates colliding names with different selectors", () => {
    const r = new Recorder();
    r.start("collision-test");
    r.record({ type: "click", ref: "e1" }, "https://example.com", {
      selectorHint: '[data-testid="constructor"]',
      stability: "high",
    });
    r.record({ type: "click", ref: "e2" }, "https://example.com", {
      selectorHint: '[data-testid="submit"]',
      stability: "high",
    });
    r.record({ type: "click", ref: "e3" }, "https://example.com", {
      selectorHint: '[data-cy="submit"]',
      stability: "high",
    });
    const snap = r.inspect()!;
    const bridged = flowFromRecordedTrace(snap.name, snap.steps);
    expect(Object.keys(bridged.flow.locators)).toEqual(["loc_constructor", "submit", "submit_2"]);
    expect(bridged.flow.locators.submit?.selector).toBe('[data-testid="submit"]');
    expect(bridged.flow.locators.submit_2?.selector).toBe('[data-cy="submit"]');
    expect(bridged.flow.steps[2]?.target).toBe("$submit_2");
  });

  it("gives two hints that slug to one name their own locators", () => {
    const r = new Recorder();
    r.start("collide");
    for (const selectorHint of ['role=button[name="Save"]', 'role=button[name="Save!"]']) {
      r.record({ type: "click", ref: "e1" }, "https://a.example.com", { selectorHint });
    }
    const { flow } = flowFromRecordedTrace("collide", r.inspect()!.steps);
    expect(flow.steps.map((s) => s.target)).toEqual(["$button_save", "$button_save_2"]);
    expect(flow.locators.button_save_2!.selector).toBe('role=button[name="Save!"]');
  });

  it("keeps a substring chooseOption in the draft and the bridged flow", () => {
    const r = new Recorder();
    r.start("pick");
    r.record({ type: "chooseOption", ref: "e1", value: "Eng", exact: false }, "https://a.example", {
      selectorHint: '[data-testid="dept"]',
    });
    const steps = r.inspect()!.steps;
    expect(flowFromRecordedTrace("pick", steps).flow.steps[0]).toMatchObject({ exact: false });
    expect(r.end().yaml).toContain("    exact: false");
  });

  it.each([[["Portland, OR"]], [[""]], [[" padded "]]])(
    "keeps the select values %j through the draft and the bridged flow",
    (values) => {
      const r = new Recorder();
      r.start("pick");
      r.record(
        { type: "select", ref: "e1", value: values.join(", "), values },
        "https://a.example",
        { selectorHint: '[data-testid="city"]' },
      );
      const steps = r.inspect()!.steps;
      expect(flowFromRecordedTrace("pick", steps).flow.steps[0]).toMatchObject({ values });
      expect(r.end().yaml).toContain(`    values: ${JSON.stringify(values)}`);
    },
  );

  it("skips a step whose target was inside a contextRef", () => {
    const r = new Recorder();
    r.start("scoped");
    r.record({ type: "click", selector: "role=button" }, "https://a.example", {
      selectorHint: "role=button",
      lostScope: "context",
    });
    const bridged = flowFromRecordedTrace("scoped", r.inspect()!.steps);
    expect(bridged.flow.steps).toEqual([]);
    expect(bridged.flow.locators).toEqual({});
    expect(bridged.warnings[0]).toContain("contextRef");
  });
});
