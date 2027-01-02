import { withDeadline } from "../util/deadline.js";
import {
  CANVAS_MAX_DIMENSION,
  GESTURE_CHAIN_MAX_STEPS,
  GESTURE_CHAIN_MAX_WAIT_MS,
  canvasCapture,
  canvasDiff,
  canvasScreenToWorld,
  canvasWorldToScreen,
  noAdapterError,
  runGestureChain,
  type CanvasDiffArgs,
  type CanvasDiffRegion,
  type CanvasDiffResult,
  type GestureChainStep,
} from "../page/canvas.js";
import { SESSION_ARG } from "./schemas.js";
import { jsonResultWithEstimate, jsonToolResult } from "./json-result.js";
import type { ToolHost } from "./host.js";
import { requirePlaywrightPage } from "../engine/index.js";
import { docsUrl } from "../util/docs-links.js";

const CANVAS_REF_RE = /^[A-Za-z0-9_-]+$/;
const MAX_CANVAS_DIFF_PIXELS = 16_777_216; // 4096x4096 RGBA (64 MiB raw)
const MAX_CANVAS_DIFF_BASE64_CHARS = 90_000_000; // fits 4096x4096 RGBA base64 (89,478,488 chars)
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isValidBase64(value: string): boolean {
  return (
    value.length <= MAX_CANVAS_DIFF_BASE64_CHARS && value.length % 4 === 0 && BASE64_RE.test(value)
  );
}

function canvasDiffFail(code: string, error: string): CanvasDiffResult {
  const zero = { changedPixelCount: 0, changedBytes: 0, percentageChanged: 0 };
  return { ok: false, ...zero, bboxOfChanges: null, warnings: [], code, error };
}

function isValidDim(n: number | undefined): boolean {
  return n === undefined || (Number.isInteger(n) && n > 0 && n <= CANVAS_MAX_DIMENSION);
}

function isValidRegion(r: CanvasDiffRegion | undefined): boolean {
  if (r === undefined) return true;
  if (typeof r !== "object" || r === null) return false;
  return [r.x, r.y, r.w, r.h].every(Number.isFinite) && r.w >= 0 && r.h >= 0;
}

function validateDiffArgs(args: CanvasDiffArgs): CanvasDiffResult | null {
  const { width: w, height: h, beforeBase64: before, afterBase64: after, region } = args;
  if (!isValidDim(w) || !isValidDim(h)) {
    return canvasDiffFail(
      "bad-dimensions",
      `canvas_diff: size must be 1..${CANVAS_MAX_DIMENSION}.`,
    );
  }
  if (w !== undefined && h !== undefined && w * h > MAX_CANVAS_DIFF_PIXELS) {
    return canvasDiffFail(
      "too-large",
      `canvas_diff: ${w}x${h} exceeds ${MAX_CANVAS_DIFF_PIXELS}px.`,
    );
  }
  if (typeof before !== "string" || typeof after !== "string") {
    return canvasDiffFail("decode-failed", "canvas_diff: base64 inputs must be strings.");
  }
  if (!isValidBase64(before) || !isValidBase64(after)) {
    return canvasDiffFail("decode-failed", "canvas_diff: malformed or oversized base64 input.");
  }
  if (!isValidRegion(region)) {
    return canvasDiffFail(
      "invalid-region",
      "canvas_diff: region requires finite coords, w/h >= 0.",
    );
  }
  return null;
}

function invalidStep(error: string): { ok: false; code: string; error: string } {
  return { ok: false, code: "invalid-step", error };
}

const isArray = (v: unknown): boolean => Array.isArray(v);

function validateGestureChainMs(
  steps: readonly GestureChainStep[],
  timeoutMs: number,
): { ok: false; code: string; error: string } | null {
  if (!isArray(steps) || steps.length > GESTURE_CHAIN_MAX_STEPS) return null;
  let totalMs = 0;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step || typeof step.ms !== "number") continue;
    if (!Number.isFinite(step.ms) || step.ms < 0) {
      return invalidStep(`gesture_chain: step[${i}] ms must be a finite non-negative number.`);
    }
    if (step.kind !== "wait" && step.ms > GESTURE_CHAIN_MAX_WAIT_MS) {
      return invalidStep(`gesture_chain: step[${i}] ms must be <= ${GESTURE_CHAIN_MAX_WAIT_MS}.`);
    }
    totalMs += step.kind === "wait" ? Math.min(step.ms, GESTURE_CHAIN_MAX_WAIT_MS) : step.ms;
  }
  if (totalMs > timeoutMs) {
    return invalidStep(`gesture_chain: total ms (${totalMs}) exceeds timeout (${timeoutMs}ms).`);
  }
  return null;
}

