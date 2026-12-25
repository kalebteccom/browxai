import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MAX_EVENT_CAP, MAX_SIZE_CAP_BYTES } from "../replay/log.js";
import { registerFormsRecordingModeTools } from "./forms-recording-mode-tools.js";
import type {
  ConfigHost,
  GateHost,
  RegisterHost,
  ServerServicesHost,
  SessionHost,
} from "./host.js";

function captureStartRecordingSchema() {
  let schema: Record<string, z.ZodTypeAny> | undefined;
  const host = {
    z,
    register: (name: string, meta: { inputSchema: Record<string, z.ZodTypeAny> }) => {
      if (name === "start_recording") schema = meta.inputSchema;
    },
    gateCheck: () => undefined,
    entryFor: async () => {
      throw new Error("unused");
    },
    workspace: {
      root: "/tmp/unused",
      sub: () => "/tmp/unused",
      defaultProfile: () => "/tmp/unused",
    },
  } as unknown as RegisterHost & GateHost & SessionHost & ServerServicesHost & ConfigHost;

  registerFormsRecordingModeTools(host);
  if (!schema) throw new Error("start_recording schema was not registered");
  return z.object(schema);
}

describe("start_recording replay schema caps", () => {
  const inputSchema = captureStartRecordingSchema();

  it("rejects sizeCap values above MAX_SIZE_CAP_BYTES", () => {
    const res = inputSchema.safeParse({
      flowName: "checkout",
      replay: { sizeCap: MAX_SIZE_CAP_BYTES + 1 },
    });
    expect(res.success).toBe(false);
  });

  it("rejects eventCap values above MAX_EVENT_CAP", () => {
    const res = inputSchema.safeParse({
      flowName: "checkout",
      replay: { eventCap: MAX_EVENT_CAP + 1 },
    });
    expect(res.success).toBe(false);
  });

  it("accepts sizeCap and eventCap at the configured ceilings", () => {
    const res = inputSchema.safeParse({
      flowName: "checkout",
      replay: { sizeCap: MAX_SIZE_CAP_BYTES, eventCap: MAX_EVENT_CAP },
    });
    expect(res.success).toBe(true);
  });
});
