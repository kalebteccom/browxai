import { describe, expect, it } from "vitest";
import { evaluateFlowAssert } from "./assert.js";
import { MAX_FLOW_STEPS, validateFlow } from "./schema.js";

describe("validateFlow - RFC 0006 worked example", () => {
  const gmailReplyFlow = {
    name: "gmail-reply",
    description: "Reply to a mail thread after guarding the subject",
    locators: {
      reply_button: {
        selector: 'role=button[name="Reply"]',
        durability: "verified-durable",
      },
      body_field: {
        selector: 'role=textbox[name="Message Body"]',
        durability: "verified-durable",
      },
      thread_subject: '[data-testid="thread-subject"]',
      send_button: '[data-testid="send-button"]',
    },
    inputs: {
      subject: { type: "string", required: true, description: "Thread subject to reply to" },
      body: { type: "string", required: true },
      replyAll: { type: "boolean", default: false },
    },
    outputs: {
      sent: { type: "boolean", from: "assert.send_confirmed" },
      recipients: { type: "array", from: "extract.recipient_list" },
    },
    steps: [
      {
        id: "open-1",
        action: "navigate",
        value: "https://mail.google.com/mail/u/0/#inbox",
      },
      {
        id: "guard-1",
        action: "assert",
        target: "$thread_subject",
        expect: { textIncludes: "{{ subject }}" },
        onFail: "abort",
      },
      {
        id: "recipient_list",
        read: "extract",
        schema: {
          type: "object",
          properties: {
            recipients: { type: "string", "x-browx-source": { selector: ".recipient" } },
          },
        },
      },
      {
        id: "click-reply",
        action: "click",
        target: "$reply_button",
      },
      {
        id: "fill-1",
        action: "fill",
        target: "$body_field",
        value: "{{ body }}",
      },
      {
        id: "click-send",
        action: "click",
        target: "$send_button",
      },
      {
        id: "send_confirmed",
        action: "assert",
        expect: {
          predicate: {
            kind: "contains",
            key: "element.displayText",
            value: "Message sent",
          },
        },
        onFail: "abort",
      },
    ],
  };

  it("accepts the RFC 0006 gmail-reply flow and reports locator durability summary", () => {
    const res = validateFlow(gmailReplyFlow, { strict: true });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.flow.name).toBe("gmail-reply");
      expect(res.stability.summary).toEqual({
        total: 4,
        high: 2,
        medium: 2,
        low: 0,
        unverifiedDurability: 2,
      });
    }
  });
});

