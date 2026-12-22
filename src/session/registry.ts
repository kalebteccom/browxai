// session registry. Holds one isolated SessionEntry per session id;
// the "default" entry is created lazily on first browser-touching tool call
// (back-compat: every existing caller that omits `session` resolves here).
//
// Browser-agnostic by construction: the registry takes an entry `factory` and
// a `teardown`, so it's unit-testable without launching Chrome. The factory /
// teardown that actually wire Playwright live in server.ts.
//
// The per-session role-bundle TYPE catalogue (the SessionEntry sub-interfaces
// + OpenSpec) lives in `./session-entry-types.js` — split out because it grows
// for a different reason (a feature field is added) than this class (the session
// lifecycle changes). Re-exported here so every importer's path is unchanged.

import type { SessionEntry, OpenSpec } from "./session-entry-types.js";
import { holdsAskHuman } from "../policy/ask-human-guard.js";
import type { VideoRecorderState } from "../page/video-types.js";
import type { PermissionPolicy } from "./permission-policy.js";
import type { NotificationPolicy } from "./notification-policy.js";
import type { FsPickerPolicy } from "./fs-picker-policy.js";
import { ProfileClaims } from "./profile-guard.js";
import { withDeadline } from "../util/deadline.js";

// Barrel re-export — preserve the public surface: every type that used to be
// declared here stays importable from `./registry.js`.
export type {
  SessionMode,
  SessionCore,
  SessionObserveRole,
  SessionNetworkRole,
  SessionFeatureRole,
  SessionEmulationRole,
  SessionDeepRole,
  SessionHealthRole,
  SessionPolicyRole,
  SessionDeviceRole,
  SessionCaptureRole,
  SessionEntry,
  OpenSpec,
} from "./session-entry-types.js";

export const DEFAULT_SESSION_ID = "default";

/** Maximum closed-session finalized video records retained for post-close `get_video`. */
const MAX_CLOSED_VIDEO_RECORDS = 64;

/** Longest a reopen waits for the last session of that name to finish closing. Past
 *  the slowest teardown: a HAR that needs its write deadline, then a browser killed
 *  after Playwright's 30 seconds. */
const REOPEN_WAIT_MS = 60_000;

/** The `ask-human` policies a session name held when it last closed. Only the
 *  policies that held something for a human are present. */
export interface HeldAskHuman {
  /** The persistent profile directory the session ran on, when it had one. A
   *  different name launched on it would reuse the same cookies and login state. */
  profileDir?: string;
  permission?: PermissionPolicy;
  notification?: NotificationPolicy;
  fsPicker?: FsPickerPolicy;
}

/** The `ask-human` policies a live entry holds right now, or undefined when it
 *  holds none. Reads the live policy state, so a policy moved off `ask-human`
 *  under `human-gate-override` is no longer held. */
function heldBy(e: SessionEntry): HeldAskHuman | undefined {
  const perm = e.permission.current();
  const notif = e.notification.current();
  const pick = e.fsPicker.current();
  const held: HeldAskHuman = {};
  if (holdsAskHuman({ mode: perm.mode, overrides: perm.perPermission })) held.permission = perm;
  if (holdsAskHuman({ mode: notif.mode })) held.notification = notif;
  if (holdsAskHuman({ mode: pick.mode, overrides: pick.perAPI })) held.fsPicker = pick;
  if (Object.keys(held).length === 0) return undefined;
  if (e.session.profileDir) held.profileDir = e.session.profileDir;
  return held;
}

function closedDuringStart(id: string): Error {
  return new Error(`session-closed-during-start: session "${id}" was closed while opening.`);
}

export class SessionRegistry {
  private entries = new Map<string, SessionEntry>();
  /** In-flight creations, so two concurrent first-calls for the same id don't
   *  each launch a browser, and `close` / `closeAll` during start tears down
   *  the newly built entry instead of leaking it (e.g. an orphaned adb forward). */
  private creating = new Map<string, { promise: Promise<SessionEntry>; cancel: () => void }>();
  /** Per session name, the `ask-human` policies it held when it last closed.
   *  Written only by this class, on close, from the live policy state, so no tool
   *  argument can set or clear it. A name that reopens inherits these for any
   *  policy the caller leaves out, and `open_session` refuses to replace them
   *  without `human-gate-override`. Lives for the server process. */
  private held = new Map<string, HeldAskHuman>();
  /** Bounded post-close video metadata cache so `get_video({session})` works
   *  after `close_session` without lazily reopening a fresh session. */
  private closedVideos = new Map<string, VideoRecorderState>();

