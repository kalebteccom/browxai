// What the HAR scrub reports (`har-scrub.ts`), and the lines the agent reads
// about it on `stop_har` and `close_session`.

/** What `scrubHarFile` did. `discarded` is set when the HAR could not be
 *  scrubbed and was deleted instead, with its sidecar files. */
export interface HarScrubResult {
  scrubbed: boolean;
  reason?: "missing" | "zip" | "unscrubbable";
  discarded?: {
    bytes: number;
    why: string;
    sidecars: number;
    deleted: boolean;
    /** Sidecar files kept because another HAR in the directory names them, or
     *  may. */
    kept?: number;
    /** Set when every sidecar was kept, because it could not be told which
     *  ones another recording in the directory uses. */
    keptUnsure?: true;
    /** Set when the HAR could not be read to its end, so sidecar files it names
     *  may be left as they were recorded. */
    sidecarsUnlisted?: true;
    /** Kept ones that could not be masked. */
    keptUnmasked?: string[];
    /** Kept ones whose mode could not be made owner-only. */
    notOwnerOnly?: string[];
    /** Ones only this HAR names that could not be deleted. */
    undeleted?: string[];
  };
  /** Sidecar files the scrub could not mask. The HAR itself was scrubbed. */
  sidecarFailures?: SidecarFailure[];
  /** The HAR and its sidecar files, by name, whose mode could not be made
   *  owner-only. */
  notOwnerOnly?: string[];
}

/** A sidecar file whose body could not be masked, and what became of it. */
export interface SidecarFailure {
  name: string;
  why: string;
  /** `deleted`: gone, with the values it held. `needed`: kept, because another
   *  HAR or a running recording in the directory names it, or may. `stuck`: it
   *  could not be deleted either. */
  left: "deleted" | "needed" | "stuck";
}

const quoted = (names: string[]): string => names.map((n) => `"${n}"`).join(", ");

const notOwnerOnly = (names: string[]): string =>
  `${quoted(names)} could not be made owner-only, so other users on this host may be able to read them: change their owner to the user browxai runs as, or delete them`;

/** The agent-facing line for a HAR that was deleted unscrubbed. */
export function harDiscardWarning(
  path: string,
  d: NonNullable<HarScrubResult["discarded"]>,
): string {
  const files = d.sidecars > 0 ? `, with ${d.sidecars} sidecar file(s)` : "";
  const what = d.deleted
    ? `HAR "${path}" (${d.bytes} bytes) could not be scrubbed (${d.why}), so it was deleted${files}: it held unscrubbed cookie and authorization headers. Record a shorter window or with content:"omit".`
    : `HAR "${path}" (${d.bytes} bytes) could not be scrubbed (${d.why}) and could not be deleted either. It holds unscrubbed cookie and authorization headers: delete it.`;
  const kept = !d.kept
    ? ""
    : d.keptUnsure
      ? ` ${d.kept} sidecar file(s) were kept, because another recording in the directory may use them: delete them if none does.`
      : ` ${d.kept} sidecar file(s) another HAR also uses were kept.`;
  const unlisted = d.sidecarsUnlisted
    ? " It could not be read to its end, so sidecar files next to it may be unmasked: check or delete them."
    : "";
  const unmasked = d.keptUnmasked
    ? ` ${quoted(d.keptUnmasked)} could not be masked and may hold secrets in clear: delete them once nothing needs them.`
    : "";
  const undeleted = d.undeleted
    ? ` ${quoted(d.undeleted)} could not be deleted and may hold secrets in clear: delete them.`
    : "";
  const loose = d.notOwnerOnly ? ` ${notOwnerOnly(d.notOwnerOnly)}.` : "";
  return what + kept + unmasked + loose + undeleted + unlisted;
}

const LEFT: Record<SidecarFailure["left"], string> = {
  deleted: "could not be masked, so they were deleted: the HAR has no body for them",
  needed:
    "could not be masked and were kept, because another HAR or a running recording in the directory may need them. They may hold secrets in clear: delete them once nothing needs them",
  stuck: "could not be masked or deleted and may hold secrets in clear: delete them",
};

/** The agent-facing line for a scrubbed HAR with a sidecar file that is not as
 *  it should be, or null when there is none. */
export function harScrubWarning(path: string, r: HarScrubResult): string | null {
  const parts: string[] = [];
  for (const left of ["deleted", "needed", "stuck"] as const) {
    const those = (r.sidecarFailures ?? []).filter((f) => f.left === left);
    if (those.length === 0) continue;
    const list = those.map((f) => `"${f.name}" (${f.why})`).join(", ");
    parts.push(`its sidecar file(s) ${list} ${LEFT[left]}`);
  }
  if (r.notOwnerOnly) parts.push(notOwnerOnly(r.notOwnerOnly));
  return parts.length > 0 ? `HAR "${path}" was scrubbed, but ${parts.join(". Also, ")}.` : null;
}

/** Names listed in one leftover warning; the rest are counted. */
const LEFTOVER_NAMES = 5;

/** The agent-facing line for files in the workspace's `har/` directory that a
 *  new session could not make owner-only, or null when there is none. */
export function harLeftoverWarning(names: string[]): string | null {
  if (names.length === 0) return null;
  const more = names.length - LEFTOVER_NAMES;
  const list = quoted(names.slice(0, LEFTOVER_NAMES)) + (more > 0 ? ` and ${more} more` : "");
  return `${names.length} file(s) left in the workspace's har/ directory could not be made owner-only (${list}), so other users on this host may be able to read them. Change their owner to the user browxai runs as, or delete them.`;
}
