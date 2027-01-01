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

  it("rejects oversized redaction, maskSelectors, and dir values", () => {
    expect(
      inputSchema.safeParse({
        flowName: "checkout",
        replay: { redaction: { headers: Array.from({ length: 129 }, () => "x-a") } },
      }).success,
    ).toBe(false);
    expect(
      inputSchema.safeParse({
        flowName: "checkout",
        replay: { redaction: { bodyPaths: ["a".repeat(257)] } },
      }).success,
    ).toBe(false);
    expect(
      inputSchema.safeParse({
        flowName: "checkout",
        replay: { maskSelectors: Array.from({ length: 129 }, () => ".secret") },
      }).success,
    ).toBe(false);
    expect(
      inputSchema.safeParse({
        flowName: "checkout",
        replay: { dir: "d".repeat(513) },
      }).success,
    ).toBe(false);
  });
});

describe("recording lifecycle error handling", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;

  function setupHandlers(entry: {
    recorder: { start: (name: string) => unknown; end: () => unknown; annotate: () => unknown };
    replay: {
      start: (opts: unknown, ws: unknown) => Promise<unknown>;
      end: (ws: unknown) => Promise<unknown>;
      abort: () => Promise<void>;
      active: () => boolean;
      annotate: () => void;
    };
  }) {
    const handlers: Record<string, Handler> = {};
    const host = {
      z,
      register: (name: string, _meta: unknown, handler: Handler) => {
        handlers[name] = handler;
      },
      gateCheck: () => undefined,
      entryFor: async () => entry,
      workspace: {
        root: "/tmp/unused",
        sub: () => "/tmp/unused",
        defaultProfile: () => "/tmp/unused",
      },
    } as unknown as RegisterHost & GateHost & SessionHost & ServerServicesHost & ConfigHost;
    registerFormsRecordingModeTools(host);
    return handlers;
  }

  const parse = (res: { content: Array<{ text: string }> }) =>
    JSON.parse(res.content[0]!.text) as Record<string, unknown>;

  it("leaves recorder untouched when replay.start fails", async () => {
    let recorderStarted = false;
    const handlers = setupHandlers({
      recorder: {
        start: () => {
          recorderStarted = true;
          return { ok: true, name: "f" };
        },
        end: () => ({ name: "f", yaml: "", stepCount: 0 }),
        annotate: () => ({ ok: true }),
      },
      replay: {
        start: async () => {
          throw new Error("replay path escape");
        },
        end: async () => ({}),
        abort: async () => undefined,
        active: () => false,
        annotate: () => undefined,
      },
    });
    const out = parse(
      await handlers.start_recording!({ flowName: "checkout", replay: { dir: "../escape" } }),
    );
    expect(out.ok).toBe(false);
    expect(String(out.error)).toContain("replay path escape");
    expect(recorderStarted).toBe(false);
  });

  it("aborts replay when recorder.start throws after replay.start succeeds", async () => {
    let aborted = 0;
    const handlers = setupHandlers({
      recorder: {
        start: () => {
          throw new Error("recorder failed");
        },
        end: () => ({ name: "f", yaml: "", stepCount: 0 }),
        annotate: () => ({ ok: true }),
      },
      replay: {
        start: async () => ({ ok: true }),
        end: async () => ({}),
        abort: async () => {
          aborted++;
        },
        active: () => true,
        annotate: () => undefined,
      },
    });
    const out = parse(
      await handlers.start_recording!({ flowName: "checkout", replay: { tier: "actions" } }),
    );
    expect(out.ok).toBe(false);
    expect(aborted).toBe(1);
  });

  it("aborts active replay when end_recording fails in recorder.end", async () => {
    let aborted = 0;
    const handlers = setupHandlers({
      recorder: {
        start: () => ({ ok: true, name: "f" }),
        end: () => {
          throw new Error("end_recording: no active recording");
        },
        annotate: () => ({ ok: true }),
      },
      replay: {
        start: async () => ({ ok: true }),
        end: async () => ({}),
        abort: async () => {
          aborted++;
        },
        active: () => true,
        annotate: () => undefined,
      },
    });
    const out = parse(await handlers.end_recording!({}));
    expect(out.ok).toBe(false);
    expect(aborted).toBe(1);
  });
});