  /** Teardowns still running. Their entries have already left `entries`, so
   *  `closeAll` waits for them here. */
  private closing = new Set<Promise<void>>();

  /** The running teardown of each session name. A reopen waits for it: teardown
   *  clears what is kept by name (the artifacts directory, grants, the live view),
   *  so one that overlapped the new session would clear the new session's. */
  private closingById = new Map<string, Promise<void>>();

  /** The profile directories in use. The factory claims one before it launches; this
   *  class frees it when the launch fails and when the teardown has ended. */
  readonly profiles = new ProfileClaims();

  /** Set by `closeAll`. A tool call still in flight then could open a browser that
   *  nothing closes. */
  private stopped = false;

  constructor(
    private factory: (id: string, spec?: OpenSpec) => Promise<SessionEntry>,
    private teardown: (e: SessionEntry) => Promise<void>,
  ) {}

  /** Resolve (or lazily create) the entry for `id`. Concurrency-safe. The
   *  `spec` is only consulted on creation — once an entry exists it's returned
   *  as-is regardless of spec. */
  async get(id: string = DEFAULT_SESSION_ID, spec?: OpenSpec): Promise<SessionEntry> {
    const existing = this.entries.get(id);
    if (existing) {
      existing.lastActivityAt = Date.now(); // touch for idle reaping
      return existing;
    }
    const inflight = this.creating.get(id);
    if (inflight) return inflight.promise;
    if (this.stopped) {
      throw new Error(`server-stopping: session "${id}" was not opened, the server is stopping.`);
    }
    // Drop any prior closed-session video record as soon as a reopen begins so a
    // refused or failed open_session never leaves stale video metadata cached.
    this.closedVideos.delete(id);
    let cancelled = false;
    const create = (): Promise<SessionEntry> =>
      this.factory(id, this.inheritHeld(id, spec)).catch((err: unknown) => {
        this.profiles.release(id);
        throw err;
      });
    const last = this.closingById.get(id);
    const created = last
      ? this.waitClosed(id, last).then(() => {
          if (cancelled) throw closedDuringStart(id);
          return create();
        })
      : create();
    // Only this start's record: a cancelled one can end after a newer start of the
    // same id has been recorded.
    const done = (): void => {
      if (this.creating.get(id)?.promise === p) this.creating.delete(id);
    };
    const p: Promise<SessionEntry> = created
      .then(async (e) => {
        if (cancelled) {
          done();
          await this.runTeardown(e).catch(() => undefined);
          throw closedDuringStart(id);
        }
        this.entries.set(id, e);
        done();
        return e;
      })
      .catch((err) => {
        done();
        throw err;
      });
    this.creating.set(id, {
      promise: p,
      cancel: () => {
        cancelled = true;
      },
    });
    return p;
  }

  /** Wait for the last teardown of `id`, however it ends. Rejects when it is still
   *  running after `REOPEN_WAIT_MS`. */
  private async waitClosed(id: string, last: Promise<void>): Promise<void> {
    const settled = last.then(
      () => undefined,
      () => undefined,
    );
    await withDeadline(settled, REOPEN_WAIT_MS, "session-close").catch(() => {
      throw new Error(
        `session-still-closing: the last session "${id}" has not finished closing. Try again, or open another session id.`,
      );
    });
  }

  /** The `ask-human` policies this name held when it last closed, if any. */
  heldAskHuman(id: string): HeldAskHuman | undefined {
    return this.held.get(id);
  }

  /** The record of a closed `ask-human` session that ran on this profile
   *  directory, whatever its name. */
  heldOnProfile(profileDir: string): HeldAskHuman | undefined {
    for (const held of this.held.values()) if (held.profileDir === profileDir) return held;
    return undefined;
  }

  /** Fill each policy the spec leaves out with the one the name held on
   *  `ask-human` at its last close, so a reopen (or a lazily re-created default
   *  session) cannot fall back to a default that ends the hold. */
  private inheritHeld(id: string, spec: OpenSpec | undefined): OpenSpec | undefined {
    const held = this.held.get(id);
    if (!held) return spec;
    return {
      ...spec,
      permissionPolicy: spec?.permissionPolicy ?? held.permission,
      notificationPolicy: spec?.notificationPolicy ?? held.notification,
      fsPickerPolicy: spec?.fsPickerPolicy ?? held.fsPicker,
    };
  }

