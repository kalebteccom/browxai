// @browxai/plugin-excalidraw — Excalidraw canvas-app adapter.
//
// Surfaces five small, useful tools over the `window.excalidrawAPI`
// global that the host page sets when embedding the Excalidraw
// component (the Excalidraw React component takes an `excalidrawAPI`
// ref callback; community deployments typically forward it to
// `window.excalidrawAPI`). Each tool routes through `eval_js`.
//
// Targeted API surface (Excalidraw 0.17+, current as of 2026-06):
//   - excalidrawAPI.getSceneElements()  → Element[]
//   - excalidrawAPI.getAppState()       → { viewBackgroundColor, viewModeEnabled, zoom, scrollX, scrollY, ... }
//   - excalidrawAPI.updateScene({elements?, appState?})
//
// When `window.excalidrawAPI` is undefined (Excalidraw not mounted, or
// the host page didn't expose the ref), every tool returns the
// structured `code:"excalidraw-not-loaded"` envelope.

interface ToolResponse {
  readonly content: ReadonlyArray<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
}

interface PluginApi {
  readonly namespace: string;
  readonly declaredCapabilities: ReadonlyArray<string>;
  registerTool(
    name: string,
    def: { description: string; inputSchema?: Record<string, unknown> | undefined },
    handler: (args: unknown) => Promise<ToolResponse>,
  ): void;
  callTool(name: string, args?: Record<string, unknown>): Promise<ToolResponse>;
  log: {
    info(msg: string, meta?: Record<string, unknown>): void;
    warn(msg: string, meta?: Record<string, unknown>): void;
    error(msg: string, meta?: Record<string, unknown>): void;
  };
}

const json = (obj: unknown): ToolResponse => ({
  content: [{ type: "text", text: JSON.stringify(obj, null, 2) }],
});

const NOT_LOADED = {
  ok: false as const,
  error:
    "Excalidraw not loaded — open the app first OR the surface is not exposed on this version of the app",
  code: "excalidraw-not-loaded" as const,
};

const badArg = (which: string) => ({
  ok: false as const,
  error: `bad-arg: missing or invalid \`${which}\``,
  code: "bad-arg" as const,
});

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const UNEXPECTED_VALUE = {
  ok: false as const,
  error: "eval_js returned unexpected value shape",
  code: "eval-failed" as const,
};

const isArray = (v: unknown): boolean => Array.isArray(v);

function parseEvalEnvelope(res: ToolResponse): { ok: boolean; value?: unknown; error?: string } {
  if (!isArray(res?.content)) {
    return { ok: false, error: "eval_js returned no text content" };
  }
  const first = res.content[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    return { ok: false, error: "eval_js returned no text content" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(first.text);
  } catch (e) {
    return { ok: false, error: `eval_js envelope parse failure: ${(e as Error).message}` };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: "eval_js returned non-object envelope" };
  }
  if (typeof parsed.ok !== "boolean") {
    return { ok: false, error: "eval_js envelope missing boolean `ok`" };
  }
  if (!parsed.ok) {
    return {
      ok: false,
      error:
        typeof parsed.error === "string" && parsed.error.length > 0
          ? parsed.error
          : "eval_js failed",
    };
  }
  return { ok: true, value: parsed.value };
}

