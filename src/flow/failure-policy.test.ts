import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_RETRY_DELAY_MS,
  DEFAULT_STEP_RETRIES,
  FlowAssertionError,
  FlowCompileError,
  FlowRunError,
  MAX_RETRY_DELAY_MS,
  MAX_STEP_RETRIES,
  buildMcpFlowDescriptor,
  compileFlowToMcp,
  compileFlowToTs,
  parseFlowDocument,
  planFlowRun,
  resolveStepFailurePolicy,
  runFlow,
  sleepWithAbort,
  validateFlow,
  type FlowDocument,
  type FlowElementBag,
  type FlowStepExecutor,
} from "./index.js";

function createExecutor(overrides: Partial<FlowStepExecutor> = {}): FlowStepExecutor {
  return {
    navigate: vi.fn(async (args) => ({ ok: true, url: args.url })),
    click: vi.fn(async (args) => ({ ok: true, clicked: args.target.name })),
    fill: vi.fn(async (args) => ({ ok: true, value: args.value })),
    press: vi.fn(async (args) => ({ ok: true, key: args.key })),
    hover: vi.fn(async () => ({ ok: true })),
    select: vi.fn(async (args) => ({ ok: true, values: args.values })),
    waitFor: vi.fn(async () => ({ ok: true })),
    chooseOption: vi.fn(async (args) => ({ ok: true, option: args.option })),
    goBack: vi.fn(async () => ({ ok: true })),
    goForward: vi.fn(async () => ({ ok: true })),
    extract: vi.fn(async () => ({ title: "OK" })),
    find: vi.fn(async () => ({ candidates: [] })),
    snapshot: vi.fn(async () => "snapshot"),
    evalJs: vi.fn(async () => "ok"),
    readElementBag: vi.fn(async (): Promise<FlowElementBag> => ({
      element: { displayText: "Ready", value: "Ready" },
    })),
    ...overrides,
  };
}

