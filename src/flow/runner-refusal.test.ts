import { describe, expect, it, vi } from "vitest";
import { DaemonPolicyRefusedError, DaemonTransportLostError } from "../cli/run-daemon.js";
import { runFlow, type FlowStepExecutor } from "./runner.js";
import type { FlowDocument } from "./schema.js";

function flow(onError: "retry" | "continue"): FlowDocument {
  return {
    name: "refusal-flow",
    locators: { btn: '[data-testid="go"]' },
    steps: [
      { id: "click_1", action: "click", target: "$btn", onError },
      { id: "back_1", action: "goBack" },
    ],
  };
}

function executor(err: Error) {
  return {
    click: vi.fn(async () => {
      throw err;
    }),
    goBack: vi.fn(async () => ({ ok: true })),
  };
}

const run = (doc: FlowDocument, exec: ReturnType<typeof executor>) =>
  runFlow(doc, { executor: exec as unknown as FlowStepExecutor, sleep: async () => undefined });

describe("runFlow with a refused or unanswered step", () => {
  it.each(["retry", "continue"] as const)("stops on a confirm denial under %s", async (mode) => {
    const exec = executor(new DaemonPolicyRefusedError("policy: human-declined", "confirm-denied"));
    await expect(run(flow(mode), exec)).rejects.toMatchObject({ code: "policy-refused" });
    expect(exec.click).toHaveBeenCalledTimes(1);
    expect(exec.goBack).not.toHaveBeenCalled();
  });

  it("never re-sends an action whose daemon call got no answer", async () => {
    const exec = executor(new DaemonTransportLostError("daemon did not answer"));
    await expect(run(flow("retry"), exec)).rejects.toMatchObject({ code: "step-execution-failed" });
    expect(exec.click).toHaveBeenCalledTimes(1);
  });

  it("never re-sends an eval_js step whose daemon call got no answer", async () => {
    const evalJs = vi.fn(async () => {
      throw new DaemonTransportLostError("daemon did not answer");
    });
    const doc: FlowDocument = {
      name: "eval-flow",
      steps: [{ id: "eval_1", read: "eval_js", expr: "submit()", onError: "retry" }],
    };
    await expect(
      runFlow(doc, { executor: { evalJs } as unknown as FlowStepExecutor }),
    ).rejects.toMatchObject({ code: "step-execution-failed" });
    expect(evalJs).toHaveBeenCalledTimes(1);
  });
});

describe("runFlow locator counts", () => {
  const doc: FlowDocument = {
    name: "count-flow",
    locators: { btn: '[data-testid="go"]' },
    steps: [{ id: "wait_1", action: "waitFor", target: "$btn" }],
  };
  const counting = (n: number) => ({
    countLocator: vi.fn(async () => n),
    waitFor: vi.fn(async () => ({ ok: true })),
  });

  it("refuses a flow with a target before any step when read is not granted", async () => {
    const exec = { ...counting(1), navigate: vi.fn(async () => ({ ok: true })) };
    const targeted: FlowDocument = {
      ...doc,
      steps: [{ id: "open_1", action: "navigate", value: "https://example.com" }, ...doc.steps],
    };
    await expect(
      runFlow(targeted, {
        executor: exec as unknown as FlowStepExecutor,
        grantedCapabilities: ["navigation", "action"],
      }),
    ).rejects.toMatchObject({ code: "capability-refused", missingCapabilities: ["read"] });
    expect(exec.navigate).not.toHaveBeenCalled();
    expect(exec.countLocator).not.toHaveBeenCalled();
  });

  it("waits for a target that is not there yet and refuses an ambiguous one", async () => {
    const absent = counting(0);
    await runFlow(doc, { executor: absent as unknown as FlowStepExecutor });
    expect(absent.waitFor).toHaveBeenCalledTimes(1);
    const two = counting(2);
    await expect(
      runFlow(doc, { executor: two as unknown as FlowStepExecutor }),
    ).rejects.toMatchObject({ code: "locator-refused" });
    expect(two.waitFor).not.toHaveBeenCalled();
  });
});