  /** Replace the name's record with what the closing entry holds. */
  private remember(e: SessionEntry): void {
    const held = heldBy(e);
    if (held) this.held.set(e.id, held);
    else this.held.delete(e.id);
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  /** Non-creating peek — returns undefined if not yet open. */
  peek(id: string): SessionEntry | undefined {
    return this.entries.get(id);
  }

  list(): SessionEntry[] {
    return [...this.entries.values()];
  }

  /** Finalized video metadata left by the last closed session with this id, if any. */
  lastClosedVideo(id: string): VideoRecorderState | undefined {
    return this.closedVideos.get(id);
  }

  /** Record (or clear) post-close finalized video metadata for `get_video`. */
  private rememberClosedVideo(e: SessionEntry): void {
    if (!e.video.active || !e.video.targetPath) {
      this.closedVideos.delete(e.id);
      return;
    }
    const snapshot: VideoRecorderState = {
      ...e.video,
      ...(e.video.segments ? { segments: e.video.segments.map((s) => ({ ...s })) } : {}),
    };
    this.closedVideos.delete(e.id);
    this.closedVideos.set(e.id, snapshot);
    if (this.closedVideos.size > MAX_CLOSED_VIDEO_RECORDS) {
      const oldest = this.closedVideos.keys().next().value;
      if (oldest !== undefined) this.closedVideos.delete(oldest);
    }
  }

  /** Run the teardown and keep it in `closing` until it settles. */
  private runTeardown(e: SessionEntry): Promise<void> {
    const running = this.teardown(e);
    this.closing.add(running);
    this.closingById.set(e.id, running);
    const done = (): void => {
      this.closing.delete(running);
      if (this.closingById.get(e.id) === running) this.closingById.delete(e.id);
      this.profiles.release(e.id);
    };
    running.then(done, done);
    return running;
  }

  /** Tear down + remove one session. Returns false if it wasn't open or starting. */
  async close(id: string): Promise<boolean> {
    const e = this.entries.get(id);
    if (e) {
      this.remember(e);
      this.entries.delete(id);
      await this.runTeardown(e);
      this.rememberClosedVideo(e);
      return true;
    }
    const inflight = this.creating.get(id);
    if (!inflight) return false;
    inflight.cancel();
    await inflight.promise.catch(() => undefined);
    return true;
  }

  /**
   * bulk teardown. Selects live sessions by `prefix` (id starts-with),
   * `all`, and/or `idleMs` (no `get()` in the last N ms). Filters AND together
   * when multiple are given; at least one selector is required. Returns the
   * closed ids (in selection order). The team-lead reap primitive — at
   * multi-agent scale a wedged/killed agent strands sessions.
   */
  async closeMatching(sel: { prefix?: string; all?: boolean; idleMs?: number }): Promise<string[]> {
    const now = Date.now();
    const victims = [...this.entries.values()].filter((e) => {
      if (sel.prefix !== undefined && !e.id.startsWith(sel.prefix)) return false;
      if (sel.idleMs !== undefined && now - e.lastActivityAt < sel.idleMs) return false;
      // `all` (or prefix/idle match with all unset) — if no positive selector
      // was given the caller must pass `all`, enforced at the tool layer.
      return true;
    });
    const closed: string[] = [];
    for (const e of victims) {
      // `closeAll` may have taken it while an earlier teardown was awaited.
      if (this.entries.get(e.id) !== e) continue;
      this.remember(e);
      this.entries.delete(e.id);
      await this.runTeardown(e).catch(() => undefined);
      this.rememberClosedVideo(e);
      closed.push(e.id);
    }
    return closed;
  }

  /** Tear down everything (server shutdown), including any in-flight starts and
   *  the teardowns a `close` already began. All of them run at once, so a wedged
   *  session does not delay the HAR scrub of the next one. No session opens after
   *  it. Never rejects. */
  async closeAll(): Promise<void> {
    this.stopped = true;
    const inflights = [...this.creating.values()];
    for (const inflight of inflights) inflight.cancel();
    const all = [...this.entries.values()];
    this.entries.clear();
    await Promise.allSettled([
      ...this.closing,
      ...all.map((e) => this.runTeardown(e)),
      ...inflights.map((inflight) => inflight.promise),
    ]);
  }
}