describe("validateFlow - error cases", () => {
  it("refuses unresolved {{...}} input references at load time", () => {
    const res = validateFlow({
      name: "bad-template",
      locators: { box: '[data-testid="box"]' },
      inputs: { known: { type: "string" } },
      steps: [
        { id: "fill-1", action: "fill", target: "$box", value: "{{ unknown_input }}" },
        { id: "assert-1", action: "assert", expect: { textIncludes: "{{ also_missing }}" } },
      ],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.filter((i) => i.code === "unresolved-input")).toHaveLength(2);
    }
  });

  it("refuses unknown $locator targets and missing targets on targeted actions", () => {
    const res = validateFlow({
      name: "bad-targets",
      locators: { ok: '[data-testid="ok"]' },
      steps: [
        { id: "s1", action: "click", target: "$missing" },
        { id: "s2", action: "fill", value: "abc" },
        { id: "s3", action: "click", target: "raw-selector-without-dollar" },
      ],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.map((i) => i.code)).toEqual([
        "unknown-locator-ref",
        "missing-step-target",
        "invalid-target-ref",
      ]);
    }
  });

  it("refuses duplicate step ids, dangling outputs, and mismatched output sources", () => {
    const res = validateFlow({
      name: "bad-outputs",
      locators: { btn: '[data-testid="btn"]' },
      outputs: {
        ghost: { type: "string", from: "extract.no_such_step" },
        wrongKind: { type: "boolean", from: "assert.click_1" },
        badSyntax: { type: "string", from: "bare_step_id" },
      },
      steps: [
        { id: "click_1", action: "click", target: "$btn" },
        { id: "click_1", action: "goBack" },
      ],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.map((i) => i.code).sort()).toEqual([
        "duplicate-step-id",
        "invalid-output-from",
        "output-source-mismatch",
        "unresolved-output-step",
      ]);
    }
  });

  it("accepts valid type 'secret' in fill.value, rejects unsafe sinks, and rejects unsupported assert onFail modes", () => {
    const validSecret = validateFlow({
      name: "secret-login",
      locators: { pw_field: '[data-testid="password"]' },
      inputs: { pw: { type: "secret", required: true, default: "LOGIN_PW" } },
      steps: [{ id: "fill-1", action: "fill", target: "$pw_field", value: "{{ pw }}" }],
    });
    expect(validSecret.ok).toBe(true);

    const unsafeSecret = validateFlow({
      name: "secret-leak",
      inputs: { pw: { type: "secret", required: true } },
      steps: [{ id: "open-1", action: "navigate", value: "https://example.com/?p={{ pw }}" }],
    });
    expect(unsafeSecret.ok).toBe(false);
    if (!unsafeSecret.ok) {
      expect(unsafeSecret.issues[0]!.code).toBe("secret-input-unsafe-sink");
    }

    const retryRes = validateFlow({
      name: "retry-flow",
      steps: [
        {
          id: "g1",
          action: "assert",
          expect: { textIncludes: "ok" },
          onFail: "retry",
        },
      ],
    });
    expect(retryRes.ok).toBe(true);

    const unsupportedRes = validateFlow({
      name: "compensate-flow",
      steps: [
        {
          id: "g1",
          action: "assert",
          expect: { textIncludes: "ok" },
          onFail: "compensate",
        },
      ],
    });
    expect(unsupportedRes.ok).toBe(false);
    if (!unsupportedRes.ok) {
      expect(unsupportedRes.issues[0]!.code).toBe("unsupported-on-fail");
    }
  });

  it("rejects input default type mismatches, empty assert expect, and disallowed predicate keys", () => {
    const res = validateFlow({
      name: "bad-assert",
      inputs: { count: { type: "number", default: "not-a-number" } },
      steps: [
        { id: "a1", action: "assert", expect: {} },
        {
          id: "a2",
          action: "assert",
          expect: {
            predicate: { kind: "equals", key: "process.env.SECRET", value: "x" },
          },
        },
      ],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.map((i) => i.code).sort()).toEqual([
        "disallowed-predicate-key",
        "empty-assert-expect",
        "input-default-type-mismatch",
      ]);
    }
  });

  it("enforces low-stability refusal under strict mode and bounds step count", () => {
    const fragileRes = validateFlow(
      {
        name: "fragile",
        locators: { btn: "role=button" },
        steps: [{ id: "c1", action: "click", target: "$btn" }],
      },
      { strict: true },
    );
    expect(fragileRes.ok).toBe(false);
    if (!fragileRes.ok) {
      expect(fragileRes.issues.some((i) => i.code === "low-stability-locator")).toBe(true);
    }

    const tooManySteps = Array.from({ length: MAX_FLOW_STEPS + 1 }, (_, i) => ({
      id: `s-${i}`,
      action: "goBack",
    }));
    const capRes = validateFlow({ name: "huge", steps: tooManySteps });
    expect(capRes.ok).toBe(false);
  });

  it("rejects denied prototype-polluting identifiers in locators, inputs, and outputs", () => {
    const protoLoc = JSON.parse(
      '{"name":"p","locators":{"__proto__":"[data-testid=\\"a\\"]"},"steps":[]}',
    ) as unknown;
    const protoIn = JSON.parse(
      '{"name":"p","inputs":{"__proto__":{"type":"string"}},"steps":[]}',
    ) as unknown;
    const protoOut = JSON.parse(
      '{"name":"p","outputs":{"__proto__":{"type":"boolean","from":"assert.a1"}},"steps":[{"id":"a1","action":"assert","expect":{"textIncludes":"ok"}}]}',
    ) as unknown;
    for (const raw of [
      protoLoc,
      protoIn,
      protoOut,
      { name: "c", locators: { constructor: '[data-testid="a"]' }, steps: [] },
      { name: "c", inputs: { prototype: { type: "string" } }, steps: [] },
    ]) {
      const res = validateFlow(raw);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.issues.some((i) => i.code === "unsafe-identifier")).toBe(true);
      }
    }
  });
});

describe("evaluateFlowAssert", () => {
  it("evaluates textIncludes, BatchExpect shorthands, and predicates with interpolation", () => {
    const body = {
      element: {
        displayText: "Re: Quarterly Roadmap",
        value: "approved",
        ownerControl: { changed: true, displayTextAfter: "Saved" },
      },
    };
    const pass = evaluateFlowAssert(
      {
        textIncludes: "{{ subject }}",
        valueEquals: "approved",
        controlChanged: true,
        predicate: { kind: "contains", key: "element.displayText", value: "{{ subject }}" },
      },
      body,
      { subject: "Quarterly Roadmap" },
    );
    expect(pass).toEqual({ ok: true });

    const fail = evaluateFlowAssert({ textIncludes: "{{ subject }}" }, body, {
      subject: "Wrong Thread",
    });
    expect(fail.ok).toBe(false);
    if (!fail.ok) {
      expect(fail.reason).toContain("Wrong Thread");
    }
  });
});
