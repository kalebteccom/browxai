// What `urlFilter` accepts, as the two tools that take it describe it.

import { describe, it, expect } from "vitest";
import { z } from "zod";
import { registerSessionLifecycleTools } from "./session-lifecycle-tools.js";
import { registerStorageArtifactHarVideoTools } from "./storage-artifact-har-video-tools.js";

type Shape = Record<string, z.ZodType>;

function schemasOf(registerTools: (host: never) => void): Record<string, Shape> {
  const schemas: Record<string, Shape> = {};
  registerTools({
    z,
    register: (name: string, def: { inputSchema?: Shape }) => {
      schemas[name] = def.inputSchema ?? {};
    },
  } as never);
  return schemas;
}

describe("urlFilter description", () => {
  it("says it is a glob on start_har and on open_session", () => {
    const start = schemasOf(registerStorageArtifactHarVideoTools).start_har!;
    const open = schemasOf(registerSessionLifecycleTools).open_session!;
    const har = (open.har as z.ZodOptional<z.ZodObject>).unwrap();
    for (const field of [start.urlFilter!, har.shape.urlFilter as z.ZodType]) {
      expect(field.description).toContain("not a regex");
    }
  });
});