describe("failure policy validation and bounds", () => {
  it("defaults omitted failure mode to abort and resolves bounded retry defaults", () => {
    const res = validateFlow({
      name: "failure-modes",
      locators: {
        btn: '[data-testid="btn"]',
        banner: '[data-testid="banner"]',
      },
      steps: [
        { id: "s_default", action: "click", target: "$btn" },
        { id: "s_continue", action: "click", target: "$banner", onError: "continue" },
        { id: "s_retry_defaults", action: "click", target: "$btn", onError: "retry" },
        {
          id: "s_retry_custom",
          read: "eval_js",
          expr: "document.title",
          onError: "retry",
          retries: MAX_STEP_RETRIES,
          retryDelayMs: MAX_RETRY_DELAY_MS,
        },
        {
          id: "a_continue",
          action: "assert",
          expect: { textIncludes: "ok" },
          onFail: "continue",
        },
        {
          id: "a_retry",
          action: "assert",
          expect: { textIncludes: "ok" },
          onFail: "retry",
          retries: 1,
          retryDelayMs: 0,
        },
      ],
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(resolveStepFailurePolicy(res.flow.steps[0]!)).toEqual({
      mode: "abort",
      retries: 0,
      retryDelayMs: 0,
    });
    expect(resolveStepFailurePolicy(res.flow.steps[1]!)).toEqual({
      mode: "continue",
      retries: 0,
      retryDelayMs: 0,
    });
    expect(resolveStepFailurePolicy(res.flow.steps[2]!)).toEqual({
      mode: "retry",
      retries: DEFAULT_STEP_RETRIES,
      retryDelayMs: DEFAULT_RETRY_DELAY_MS,
    });
    expect(resolveStepFailurePolicy(res.flow.steps[3]!)).toEqual({
      mode: "retry",
      retries: MAX_STEP_RETRIES,
      retryDelayMs: MAX_RETRY_DELAY_MS,
    });
    expect(resolveStepFailurePolicy(res.flow.steps[4]!)).toEqual({
      mode: "continue",
      retries: 0,
      retryDelayMs: 0,
    });
    expect(resolveStepFailurePolicy(res.flow.steps[5]!)).toEqual({
      mode: "retry",
      retries: 1,
      retryDelayMs: 0,
    });
  });

  it("rejects unsupported modes, conflicting onFail/onError, and out-of-bounds retry config", () => {
    const unsupportedOnError = validateFlow({
      name: "bad-on-error",
      steps: [{ id: "s1", action: "goBack", onError: "compensate" }],
    });
    expect(unsupportedOnError.ok).toBe(false);
    if (!unsupportedOnError.ok) {
      expect(unsupportedOnError.issues[0]?.code).toBe("unsupported-on-error");
    }

    const onFailOnAction = validateFlow({
      name: "onfail-action",
      steps: [{ id: "s1", action: "goBack", onFail: "continue" }],
    });
    expect(onFailOnAction.ok).toBe(false);
    if (!onFailOnAction.ok) {
      expect(onFailOnAction.issues[0]?.code).toBe("unsupported-on-fail");
    }

    const conflict = validateFlow({
      name: "conflict",
      steps: [
        {
          id: "a1",
          action: "assert",
          expect: { textIncludes: "ok" },
          onFail: "abort",
          onError: "continue",
        },
      ],
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.issues[0]?.code).toBe("conflicting-failure-policy");
    }

    for (const badRetries of [0, -1, MAX_STEP_RETRIES + 1, 1.5, "2"]) {
      const res = validateFlow({
        name: "bad-retries",
        steps: [{ id: "s1", action: "goBack", onError: "retry", retries: badRetries }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.issues.some((i) => i.code === "invalid-retry-count")).toBe(true);
      }
    }

    for (const badDelay of [-1, MAX_RETRY_DELAY_MS + 1, 12.5, "100"]) {
      const res = validateFlow({
        name: "bad-delay",
        steps: [{ id: "s1", action: "goBack", onError: "retry", retryDelayMs: badDelay }],
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.issues.some((i) => i.code === "invalid-retry-delay")).toBe(true);
      }
    }

    const retryConfigWithoutRetryMode = validateFlow({
      name: "dangling-retry",
      steps: [
        { id: "s1", action: "goBack", retries: 2 },
        { id: "s2", action: "goForward", onError: "continue", retryDelayMs: 100 },
      ],
    });
    expect(retryConfigWithoutRetryMode.ok).toBe(false);
    if (!retryConfigWithoutRetryMode.ok) {
      expect(
        retryConfigWithoutRetryMode.issues.filter(
          (i) => i.code === "retry-config-requires-retry-mode",
        ),
      ).toHaveLength(2);
    }
  });

  it("parses non-abort failure modes from YAML via parseFlowDocument", () => {
    const yaml = `
name: yaml-failure-modes
locators:
  cookie_close: '[data-testid="cookie-close"]'
  submit_btn: '[data-testid="submit"]'
outputs:
  verified: { type: boolean, from: assert.check_1 }
steps:
  - id: dismiss_cookie
    action: click
    target: $cookie_close
    onError: continue
  - id: submit_form
    action: click
    target: $submit_btn
    onError: retry
    retries: 3
    retryDelayMs: 500
  - id: check_1
    action: assert
    expect: { textIncludes: "Done" }
    onFail: continue
`;
    const parsed = parseFlowDocument(yaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(resolveStepFailurePolicy(parsed.flow.steps[0]!)).toEqual({
      mode: "continue",
      retries: 0,
      retryDelayMs: 0,
    });
    expect(resolveStepFailurePolicy(parsed.flow.steps[1]!)).toEqual({
      mode: "retry",
      retries: 3,
      retryDelayMs: 500,
    });
    expect(resolveStepFailurePolicy(parsed.flow.steps[2]!)).toEqual({
      mode: "continue",
      retries: 0,
      retryDelayMs: 0,
    });
  });
});

describe("runFlow and planFlowRun - non-abort failure modes", () => {
  it("preserves default abort fail-closed behavior when onError is omitted", async () => {
    const executor = createExecutor({
      click: vi.fn(async () => {
        throw new Error("button detached");
      }),
    });
    const doc: FlowDocument = {
      name: "default-abort",
      locators: { btn: '[data-testid="btn"]' },
      steps: [
        { id: "c1", action: "click", target: "$btn" },
        { id: "after", action: "goBack" },
      ],
    };

    await expect(runFlow(doc, { executor })).rejects.toMatchObject({
      code: "step-execution-failed",
      stepId: "c1",
    });
    expect(executor.click).toHaveBeenCalledTimes(1);
    expect(executor.goBack).not.toHaveBeenCalled();
  });

  it("records structured stepErrors and continues on onError=continue and onFail=continue", async () => {
    const executor = createExecutor({
      click: vi.fn(async (args) => {
        if (args.target.name === "optional_banner") {
          throw new Error("banner not present");
        }
        return { ok: true };
      }),
      readElementBag: vi.fn(async () => ({
        element: { displayText: "Pending", value: "Pending" },
      })),
    });
    const doc: FlowDocument = {
      name: "continue-flow",
      locators: {
        optional_banner: '[data-testid="banner"]',
        submit_btn: '[data-testid="submit"]',
      },
      outputs: {
        confirmed: { type: "boolean", from: "assert.check_done" },
      },
      steps: [
        {
          id: "dismiss_banner",
          action: "click",
          target: "$optional_banner",
          onError: "continue",
        },
        { id: "submit", action: "click", target: "$submit_btn" },
        {
          id: "check_done",
          action: "assert",
          expect: { textIncludes: "Confirmed" },
          onFail: "continue",
        },
      ],
    };

    const result = await runFlow(doc, { executor });
    expect(result.ok).toBe(true);
    expect(result.stepsExecuted).toBe(3);
    expect(result.outputs).toEqual({ confirmed: false });
    expect(result.stepErrors).toHaveLength(2);
    expect(result.stepErrors[0]).toMatchObject({
      stepId: "dismiss_banner",
      mode: "continue",
      code: "step-execution-failed",
      attempts: 1,
      recovered: false,
    });
    expect(result.stepErrors[1]).toMatchObject({
      stepId: "check_done",
      mode: "continue",
      code: "assertion-failed",
      attempts: 1,
      recovered: false,
    });
    expect(result.warnings.some((w) => w.includes("[step-continued]"))).toBe(true);
    expect(executor.click).toHaveBeenCalledTimes(2);
  });

  it("fails closed with missing-step-result when a read step feeding an output fails under continue", async () => {
    const executor = createExecutor({
      extract: vi.fn(async () => {
        throw new Error("dom unavailable");
      }),
    });
    const doc: FlowDocument = {
      name: "continue-read-output",
      outputs: { info: { type: "object", from: "extract.read_1" } },
      steps: [
        {
          id: "read_1",
          read: "extract",
          schema: { type: "object", properties: { title: { type: "string" } } },
          onError: "continue",
        },
      ],
    };

    const plan = planFlowRun(doc);
    expect(plan.warnings.some((w) => w.includes("[continue-output-step]"))).toBe(true);
    expect(plan.steps[0]?.onError).toBe("continue");

    await expect(runFlow(doc, { executor })).rejects.toMatchObject({
      code: "missing-step-result",
      stepId: "read_1",
    });
  });

  it("retries transient failures up to the bounded cap, waits via sleep, and records recovery", async () => {
    let clickAttempts = 0;
    const delays: number[] = [];
    const executor = createExecutor({
      click: vi.fn(async () => {
        clickAttempts += 1;
        if (clickAttempts < 3) throw new Error(`transient failure ${clickAttempts}`);
        return { ok: true };
      }),
    });
    const doc: FlowDocument = {
      name: "retry-recover",
      locators: { btn: '[data-testid="btn"]' },
      steps: [
        {
          id: "flaky_click",
          action: "click",
          target: "$btn",
          onError: "retry",
          retries: 2,
          retryDelayMs: 120,
        },
        { id: "done", action: "goBack" },
      ],
    };

    const plan = planFlowRun(doc);
    expect(plan.steps[0]).toMatchObject({
      id: "flaky_click",
      onError: "retry",
      retries: 2,
      retryDelayMs: 120,
    });

    const result = await runFlow(doc, {
      executor,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    expect(result.ok).toBe(true);
    expect(clickAttempts).toBe(3);
    expect(delays).toEqual([120, 120]);
    expect(result.stepErrors).toEqual([
      {
        stepId: "flaky_click",
        mode: "retry",
        code: "step-execution-failed",
        message: 'step "flaky_click" failed: transient failure 2',
        attempts: 3,
        recovered: true,
      },
    ]);
    expect(result.warnings.some((w) => w.includes("[step-retried]"))).toBe(true);
    expect(executor.goBack).toHaveBeenCalledTimes(1);
  });

  it("aborts after exhausting the bounded retry cap for actions and asserts", async () => {
    const delays: number[] = [];
    const actionExec = createExecutor({
      click: vi.fn(async () => {
        throw new Error("always broken");
      }),
    });
    const actionDoc: FlowDocument = {
      name: "retry-exhausted-action",
      locators: { btn: '[data-testid="btn"]' },
      steps: [
        { id: "c1", action: "click", target: "$btn", onError: "retry" },
        { id: "never", action: "goBack" },
      ],
    };

    await expect(
      runFlow(actionDoc, {
        executor: actionExec,
        sleep: async (ms) => {
          delays.push(ms);
        },
      }),
    ).rejects.toMatchObject({
      code: "step-execution-failed",
      stepId: "c1",
      attempts: DEFAULT_STEP_RETRIES + 1,
    });
    expect(actionExec.click).toHaveBeenCalledTimes(DEFAULT_STEP_RETRIES + 1);
    expect(delays).toEqual([DEFAULT_RETRY_DELAY_MS, DEFAULT_RETRY_DELAY_MS]);
    expect(actionExec.goBack).not.toHaveBeenCalled();

    const assertExec = createExecutor({
      readElementBag: vi.fn(async () => ({
        element: { displayText: "Still loading", value: "Still loading" },
      })),
    });
    const assertDoc: FlowDocument = {
      name: "retry-exhausted-assert",
      steps: [
        {
          id: "g1",
          action: "assert",
          expect: { textIncludes: "Loaded" },
          onFail: "retry",
          retries: 2,
          retryDelayMs: 0,
        },
      ],
    };

    try {
      await runFlow(assertDoc, { executor: assertExec });
      expect.unreachable("expected FlowAssertionError");
    } catch (err) {
      expect(err).toBeInstanceOf(FlowAssertionError);
      const ae = err as FlowAssertionError;
      expect(ae.stepId).toBe("g1");
      expect(ae.onFail).toBe("retry");
      expect(ae.attempts).toBe(3);
      expect(ae.message).toContain("after 3 attempts");
    }
    expect(assertExec.readElementBag).toHaveBeenCalledTimes(3);
  });

  it("never swallows or retries AbortSignal or DaemonCapabilityRefusedError", async () => {
    const capErr = new Error("capability disabled");
    capErr.name = "DaemonCapabilityRefusedError";
    const capExec = createExecutor({
      click: vi.fn(async () => {
        throw capErr;
      }),
    });

    const continueDoc: FlowDocument = {
      name: "cap-continue",
      locators: { btn: '[data-testid="btn"]' },
      steps: [
        { id: "c1", action: "click", target: "$btn", onError: "continue" },
        { id: "c2", action: "goBack" },
      ],
    };
    await expect(runFlow(continueDoc, { executor: capExec })).rejects.toBeInstanceOf(FlowRunError);
    expect(capExec.click).toHaveBeenCalledTimes(1);
    expect(capExec.goBack).not.toHaveBeenCalled();

    const retryDoc: FlowDocument = {
      name: "cap-retry",
      locators: { btn: '[data-testid="btn"]' },
      steps: [
        {
          id: "c1",
          action: "click",
          target: "$btn",
          onError: "retry",
          retries: 3,
          retryDelayMs: 0,
        },
      ],
    };
    await expect(runFlow(retryDoc, { executor: capExec })).rejects.toBeInstanceOf(FlowRunError);
    expect(capExec.click).toHaveBeenCalledTimes(2);

    const controller = new AbortController();
    const abortExec = createExecutor({
      click: vi.fn(async () => {
        throw new Error("transient");
      }),
    });
    const abortDoc: FlowDocument = {
      name: "abort-during-retry",
      locators: { btn: '[data-testid="btn"]' },
      steps: [
        {
          id: "c1",
          action: "click",
          target: "$btn",
          onError: "retry",
          retries: 3,
          retryDelayMs: 5000,
        },
      ],
    };

    await expect(
      runFlow(abortDoc, {
        executor: abortExec,
        signal: controller.signal,
        sleep: async () => {
          controller.abort("cancelled during retry backoff");
        },
      }),
    ).rejects.toMatchObject({ code: "aborted", stepId: "c1" });
    expect(abortExec.click).toHaveBeenCalledTimes(1);

    // Abort firing inside a failing step must not be swallowed by continue or lost on final retry.
    const abortInStep = new AbortController();
    const abortInStepExec = createExecutor({
      click: vi.fn(async () => {
        abortInStep.abort("cancelled mid-step");
        throw new Error("generic failure after abort");
      }),
    });
    const abortContinueDoc: FlowDocument = {
      name: "abort-mid-continue",
      locators: { btn: '[data-testid="btn"]' },
      steps: [{ id: "c1", action: "click", target: "$btn", onError: "continue" }],
    };
    await expect(
      runFlow(abortContinueDoc, { executor: abortInStepExec, signal: abortInStep.signal }),
    ).rejects.toMatchObject({ code: "aborted", stepId: "c1" });

    const abortInFinalRetry = new AbortController();
    let retryAttempt = 0;
    const abortRetryExec = createExecutor({
      click: vi.fn(async () => {
        retryAttempt += 1;
        if (retryAttempt === 2) {
          abortInFinalRetry.abort("cancelled on final attempt");
        }
        throw new Error(`generic failure on attempt ${retryAttempt}`);
      }),
    });
    const abortRetryDoc: FlowDocument = {
      name: "abort-mid-final-retry",
      locators: { btn: '[data-testid="btn"]' },
      steps: [
        {
          id: "c1",
          action: "click",
          target: "$btn",
          onError: "retry",
          retries: 1,
          retryDelayMs: 0,
        },
      ],
    };
    await expect(
      runFlow(abortRetryDoc, { executor: abortRetryExec, signal: abortInFinalRetry.signal }),
    ).rejects.toMatchObject({ code: "aborted", stepId: "c1" });
    expect(abortRetryExec.click).toHaveBeenCalledTimes(2);

    // NaN / non-positive delays resolve cleanly without throwing or hanging.
    await expect(sleepWithAbort(Number.NaN)).resolves.toBeUndefined();
    await expect(sleepWithAbort(-10)).resolves.toBeUndefined();

    // Infinity clamps to MAX_TIMER_MS instead of overflowing to 1ms, and still aborts cleanly.
    const infController = new AbortController();
    let infSettled = false;
    const infSleep = sleepWithAbort(Number.POSITIVE_INFINITY, infController.signal).then(() => {
      infSettled = true;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
    expect(infSettled).toBe(false);
    infController.abort("stop infinite sleep");
    await infSleep;
    expect(infSettled).toBe(true);
  });
});

describe("compileFlowToTs and compileFlowToMcp - non-abort failure modes", () => {
  const MIXED_FAILURE_FLOW: FlowDocument = {
    name: "resilient-checkout",
    description: "Handles optional banner and transient submit click",
    locators: {
      banner_close: '[data-testid="banner-close"]',
      submit_btn: '[data-testid="submit"]',
      status_box: '[data-testid="status"]',
    },
    outputs: {
      confirmed: { type: "boolean", from: "assert.check_done" },
      title: { type: "string", from: "eval_js.read_title" },
      summary: { type: "object", from: "extract.read_summary" },
    },
    steps: [
      { id: "dismiss_banner", action: "click", target: "$banner_close", onError: "continue" },
      {
        id: "click_submit",
        action: "click",
        target: "$submit_btn",
        onError: "retry",
        retries: 3,
        retryDelayMs: 400,
      },
      {
        id: "read_title",
        read: "eval_js",
        expr: "document.title",
        onError: "retry",
        retries: 2,
        retryDelayMs: 0,
      },
      {
        id: "read_summary",
        read: "extract",
        schema: {
          type: "object",
          properties: { heading: { type: "string", "x-browx-source": { selector: "h1" } } },
        },
        onError: "continue",
      },
      {
        id: "check_done",
        action: "assert",
        target: "$status_box",
        expect: { textIncludes: "Complete" },
        onFail: "continue",
      },
    ],
  };

  it("omits failure-policy helpers for default all-abort flows", () => {
    const abortOnly: FlowDocument = {
      name: "abort-only",
      steps: [{ id: "open_1", action: "navigate", value: "https://example.com" }],
    };
    const tsRes = compileFlowToTs(abortOnly);
    expect(tsRes.code).not.toContain("FlowStepError");
    expect(tsRes.code).not.toContain("recordFlowStepError");
    expect(tsRes.code).not.toContain("runFlowStepWithRetry");

    const desc = buildMcpFlowDescriptor(abortOnly);
    expect(desc.stepFailurePolicies).toBeUndefined();
    const mcpRes = compileFlowToMcp(abortOnly);
    expect(mcpRes.code).not.toContain("stepErrors");
  });

  it("emits clean TS failure-policy helpers, bounded retries, and fail-closed output guards", () => {
    const res = compileFlowToTs(MIXED_FAILURE_FLOW);
    expect(res.warnings.some((w) => w.includes("[continue-output-step]"))).toBe(true);
    expect(res.code).toContain("export interface FlowStepError {");
    expect(res.code).toContain("export interface FlowRunOptions {");
    expect(res.code).toContain("function recordFlowStepError(");
    expect(res.code).toContain("async function runFlowStepWithRetry<T>(");
    expect(res.code).toContain("function requireFlowStepOutput(");
    expect(res.code).toContain(
      "export async function runResilientCheckout(page: Page, inputs: ResilientCheckoutInputs = {}, options?: FlowRunOptions): Promise<ResilientCheckoutOutputs> {",
    );
    expect(res.code).toContain("// step: dismiss_banner (onError=continue)");
    expect(res.code).toContain(
      "// step: click_submit (onError=retry, retries=3, retryDelayMs=400)",
    );
    expect(res.code).toContain('recordFlowStepError("dismiss_banner", err, options?.onStepError);');
    expect(res.code).toContain(
      'await runFlowStepWithRetry(\n    "click_submit",\n    3,\n    400,',
    );
    expect(res.code).toContain("let step_check_done = false;");
    expect(res.code).toContain("step_check_done = true;");
    expect(res.code).toContain(
      'summary: requireFlowStepOutput("summary", "read_summary", step_read_summary) as Record<string, unknown>,',
    );
    expect(res.code).toContain("confirmed: step_check_done,");
  });

  it("emits MCP descriptor stepFailurePolicies and surfaces stepErrors in tool responses", () => {
    const desc = buildMcpFlowDescriptor(MIXED_FAILURE_FLOW);
    expect(desc.stepFailurePolicies).toEqual({
      dismiss_banner: { mode: "continue" },
      click_submit: { mode: "retry", retries: 3, retryDelayMs: 400 },
      read_title: { mode: "retry", retries: 2, retryDelayMs: 0 },
      read_summary: { mode: "continue" },
      check_done: { mode: "continue" },
    });

    const mcpRes = compileFlowToMcp(MIXED_FAILURE_FLOW);
    expect(mcpRes.code).toContain("const stepErrors: FlowStepError[] = [];");
    expect(mcpRes.code).toContain("onStepError: (stepError) => stepErrors.push(stepError),");
    expect(mcpRes.code).toContain(
      "stepErrors.length > 0 ? { ok: true, outputs, stepErrors } : { ok: true, outputs },",
    );
    expect(mcpRes.code).toContain("async function runFlowStepWithRetry<T>(");
    expect(mcpRes.code).toContain("function recordFlowStepError(");
  });

  it("keeps standalone compilation fail-closed on secret inputs even with non-abort modes", () => {
    const secretRetry: FlowDocument = {
      name: "secret-retry",
      locators: { pw: '[data-testid="pw"]' },
      inputs: { secret_pw: { type: "secret", required: true } },
      steps: [
        {
          id: "fill_pw",
          action: "fill",
          target: "$pw",
          value: "{{ secret_pw }}",
          onError: "retry",
          retries: 2,
          retryDelayMs: 100,
        },
      ],
    };
    expect(() => compileFlowToTs(secretRetry)).toThrowError(FlowCompileError);
    expect(() => compileFlowToMcp(secretRetry)).toThrowError(FlowCompileError);
  });
});
