// What `start_har` and `open_session({har})` say about `urlFilter` and about the
// headers the written file loses.

import { describe, it, expect } from "vitest";
import { z } from "zod";
import { registerSessionLifecycleTools } from "./session-lifecycle-tools.js";
import { registerStorageArtifactHarVideoTools } from "./storage-artifact-har-video-tools.js";

type Shape = Record<string, z.ZodType>;

function definitionsOf(
  registerTools: (host: never) => void,
): Record<string, { description: string; schema: Shape }> {
  const definitions: Record<string, { description: string; schema: Shape }> = {};
  registerTools({
    z,
    register: (name: string, def: { description?: string; inputSchema?: Shape }) => {
      definitions[name] = { description: def.description ?? "", schema: def.inputSchema ?? {} };
    },
  } as never);
  return definitions;
}

const startHar = definitionsOf(registerStorageArtifactHarVideoTools).start_har!;
const openHar = definitionsOf(registerSessionLifecycleTools).open_session!.schema
  .har as z.ZodOptional<z.ZodObject>;

describe("urlFilter description", () => {
  it("says it is a glob on start_har and on open_session", () => {
    const inOpen = openHar.unwrap().shape.urlFilter as z.ZodType;
    for (const field of [startHar.schema.urlFilter!, inOpen]) {
      expect(field.description).toContain("not a regex");
    }
  });
});

describe("credential headers in the HAR descriptions", () => {
  it("names every kind of header that is emptied", () => {
    for (const text of [startHar.description, openHar.description]) {
      expect(text).toContain("cookie, authorization, API key and token headers emptied");
    }
  });
});
