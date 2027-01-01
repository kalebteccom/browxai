// The pending-prompt hold, run once for every tool by the `register` wrapper.
//
// While `await_human` waits on a session, that session belongs to the person:
// every tool that can dispatch input to it, navigate it or run script in it
// refuses with `human-prompt-pending`. Playwright's clicks and key presses go
// through CDP `Input.dispatch*`, which the renderer marks trusted, so without
// the hold the agent could press a control meant for the person. Reads still
// run, so the agent can watch the page while it waits.
//
// Which tools are held is derived the same way as the attached-session hold
// (`byob-hold.ts`): from the capability each tool declares at `host.register`.
// A tool under a held capability that changes nothing in the browser already
// opts out of that hold with `byobConfirm: false`, and is not held here either.
// `humanHold` at the registration overrides both. Every path into a handler
// runs through the wrapper: the MCP wire, `batch` and the composing tools, the
// SDK transports and `browxai serve`. Plugin tools get the same check from
// `plugin-runtime.ts`, and their `api.callTool` lands on core wrappers.
// `test/architecture/human-hold-completeness.test.ts` pins the classification.

import type { RefusalCode } from "../util/refusal-code.js";
import { DEFAULT_SESSION_ID } from "../session/registry.js";
import type { PendingHumanPrompt, SessionEntry } from "../session/session-entry-types.js";
import type { Capability } from "../util/capabilities.js";
import { BYOB_HOLD_CAPABILITIES } from "./byob-hold.js";
import type { ToolResponse } from "./host.js";
import { jsonResult } from "./json-result.js";

/** Error prefix of the refusal while a prompt is pending. */
export const HUMAN_PROMPT_PENDING = "human-prompt-pending";

/** Capabilities whose tools can put input into a session, move it, or run code
 *  in it. The attached-session set, plus the native device and desktop tools,
 *  which drive OS-level input in their sessions. */
export const HUMAN_HOLD_CAPABILITIES: ReadonlySet<Capability> = new Set<Capability>([
  ...BYOB_HOLD_CAPABILITIES,
  "native-device",
  "native-desktop",
]);

/** Whether a tool refuses while a prompt is pending on its session. */
export function humanHeld(
  capability: Capability | undefined,
  def: { humanHold?: boolean | undefined; byobConfirm?: boolean | undefined },
): boolean {
  if (def.humanHold !== undefined) return def.humanHold;
  if (def.byobConfirm === false) return false;
  return capability !== undefined && HUMAN_HOLD_CAPABILITIES.has(capability);
}

/** Whether a plugin tool refuses: any capability its plugin declared is held. */
export function pluginHumanHeld(capabilities: readonly string[]): boolean {
  return capabilities.some((c) => HUMAN_HOLD_CAPABILITIES.has(c as Capability));
}

/** Record a pending prompt on `entry`. Returns the release, which the caller
 *  runs in a `finally` so a timeout, an answer, an abort or a cancel all end
 *  the hold. */
export function beginHumanPrompt(entry: SessionEntry, prompt: PendingHumanPrompt): () => void {
  const pending = (entry.humanPending ??= []);
  pending.push(prompt);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const i = pending.indexOf(prompt);
    if (i >= 0) pending.splice(i, 1);
  };
}

/** The session a call names. Every held tool takes it as `session`. */
function sessionArg(args: unknown): string {
  if (typeof args === "object" && args !== null) {
    const session = (args as { session?: unknown }).session;
    if (typeof session === "string") return session;
  }
  return DEFAULT_SESSION_ID;
}

/** The session a call acts on: its `session` argument, else the default. */
export function sessionOf(args: unknown): string {
  return sessionArg(args);
}

/**
 * The refusal for a held tool's call, or null when its session has no pending
 * prompt. Reads the session without creating it: a session that is not open
 * has no prompt.
 */
export function holdForHuman(
  toolName: string,
  args: unknown,
  peek: (id: string) => SessionEntry | undefined,
): ToolResponse | null {
  const session = sessionArg(args);
  const pending = peek(session)?.humanPending?.[0];
  if (!pending) return null;
  return jsonResult({
    ok: false,
    tool: toolName,
    error: `${HUMAN_PROMPT_PENDING}: a person is answering an await_human prompt on session "${session}"`,
    refusalCode: HUMAN_PROMPT_PENDING satisfies RefusalCode,
    humanKind: pending.kind,
    session,
    hint: "While await_human waits, the session's input, navigation and script tools refuse so only the person acts on the page. Read tools (snapshot, screenshot, find) still run. Wait for the await_human call to return, or cancel it.",
  });
}