function ensureFiniteCoords<T extends { ok: boolean }>(
  res: T,
  coords: readonly [number | undefined, number | undefined],
  label: string,
): T | { ok: false; code: string; error: string } {
  if (res.ok && (!Number.isFinite(coords[0]) || !Number.isFinite(coords[1]))) {
    return { ok: false, code: "invalid-transform", error: `${label} coordinates are not finite.` };
  }
  return res;
}

function resolveCanvasQueryTarget(
  toolHandlers: ToolHost["toolHandlers"],
  adapter: string,
  op: string,
): ToolHost["toolHandlers"][string] | undefined {
  if (!adapter || !op || PROTOTYPE_KEYS.has(adapter) || PROTOTYPE_KEYS.has(op)) return undefined;
  const targetName = `${adapter}.${op}`;
  return Object.hasOwn(toolHandlers, targetName) ? toolHandlers[targetName] : undefined;
}

/**
 * Canvas-app automation primitives.
 *
 * Five MCP tools + a pure-RGBA diff:
 *
 *   - `canvas_capture`           — framebuffer / 2D ImageData / PNG bytes.
 *   - `canvas_diff`              — pixel/region delta over RGBA captures
 *                                  (PNG inputs deferred — base64 byte
 *                                  equality only, see warnings).
 *   - `gesture_chain`            — multi-step pointer program (custom
 *                                  paint strokes, lasso paths, gestures
 *                                  the canned `drag` / `gesture_swipe`
 *                                  family doesn't cover).
 *   - `canvas_world_to_screen` + `canvas_screen_to_world` —
 *                                  affine helpers, two modes: explicit
 *                                  (caller passes transform) or
 *                                  discovery (page-side probe of common
 *                                  app globals — Figma / Tldraw /
 *                                  Excalidraw / generic).
 *   - `canvas_query`             — dispatcher to a canvas-app adapter
 *                                  plugin (landed separately).
 *
 * Capability `canvas` — off-by-default, loud-warned at boot. Same posture
 * class as `eval` / `network-body` / `secrets` / `extensions` /
 * `device-emulation` / `diagnostics`. `canvas_diff` is pure-byte math
 * and rides `read` (no canvas-pixel touch of its own).
 *
 * The primitives are app-agnostic — discovery probes common globals but
 * those are heuristic; the structured failure path tells the caller to
 * pass `transform` explicitly OR install a canvas-app adapter plugin.
 * Honours the `feedback_design_for_problem_class` rule: build for the
 * problem class (canvas-app substrate), don't hard-bind to any one app.
 *
 * BYO-vision: browxai does NOT bundle OCR or a hosted vision API.
 * `canvas_capture` is the pixel source; composition with the host
 * agent's own multimodal vision is the loop (see `docs/tool-reference.md`
 * "Canvas-app automation — BYO vision pattern").
 */
