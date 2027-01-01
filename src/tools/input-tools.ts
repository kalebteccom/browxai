import { withDeadline } from "../util/deadline.js";
import { mouseAction } from "../page/gestures.js";
import {
  snapshotProfile,
  restoreProfile,
  snapshotProfileDir,
} from "../session/profile-snapshot.js";
import { profileCopyRefusal } from "../session/profile-guard.js";
import { clearSnapshotLeftovers } from "../session/seal-leftovers.js";
import { SESSION_ARG } from "./schemas.js";
import { gestureErrorResponse, gestureResponse } from "./gesture-envelope.js";
import type { GateHost, ToolHost, ToolResponse } from "./host.js";
import type { TouchPhase } from "../page/action-substrate.js";
import { requirePlaywrightPage } from "../engine/index.js";
import { errorResult, jsonResult } from "./json-result.js";
import { fileWriteGate } from "./file-write-gate.js";

/** The second capability a profile checkpoint tool needs beyond `human`, or
 *  null. `profile_snapshot` copies a profile into the workspace, so it needs
 *  `file-io`. `profile_restore` replaces a profile's cookies and storage, as
 *  `open_session({storageState})` seeds them, so it needs `action`. */
function profileArmRefusal(
  gateCheck: GateHost["gateCheck"],
  tool: "profile_snapshot" | "profile_restore",
): ToolResponse | null {
  if (tool === "profile_snapshot") {
    return fileWriteGate(gateCheck, tool, "a copy of the profile directory");
  }
  const reason = "profile_restore replaces a profile's cookies and storage with a snapshot's";
  return gateCheck(tool, ["action"], reason);
}

/**
 * Low-level input primitives: the raw mouse pipeline (mouse_down / mouse_move /
 * mouse_up), the CDP touch pipeline (touch_start / touch_move / touch_end), and
 * the profile checkpoint pair (profile_snapshot / profile_restore). Every block
 * is registered through the shared `ToolHost` seam; the host owns the closures
 * (gate, engine-gate, entry) and the registry/workspace state, this module owns
 * the registrations.
 */
