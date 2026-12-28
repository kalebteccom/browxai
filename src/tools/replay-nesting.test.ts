import { describe, expect, it } from "vitest";
import { enterRecordedCall, inToolCall } from "./replay-nesting.js";

describe("nested tool calls", () => {
  it("marks a call made inside a call recorded in the same log", async () => {
    const log = {};
    const other = {};
    await inToolCall(async () => {
      expect(enterRecordedCall(log)).toBe(false);
      await inToolCall(async () => {
        expect(enterRecordedCall(other)).toBe(false);
        await inToolCall(async () => expect(enterRecordedCall(log)).toBe(true));
      });
    });
    await inToolCall(async () => expect(enterRecordedCall(log)).toBe(false));
  });

  it("does not mark work a call left running after it returned", async () => {
    const log = {};
    let later: Promise<boolean> | undefined;
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await inToolCall(async () => {
      enterRecordedCall(log);
      later = gate.then(() => inToolCall(async () => enterRecordedCall(log)));
    });
    release();
    expect(await later).toBe(false);
  });
});