export function registerCanvasTools(host: ToolHost): void {
  const { z, register, gateCheck, entryFor, cfgActionTimeout, toolHandlers } = host;
  const b64Schema = (desc: string) => z.string().max(MAX_CANVAS_DIFF_BASE64_CHARS).describe(desc);
  const dimSchema = (axis: string) =>
    z
      .number()
      .int()
      .positive()
      .max(CANVAS_MAX_DIMENSION)
      .optional()
      .describe(`Pixel ${axis} of the captures. Required for RGBA inputs.`);
  const transformSchema = z
    .object({
      scale: z.number(),
      panX: z.number(),
      panY: z.number(),
      originX: z.number().optional(),
      originY: z.number().optional(),
    })
    .optional()
    .describe("Explicit transform. Omit to trigger heuristic discovery.");

  register(
    "canvas_capture",
    {
      capability: "canvas",
      description:
        "Extract pixels from a `<canvas>` element. Use `screenshot` for what the viewport shows and this for the canvas buffer itself. Requires the `canvas` capability (off by default) and `read`. `format`: `png` (`canvas.toDataURL`, an encoded image for a vision call), `2d-imagedata` (raw RGBA bytes through `getImageData`, for `canvas_diff` pixel math) or `webgl-framebuffer` (raw RGBA through `gl.readPixels`, flipped to top-left order like `2d-imagedata`). `ref` (a canvas from `snapshot` or `find`) or `selector` picks the canvas, and the call fails with `no-canvas` when neither finds one; with neither given, it takes the first `<canvas>` in the document. Canvases over 16384x16384 pixels are refused with a `too-large` error. A canvas tainted by cross-origin images without CORS is refused with `taint-or-encode` or `taint-or-read`. A WebGL context created without `preserveDrawingBuffer:true` may read back as zeros; this tool asks for it when it creates the context but cannot change an existing one. `canvas_diff` compares PNG inputs by byte equality only, so use `2d-imagedata` or `webgl-framebuffer` for per-pixel diffs. For app-specific data (scene-graph node bounds, layer ids, frame names), install a canvas adapter plugin and call it through `canvas_query`.",
      inputSchema: {
        ref: z
          .string()
          .optional()
          .describe(
            "Stable [eN] ref of the canvas element. Omit both `ref` and `selector` to use the first `<canvas>`.",
          ),
        selector: z
          .string()
          .optional()
          .describe("Selector for the canvas, used when `ref` is absent or finds nothing."),
        format: z
          .enum(["png", "webgl-framebuffer", "2d-imagedata"])
          .describe(
            "`png` → base64 PNG bytes (handoff to vision); `2d-imagedata` → base64 RGBA bytes (pixel math); `webgl-framebuffer` → base64 RGBA from `gl.readPixels`, flipped to top-left to match imagedata convention.",
          ),
        ...SESSION_ARG,
      },
    },
    async (args) => {
      const g = gateCheck("canvas_capture");
      if (g) return g;
      if (
        args.ref !== undefined &&
        (typeof args.ref !== "string" || !CANVAS_REF_RE.test(args.ref))
      ) {
        return jsonResultWithEstimate({
          ok: false,
          error: 'canvas_capture: `ref` must contain only ASCII letters, digits, "_" or "-".',
        });
      }
      const e = await entryFor(args.session);
      return jsonToolResult(() =>
        withDeadline(
          canvasCapture(requirePlaywrightPage(e.session), e.refs, {
            ref: args.ref,
            selector: args.selector,
            format: args.format,
          }),
          cfgActionTimeout(),
          "canvas_capture",
        ),
      );
    },
  );

  register(
    "canvas_diff",
    {
      capability: "read",
      description:
        'Compute the pixel and region delta between two captured RGBA payloads. Pure function: it does not touch the page. Inputs are base64 RGBA byte arrays from `canvas_capture({format:"2d-imagedata"})` or `canvas_capture({format:"webgl-framebuffer"})`; `width` and `height` are required for them because the bytes carry no dimensions. `region` is an optional sub-rectangle in image px (top-left origin), clamped to the image. Returns `{ ok, changedPixelCount, changedBytes, percentageChanged, bboxOfChanges:{x,y,w,h}|null, warnings[] }`; `changedBytes` sums absolute per-channel deltas, a measure of how much changed. For PNG inputs pass `inputFormat:"png"`: it compares base64 byte equality only and adds a warning. Capability `read`.',
      inputSchema: {
        beforeBase64: b64Schema(
          "Base64 RGBA bytes (or PNG when `inputFormat:'png'`) from a prior capture.",
        ),
        afterBase64: b64Schema("Base64 RGBA bytes (or PNG) from a later capture."),
        width: dimSchema("width"),
        height: dimSchema("height"),
        region: z
          .object({ x: z.number(), y: z.number(), w: z.number(), h: z.number() })
          .optional()
          .describe("Optional sub-rectangle (image px, top-left origin)."),
        inputFormat: z
          .enum(["rgba", "png"])
          .optional()
          .describe(
            "Defaults `rgba`. Pass `png` for PNG-format inputs (this cycle: base64 byte equality only + warning).",
          ),
        ...SESSION_ARG,
      },
    },
    async (args) => {
      const g = gateCheck("canvas_diff");
      if (g) return g;
      return jsonToolResult(() => {
        const invalid = validateDiffArgs(args);
        if (invalid) return invalid;
        return canvasDiff({
          beforeBase64: args.beforeBase64,
          afterBase64: args.afterBase64,
          ...(args.width !== undefined ? { width: args.width } : {}),
          ...(args.height !== undefined ? { height: args.height } : {}),
          ...(args.region ? { region: args.region } : {}),
          ...(args.inputFormat ? { inputFormat: args.inputFormat } : {}),
        });
      });
    },
  );

  register(
    "gesture_chain",
    {
      capability: "canvas",
      description:
        "Run a scripted pointer program through the Playwright mouse pipeline: a list of `down`, `move`, `up`, `wait` and `wheel` steps, for paint strokes, lasso paths, signatures and other gestures that `drag`, `double_click` and `gesture_swipe` do not cover. Requires the `canvas` capability (off by default) and `action`. Each step is `{kind, x?, y?, deltaX?, deltaY?, ms?, pointerId?}`. `down`, `up` and `move` need numeric `x` and `y`; `move` takes an optional `ms` pacing delay (minimum 5); `wait` takes `ms` (max 5000; split longer waits across calls); `wheel` needs a non-zero `deltaX` or `deltaY` and optional `x` and `y` to move the pointer first. At most 200 steps per call. `pointerId` is accepted but there is a single mouse pointer: use `touch_*` or `gesture_pinch` for multi-touch. Returns `{ ok, stepsExecuted, totalDurationMs, warnings[] }`.",
      inputSchema: {
        steps: z
          .array(
            z.object({
              kind: z.enum(["down", "move", "up", "wait", "wheel"]),
              x: z.number().optional(),
              y: z.number().optional(),
              deltaX: z.number().optional(),
              deltaY: z.number().optional(),
              ms: z.number().nonnegative().optional(),
              pointerId: z.number().int().nonnegative().optional(),
            }),
          )
          .describe("Step list. Max 200 steps; `move` floored at 5 ms; `wait` clamped at 5000 ms."),
        ...SESSION_ARG,
      },
    },
    async (args) => {
      const g = gateCheck("gesture_chain");
      if (g) return g;
      const timeoutMs = cfgActionTimeout();
      const msError = validateGestureChainMs(args.steps, timeoutMs);
      if (msError) return jsonResultWithEstimate(msError);
      const e = await entryFor(args.session);
      return jsonToolResult(() =>
        withDeadline(
          runGestureChain(requirePlaywrightPage(e.session), { steps: args.steps }),
          timeoutMs,
          "gesture_chain",
        ),
      );
    },
  );

  register(
    "canvas_world_to_screen",
    {
      capability: "canvas",
      description:
        "Convert a world-space coordinate to screen space with an affine transform. Requires the `canvas` capability (off by default) and `read`. Two modes. Explicit: pass `transform: {scale, panX, panY, originX?, originY?}`, with `screenX = (worldX + panX) * scale + originX`. Discovery: omit `transform` and a page probe looks for common app globals (`app.viewport.zoom` and `app.viewport.center` for Figma or Excalidraw, `app.scale` and `app.offset` for Tldraw, `app.transform.matrix` as a 6-element affine). Success returns `{ok, screenX, screenY, transformDiscovered, adapterHint:'figma'|'tldraw'|'excalidraw'|'generic', warnings}`; failure returns `{ok:false, code:'no-transform'}`, so pass `transform` explicitly or use a canvas adapter plugin. Discovery is heuristic: pass `transform` explicitly for anything you depend on. The inverse is `canvas_screen_to_world`.",
      inputSchema: {
        worldX: z.number().describe("World-space X coordinate."),
        worldY: z.number().describe("World-space Y coordinate."),
        ref: z
          .string()
          .optional()
          .describe("Stable canvas ref. Not used for math today; reserved for adapter dispatch."),
        selector: z
          .string()
          .optional()
          .describe(
            "Canvas selector path. Not used for math today; reserved for adapter dispatch.",
          ),
        transform: transformSchema,
        ...SESSION_ARG,
      },
    },
    async (args) => {
      const g = gateCheck("canvas_world_to_screen");
      if (g) return g;
      const e = await entryFor(args.session);
      return jsonToolResult(async () => {
        const res = await withDeadline(
          canvasWorldToScreen(requirePlaywrightPage(e.session), {
            worldX: args.worldX,
            worldY: args.worldY,
            ...(args.ref ? { ref: args.ref } : {}),
            ...(args.selector ? { selector: args.selector } : {}),
            ...(args.transform ? { transform: args.transform } : {}),
          }),
          cfgActionTimeout(),
          "canvas_world_to_screen",
        );
        return ensureFiniteCoords(
          res,
          [res.screenX, res.screenY],
          "canvas_world_to_screen: computed screen",
        );
      });
    },
  );

  register(
    "canvas_screen_to_world",
    {
      capability: "canvas",
      description:
        "Inverse of `canvas_world_to_screen`: convert a screen-space coordinate to world space. Requires the `canvas` capability (off by default) and `read`. Explicit: `transform: {scale, panX, panY, originX?, originY?}`, with `worldX = (screenX - originX) / scale - panX`. Discovery: omit `transform` and the same page probe as the forward tool runs. Success returns `{ok, worldX, worldY, transformDiscovered, adapterHint, warnings}`; failure returns `{ok:false, code:'no-transform'}`. Round-trips with `canvas_world_to_screen` under the same explicit transform, to floating-point precision.",
      inputSchema: {
        screenX: z.number().describe("Screen-space X coordinate (viewport CSS px)."),
        screenY: z.number().describe("Screen-space Y coordinate (viewport CSS px)."),
        ref: z.string().optional().describe("Stable canvas ref. Reserved for adapter dispatch."),
        selector: z
          .string()
          .optional()
          .describe("Canvas selector path. Reserved for adapter dispatch."),
        transform: transformSchema,
        ...SESSION_ARG,
      },
    },
    async (args) => {
      const g = gateCheck("canvas_screen_to_world");
      if (g) return g;
      if (
        args.transform !== undefined &&
        (!Number.isFinite(args.transform.scale) || args.transform.scale === 0)
      ) {
        return jsonResultWithEstimate({
          ok: false,
          code: "invalid-transform",
          error: "canvas_screen_to_world: `transform.scale` must be a finite non-zero number.",
        });
      }
      const e = await entryFor(args.session);
      return jsonToolResult(async () => {
        const res = await withDeadline(
          canvasScreenToWorld(requirePlaywrightPage(e.session), {
            screenX: args.screenX,
            screenY: args.screenY,
            ...(args.ref ? { ref: args.ref } : {}),
            ...(args.selector ? { selector: args.selector } : {}),
            ...(args.transform ? { transform: args.transform } : {}),
          }),
          cfgActionTimeout(),
          "canvas_screen_to_world",
        );
        return ensureFiniteCoords(
          res,
          [res.worldX, res.worldY],
          "canvas_screen_to_world: computed world",
        );
      });
    },
  );

  register(
    "canvas_query",
    {
      capability: "canvas",
      description:
        "Route a call to a canvas-app adapter plugin. `adapter` is the namespace of a loaded plugin (such as `\"figma\"`); the tool looks up `<adapter>.<op>` in the live plugin tool registry and forwards `args`. With no matching plugin it returns `{ok:false, code:'no-adapter', requestedAdapter, requestedOp}`: install `@browxai/plugin-<adapter>` (figma, tldraw or excalidraw; see " +
        docsUrl.pluginsFirstParty +
        ") and check `plugins_list`. Requires the `canvas` capability (off by default); the inner plugin tool's own capability is enforced when it is reached.",
      inputSchema: {
        adapter: z.string().describe('Plugin namespace to route to (e.g. `"figma"`).'),
        op: z
          .string()
          .describe(
            "Operation name under the plugin's namespace — combined as `<adapter>.<op>` for the registry lookup.",
          ),
        args: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Forwarded as the inner tool's args."),
        ...SESSION_ARG,
      },
    },
    async (args) => {
      const g = gateCheck("canvas_query");
      if (g) return g;
      const fn = resolveCanvasQueryTarget(toolHandlers, args.adapter, args.op);
      if (!fn) return jsonResultWithEstimate(noAdapterError(args.adapter, args.op));
      if (
        args.args &&
        Object.hasOwn(args.args, "session") &&
        args.args.session !== undefined &&
        args.args.session !== args.session
      ) {
        return jsonResultWithEstimate({
          ok: false,
          error: "canvas_query: pass `session` at the top level, not inside `args`.",
        });
      }
      // Forward through the live (wrapped) handler — this routes through
      // the plugin runtime's capability gate + metrics + diagnostics
      // wrap, identical to a direct MCP call on the inner tool.
      const inner = await fn({
        ...(args.args ?? {}),
        ...(args.session !== undefined ? { session: args.session } : {}),
      });
      return inner;
    },
  );
}