export function registerInputTools(host: ToolHost): void {
  const { z, register, gateCheck, entryFor, actionsFor, cfgActionTimeout, registry, workspace } =
    host;

  const coordBound = () => z.number().finite().min(-1_000_000).max(1_000_000);

  // A *factory* — each call returns a fresh schema instance. Reusing one
  // shared instance across `from`/`to`/`target` made zod-to-json-schema emit a
  // `$ref` for the repeats, which some MCP schema viewers render wrong (the
  // reported `drag.to.coords` showing as `string`). Distinct instances → no
  // `$ref` dedup → every field renders identically.
  for (const act of ["mouse_down", "mouse_move", "mouse_up"] as const) {
    const requiresCoords = act === "mouse_move";
    register(
      act,
      {
        // mouse_down / mouse_move / mouse_up — low-level pointer dispatch.
        capability: "action",
        description: `Send one low-level mouse ${act.slice(6)} for custom gestures the higher-level tools don't cover (scrub and trim handles). Use \`drag\` for a whole press, move, release. ${requiresCoords ? "Requires `coords` (viewport CSS px; screenshot pixels in a native app)." : "`coords` is optional (viewport CSS px; screenshot pixels in a native app): the pointer moves there first when given, else the event fires at its current position."}`,
        inputSchema: {
          coords: requiresCoords
            ? z.object({ x: coordBound(), y: coordBound() }).describe("Viewport point in CSS px.")
            : z
                .object({ x: coordBound(), y: coordBound() })
                .optional()
                .describe("Viewport point in CSS px."),
          ...SESSION_ARG,
        },
      },
      async ({ coords, session }) => {
        const g = gateCheck(act);
        if (g) return g;
        const e = await entryFor(session);
        try {
          const phase = act.slice(6) as "down" | "move" | "up";
          const actions = actionsFor?.(e);
          if (!actions?.mouse) {
            const pg = host.subInterfaceGate?.(act, "page", e);
            if (pg) return pg;
          }
          const r = await withDeadline(
            actions?.mouse
              ? actions.mouse(phase, coords)
              : mouseAction(requirePlaywrightPage(e.session), phase, coords),
            cfgActionTimeout(),
            act,
          );
          return jsonResult(r);
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  }

  // ---------- Touch + multi-touch gestures ----------
  //
  // NOT `deep: true`. These three carried the flag until RFC 0009 P3, which made
  // the engine gate refuse them before the substrate was consulted — and touch is
  // the PRIMARY input on the native targets of RFC 0008, where CDP is absent. So
  // the flag retired and the refusal moved onto `ActionSubstrate.gesture`, which
  // keys on the session's CDP accessor. Firefox, WebKit and Safari refuse exactly
  // as before, with the same `error` line and the same envelope; an engine that
  // can dispatch touch by other means now reaches it.
  //
  // A separate dispatch pipeline from the `mouse_*` family. CDP
  // `Input.dispatchTouchEvent` is the touch sibling of `dispatchMouseEvent`;
  // mobile-default apps and canvas apps wire touch handlers that the mouse
  // pipeline does NOT reach. Touch events do not auto-fire mouse events
  // (browsers MAY synthesize mouse events from touchend, but it's app-policy
  // via `touch-action` / `preventDefault`); an agent that needs both must
  // dispatch both. The `identifier` field is the DOM-side
  // TouchEvent.changedTouches[].identifier — distinct ids for distinct
  // fingers across a multi-touch sequence (default 1).
  for (const act of ["touch_start", "touch_move", "touch_end"] as const) {
    const requiresCoords = act !== "touch_end";
    register(
      act,
      {
        // touch_start / touch_move / touch_end — the touch pipeline, refused by
        // the action substrate on an engine that cannot dispatch it.
        capability: "action",
        description:
          `Send one touch ${act.slice(6)} through CDP Input.dispatchTouchEvent, for apps that listen for touch events (mobile-first UIs, canvas, maps, drawing widgets). Use \`gesture_swipe\` or \`gesture_pinch\` for common gestures and these three to script your own. ${requiresCoords ? "`coords` is required (viewport CSS px)." : "`coords` is optional; when omitted it sends an empty touchPoints[] (all fingers up)."} ` +
          "`identifier` (default 1) maps to `TouchEvent.changedTouches[].identifier`: use a distinct id per finger for multi-touch. Touch events do not fire mouse events, and the `mouse_*` tools do not fire touch events.",
        inputSchema: {
          coords: requiresCoords
            ? z.object({ x: coordBound(), y: coordBound() }).describe("Viewport point in CSS px.")
            : z
                .object({ x: coordBound(), y: coordBound() })
                .optional()
                .describe(
                  "Viewport point in CSS px. Omit to send an empty touchPoints[] (all fingers up).",
                ),
          identifier: z
            .number()
            .int()
            .nonnegative()
            .max(2_147_483_647)
            .optional()
            .describe(
              "Touch identifier (default 1). Use a distinct value per finger for multi-touch.",
            ),
          ...SESSION_ARG,
        },
      },
      async ({ coords, identifier, session }) => {
        const g = gateCheck(act);
        if (g) return g;
        const e = await entryFor(session);
        try {
          return gestureResponse(
            await withDeadline(
              actionsFor(e).gesture({
                kind: "touch",
                phase: act.slice(6) as TouchPhase,
                coords,
                identifier,
              }),
              cfgActionTimeout(),
              act,
            ),
          );
        } catch (err) {
          return gestureErrorResponse(err);
        }
      },
    );
  }

  for (const action of ["profile_snapshot", "profile_restore"] as const) {
    register(
      action,
      {
        // profile_snapshot / profile_restore: human coordination primitives.
        // Each adds a second capability in the handler (`profileArmRefusal`).
        capability: "human",
        description:
          action === "profile_snapshot"
            ? 'Copy a persistent profile directory into a named snapshot under `<workspace>/profile-snapshots/`, to checkpoint a clean authenticated state before a destructive test. Restore it with `profile_restore`. `profile` defaults to "default". Every session must be closed first (use `list_sessions` and `close_sessions`), because copying a live profile directory corrupts it. A profile that a starting session or a Chrome outside the server holds is refused with `profile-in-use`. When the operator configured an at-rest key, each file in the snapshot is encrypted and the result says `encrypted: true`. Requires the `file-io` capability (off by default).'
            : "Restore a named profile snapshot over a profile directory, to reset to a clean checkpoint between destructive runs. Every session must be closed first (use `list_sessions` and `close_sessions`). A profile that a starting session or a Chrome outside the server holds is refused with `profile-in-use`. A snapshot that `profile_snapshot` did not write, or whose files changed since, is refused: each snapshot carries a signed manifest. Needs the `action` capability.",
        inputSchema: {
          snapshot: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/)
            .refine((s) => !s.includes(".."), 'snapshot name must not contain ".."')
            .describe("Snapshot name (letters/digits/._- only)."),
          profile: z
            .string()
            .min(1)
            .max(128)
            .optional()
            .describe(
              'Profile to snapshot/restore. Default "default" (the default session\'s profile: BROWX_DEFAULT_PROFILE when set, else <workspace>/profile); else a named profile under <workspace>/profiles/.',
            ),
        },
      },
      async ({ snapshot, profile }) => {
        const g = gateCheck(action);
        if (g) return g;
        const arm = profileArmRefusal(gateCheck, action);
        if (arm) return arm;
        if (registry.list().length > 0) {
          return jsonResult({
            ok: false,
            error: `${action}: close all sessions first (close_sessions({all:true})), because copying a profile directory while Chromium has it open corrupts it.`,
            openSessions: registry.list().map((s) => s.id),
          });
        }
        try {
          const inUse = profileCopyRefusal(
            action,
            registry.profiles,
            snapshotProfileDir(workspace.root, profile, workspace.defaultProfile()),
          );
          if (inUse) return jsonResult({ ok: false, error: inUse });
          clearSnapshotLeftovers(workspace.root);
          const r =
            action === "profile_snapshot"
              ? snapshotProfile(workspace.root, profile, snapshot, workspace.defaultProfile())
              : restoreProfile(workspace.root, profile, snapshot, workspace.defaultProfile());
          return jsonResult(r);
        } catch (err) {
          return errorResult(err);
        }
      },
    );
  }
}
