import type { SessionEntry } from "../session/registry.js";

/** `chromiumSandbox: {on, mode, reason}` for a chromium browser browxai launched, so a
 *  session that runs with `--no-sandbox` says so in `open_session` and `list_sessions`.
 *  Absent on every other session. */
export function chromiumSandboxField(e: SessionEntry): Record<string, unknown> {
  const sandbox = e.session.chromiumSandbox;
  return sandbox ? { chromiumSandbox: { ...sandbox } } : {};
}
