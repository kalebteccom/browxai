import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, it } from "vitest";
import { denyConfirmContent } from "../tools/host-build-helpers.js";
import {
  countExpression,
  createDaemonFlowExecutor,
  DaemonPolicyRefusedError,
} from "./run-daemon.js";

describe("createDaemonFlowExecutor refusals", () => {
  it("reads a denied confirm hook as a policy refusal", async () => {
    const client = {
      callTool: async () => denyConfirmContent("navigate", { reason: "human-declined" }),
    } as unknown as Client;
    const executor = createDaemonFlowExecutor(client, { timeoutMs: 1000 });
    const err = await executor.navigate({ url: "https://example.com" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DaemonPolicyRefusedError);
    expect((err as DaemonPolicyRefusedError).refusalCode).toBe("confirm-denied");
  });
});

describe("createDaemonFlowExecutor countLocator", () => {
  const target = { name: "btn", selector: 'role=button[name="Save"]' } as never;
  const answering = (body: Record<string, unknown>, calls: unknown[] = []) =>
    ({
      callTool: async (req: unknown) => {
        calls.push(req);
        return { content: [{ type: "text", text: JSON.stringify(body) }] };
      },
    }) as unknown as Client;

  it("returns the daemon's real match count", async () => {
    const calls: unknown[] = [];
    const client = answering({ ok: false, failure: { kind: "count", actual: 3 } }, calls);
    const executor = createDaemonFlowExecutor(client, { timeoutMs: 1000 });
    expect(await executor.countLocator!({ target })).toBe(3);
    expect(calls[0]).toMatchObject({
      name: "verify_count",
      arguments: { selector: 'role=button[name*="Save" i]', n: 1 },
    });
  });

  it("fails the step when the matches cannot be counted", async () => {
    const client = answering({ ok: false, failure: { kind: "count", actual: "bad selector" } });
    const executor = createDaemonFlowExecutor(client, { timeoutMs: 1000 });
    await expect(executor.countLocator!({ target })).rejects.toThrow("bad selector");
  });

  it("names an image by the role Playwright knows", () => {
    expect(countExpression('role=image[name="Logo"]')).toBe('role=img[name*="Logo" i]');
    expect(countExpression("role=image")).toBe("role=img");
  });

  it("leaves CSS selectors as written", () => {
    expect(countExpression('[data-testid="go"]')).toBe('[data-testid="go"]');
  });
});

describe("createDaemonFlowExecutor element bag", () => {
  const target = { name: "row", selector: "#save" } as never;
  const client = {
    callTool: async (req: { name: string }) => {
      const body =
        req.name === "click"
          ? {
              ok: true,
              element: { ownerControl: { changed: true }, container: { rowText: "Ada Active" } },
            }
          : { ok: true, data: { displayText: "Save", value: null } };
      return { content: [{ type: "text", text: JSON.stringify(body) }] };
    },
  } as unknown as Client;

  it("takes changed and row text from the preceding action on the target", async () => {
    const executor = createDaemonFlowExecutor(client, { timeoutMs: 1000 });
    await executor.click({ target });
    const bag = await executor.readElementBag({ target });
    expect(bag.element?.ownerControl?.changed).toBe(true);
    expect(bag.element?.container?.rowText).toBe("Ada Active");
  });

  it("reports neither without such an action", async () => {
    const executor = createDaemonFlowExecutor(client, { timeoutMs: 1000 });
    const bag = await executor.readElementBag({ target });
    expect(bag.element?.ownerControl?.changed).toBeUndefined();
    expect(bag.element?.container?.rowText).toBeUndefined();
  });
});

describe("createDaemonFlowExecutor targeted reads", () => {
  const target = { name: "btn", selector: 'role=button[name="Save"]' } as never;
  const counted = 'role=button[name*="Save" i]';

  it("reads the element that was counted", async () => {
    const calls: Array<{ arguments: Record<string, unknown> }> = [];
    const client = {
      callTool: async (req: { arguments: Record<string, unknown> }) => {
        calls.push(req);
        return { content: [{ type: "text", text: JSON.stringify({ ok: true, data: {} }) }] };
      },
    } as unknown as Client;
    const executor = createDaemonFlowExecutor(client, { timeoutMs: 1000 });
    await executor.readElementBag({ target });
    await executor.extract({ schema: {}, target });
    expect(calls[0]?.arguments).toMatchObject({
      schema: { properties: { displayText: { "x-browx-source": { selector: counted } } } },
    });
    expect(calls[1]?.arguments).toMatchObject({ scope: counted });
  });
});

describe("createDaemonFlowExecutor failed actions", () => {
  const target = { name: "btn", selector: "#a" } as never;
  const failing = (body: Record<string, unknown>) =>
    createDaemonFlowExecutor(
      {
        callTool: async () => ({
          content: [{ type: "text", text: JSON.stringify({ ok: false, ...body }) }],
        }),
      } as unknown as Client,
      { timeoutMs: 1000 },
    );
  const disabled = "click: the element is disabled, so it was not clicked.";

  it.each([
    [{ error: "A dialog was raised" }, true],
    [{ error: disabled }, false],
    [{ error: disabled, navigation: { changed: true } }, true],
  ])("marks %o as possibly dispatched: %s", async (body, mayHaveDispatched) => {
    await expect(failing(body).click({ target })).rejects.toMatchObject({ mayHaveDispatched });
  });

  it("never clears choose_option, and never marks a wait", async () => {
    await expect(
      failing({ error: disabled }).chooseOption({ target, option: "a" }),
    ).rejects.toMatchObject({ mayHaveDispatched: true });
    await expect(failing({ error: "timeout" }).waitFor({ target })).rejects.toMatchObject({
      mayHaveDispatched: false,
    });
  });
});