async function runEval(
  api: PluginApi,
  expr: string,
): Promise<{ ok: true; value: unknown } | { ok: false; error: string }> {
  let res: ToolResponse;
  try {
    res = await api.callTool("eval_js", { expr });
  } catch (e) {
    return {
      ok: false,
      error: `eval_js call failed: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  const env = parseEvalEnvelope(res);
  if (!env.ok) return { ok: false, error: env.error ?? "eval_js failed" };
  return { ok: true, value: env.value };
}

async function ensureExcalidrawLoaded(api: PluginApi): Promise<ToolResponse | null> {
  const r = await runEval(
    api,
    `(typeof window !== "undefined" && typeof window.excalidrawAPI !== "undefined" && window.excalidrawAPI !== null)`,
  );
  if (!r.ok) return json({ ok: false, error: r.error, code: "eval-failed" });
  if (typeof r.value !== "boolean") return json(UNEXPECTED_VALUE);
  if (!r.value) return json(NOT_LOADED);
  return null;
}

/**
 * Page-side object literal with every field Excalidraw keeps on an element, at
 * the values its own element factory uses. `updateScene` stores elements as
 * given and the canvas renderer reads these fields without a check, so an
 * element that misses one stops the scene from drawing. `seed` is the caller's
 * element in the surrounding expression.
 */
const ELEMENT_DEFAULTS = `Object.assign(
        {
          angle: 0, strokeColor: "#1e1e1e", backgroundColor: "transparent", fillStyle: "solid",
          strokeWidth: 2, strokeStyle: "solid", roughness: 1, opacity: 100, groupIds: [],
          frameId: null, index: null, roundness: null,
          seed: Math.floor(Math.random() * 2147483647) + 1,
          version: 1, versionNonce: 0, isDeleted: false, boundElements: null,
          updated: Date.now(), link: null, locked: false,
        },
        seed.type === "text" && {
          text: "", originalText: seed.text || "", fontSize: 20, fontFamily: 1, textAlign: "left",
          verticalAlign: "top", containerId: null, lineHeight: 1.25, autoResize: true,
        },
        (seed.type === "line" || seed.type === "arrow") && {
          points: [[0, 0], [seed.width, seed.height]], lastCommittedPoint: null, startBinding: null,
          endBinding: null, startArrowhead: null, endArrowhead: seed.type === "arrow" ? "arrow" : null,
        },
        seed.type === "arrow" && { elbowed: false },
        seed.type === "freedraw" && {
          points: [[0, 0], [seed.width, seed.height]], pressures: [], simulatePressure: true,
          lastCommittedPoint: null,
        },
        seed.type === "image" && { status: "pending", fileId: null, scale: [1, 1], crop: null },
        (seed.type === "frame" || seed.type === "magicframe") && { name: null },
      )`;

export const handlers = {
  /** `excalidraw.get_scene_state()` → `{ok, elements:[...], appState:{...}}`. */
  async get_scene_state(api: PluginApi, _args: unknown): Promise<ToolResponse> {
    const notReady = await ensureExcalidrawLoaded(api);
    if (notReady) return notReady;
    const expr = `(() => {
      const a = window.excalidrawAPI;
      const els = (a.getSceneElements ? a.getSceneElements() : []) || [];
      const st = (a.getAppState ? a.getAppState() : {}) || {};
      return {
        elements: els.map(e => ({
          id: e.id,
          type: e.type,
          x: e.x,
          y: e.y,
          width: e.width,
          height: e.height,
        })),
        appState: {
          viewBackgroundColor: st.viewBackgroundColor,
          viewModeEnabled: !!st.viewModeEnabled,
          zoom: st.zoom,
        },
      };
    })()`;
    const r = await runEval(api, expr);
    if (!r.ok) return json({ ok: false, error: r.error, code: "eval-failed" });
    if (!isRecord(r.value)) return json(UNEXPECTED_VALUE);
    return json({ ...r.value, ok: true });
  },

  /** `excalidraw.get_viewport()` → `{ok, scrollX, scrollY, zoom}`. */
  async get_viewport(api: PluginApi, _args: unknown): Promise<ToolResponse> {
    const notReady = await ensureExcalidrawLoaded(api);
    if (notReady) return notReady;
    const expr = `(() => {
      const a = window.excalidrawAPI;
      const st = (a.getAppState ? a.getAppState() : {}) || {};
      const zoomVal = st.zoom && typeof st.zoom === "object" ? st.zoom.value : st.zoom;
      return { scrollX: st.scrollX || 0, scrollY: st.scrollY || 0, zoom: zoomVal || 1 };
    })()`;
    const r = await runEval(api, expr);
    if (!r.ok) return json({ ok: false, error: r.error, code: "eval-failed" });
    if (!isRecord(r.value)) return json(UNEXPECTED_VALUE);
    return json({ ...r.value, ok: true });
  },

  /** `excalidraw.add_element({type, x, y, width, height, ...})` — append via updateScene. */
  async add_element(api: PluginApi, args: unknown): Promise<ToolResponse> {
    const a = (args ?? {}) as Record<string, unknown>;
    if (typeof a.type !== "string" || a.type.length === 0) return json(badArg("type"));
    if (!isFiniteNumber(a.x)) return json(badArg("x"));
    if (!isFiniteNumber(a.y)) return json(badArg("y"));
    if (!isFiniteNumber(a.width)) return json(badArg("width"));
    if (!isFiniteNumber(a.height)) return json(badArg("height"));
    const notReady = await ensureExcalidrawLoaded(api);
    if (notReady) return notReady;
    const elementJson = JSON.stringify(a);
    const expr = `(() => {
      const apiRef = window.excalidrawAPI;
      const before = (apiRef.getSceneElements ? apiRef.getSceneElements() : []) || [];
      const seed = ${elementJson};
      // Excalidraw needs every element to carry a stable id; mint one
      // if the caller didn't supply it. The crypto.randomUUID() path
      // matches what Excalidraw itself does on internal creation.
      const id = seed.id || (typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : "el-" + Date.now() + "-" + Math.random().toString(36).slice(2));
      const newEl = Object.assign(${ELEMENT_DEFAULTS}, seed, { id });
      apiRef.updateScene({ elements: before.concat([newEl]) });
      return { elementId: id };
    })()`;
    const r = await runEval(api, expr);
    if (!r.ok) return json({ ok: false, error: r.error, code: "eval-failed" });
    if (
      !isRecord(r.value) ||
      typeof r.value.elementId !== "string" ||
      r.value.elementId.length === 0
    )
      return json(UNEXPECTED_VALUE);
    return json({ ok: true, elementId: r.value.elementId });
  },

  /** `excalidraw.delete_element({elementId})` — updateScene without that element. */
  async delete_element(api: PluginApi, args: unknown): Promise<ToolResponse> {
    const a = (args ?? {}) as { elementId?: unknown };
    if (typeof a.elementId !== "string" || a.elementId.length === 0)
      return json(badArg("elementId"));
    const notReady = await ensureExcalidrawLoaded(api);
    if (notReady) return notReady;
    const id = JSON.stringify(a.elementId);
    const expr = `(() => {
      const apiRef = window.excalidrawAPI;
      const before = (apiRef.getSceneElements ? apiRef.getSceneElements() : []) || [];
      const after = before.filter(e => e.id !== ${id});
      apiRef.updateScene({ elements: after });
      return { removed: before.length - after.length };
    })()`;
    const r = await runEval(api, expr);
    if (!r.ok) return json({ ok: false, error: r.error, code: "eval-failed" });
    if (!isRecord(r.value) || !isFiniteNumber(r.value.removed)) return json(UNEXPECTED_VALUE);
    if (r.value.removed === 0)
      return json({
        ok: false,
        error: `element not found: ${a.elementId}`,
        code: "element-not-found",
      });
    return json({ ok: true, elementId: a.elementId });
  },

  /** `excalidraw.set_scroll({scrollX, scrollY})` — updateScene with appState. */
  async set_scroll(api: PluginApi, args: unknown): Promise<ToolResponse> {
    const a = (args ?? {}) as { scrollX?: unknown; scrollY?: unknown };
    if (!isFiniteNumber(a.scrollX)) return json(badArg("scrollX"));
    if (!isFiniteNumber(a.scrollY)) return json(badArg("scrollY"));
    const notReady = await ensureExcalidrawLoaded(api);
    if (notReady) return notReady;
    const expr = `(() => {
      const apiRef = window.excalidrawAPI;
      const cur = (apiRef.getAppState ? apiRef.getAppState() : {}) || {};
      apiRef.updateScene({ appState: Object.assign({}, cur, { scrollX: ${a.scrollX}, scrollY: ${a.scrollY} }) });
      return { scrollX: ${a.scrollX}, scrollY: ${a.scrollY} };
    })()`;
    const r = await runEval(api, expr);
    if (!r.ok) return json({ ok: false, error: r.error, code: "eval-failed" });
    return json({ ok: true, scrollX: a.scrollX, scrollY: a.scrollY });
  },
};

export function register(api: PluginApi): void {
  api.log.info("excalidraw plugin: registering tools", { namespace: api.namespace });

  api.registerTool(
    `${api.namespace}.get_scene_state`,
    {
      description:
        "Read `excalidrawAPI.getSceneElements()` + `excalidrawAPI.getAppState()` — returns `{ok, elements:[{id,type,x,y,width,height}], appState:{viewBackgroundColor, viewModeEnabled, zoom}}`. App-not-loaded surfaces `code:'excalidraw-not-loaded'`.",
      inputSchema: {},
    },
    (args) => handlers.get_scene_state(api, args),
  );

  api.registerTool(
    `${api.namespace}.get_viewport`,
    {
      description:
        "Derive viewport from `appState.scrollX/scrollY/zoom` — returns `{ok, scrollX, scrollY, zoom}`. App-not-loaded surfaces `code:'excalidraw-not-loaded'`.",
      inputSchema: {},
    },
    (args) => handlers.get_viewport(api, args),
  );

  api.registerTool(
    `${api.namespace}.add_element`,
    {
      description:
        "Append a scene element via `excalidrawAPI.updateScene({elements: [...existing, new]})`. Required: `type, x, y, width, height`; any extra fields are passed through to Excalidraw, and fields you leave out get its defaults (stroke, fill, font, points and so on). Returns `{ok, elementId}`, id minted via `crypto.randomUUID()` if not supplied. App-not-loaded / bad-arg surface structured errors.",
      inputSchema: {
        type: "object",
        properties: {
          type: { type: "string", description: "Element type, for example `rectangle` or `text`." },
          x: { type: "number", description: "X position, in scene coordinates." },
          y: { type: "number", description: "Y position, in scene coordinates." },
          width: { type: "number", description: "Width." },
          height: { type: "number", description: "Height." },
          id: { type: "string", description: "Element id. Minted when omitted." },
        },
        required: ["type", "x", "y", "width", "height"],
        additionalProperties: true,
      },
    },
    (args) => handlers.add_element(api, args),
  );

  api.registerTool(
    `${api.namespace}.delete_element`,
    {
      description:
        "Remove the element with `elementId` from the scene via `excalidrawAPI.updateScene`. Returns `{ok, elementId}` on success, `{code:'element-not-found'}` if the id isn't present.",
      inputSchema: {
        type: "object",
        properties: { elementId: { type: "string", description: "Id of the element to remove." } },
        required: ["elementId"],
      },
    },
    (args) => handlers.delete_element(api, args),
  );

  api.registerTool(
    `${api.namespace}.set_scroll`,
    {
      description:
        "Set `appState.scrollX/scrollY` via `excalidrawAPI.updateScene`. Returns `{ok, scrollX, scrollY}`.",
      inputSchema: {
        type: "object",
        properties: {
          scrollX: { type: "number", description: "Horizontal scroll offset." },
          scrollY: { type: "number", description: "Vertical scroll offset." },
        },
        required: ["scrollX", "scrollY"],
      },
    },
    (args) => handlers.set_scroll(api, args),
  );
}

export default register;
