// Lazy, bounded, per-session native device log tail backing `console_read` on
// `ios-app` and `android-app`.
//
// State lives in a module-level `WeakMap` keyed by `NativeSessionHandle`: no
// child process spawns until the first `console_read`, each call re-resolves
// the platform scope (e.g. Android PID via `pidof` or iOS process name) so app
// restarts and `app_launch` switches re-scope cleanly, and `stopNativeDeviceLogs`
// terminates the child on session close.
//
// Mask-before-cut contract: every incoming line is URL-sanitised and capped
// through `capConsoleText` with the live `EgressSanitiser.textCut()` so a
// registered secret straddling the 8 KiB cut leaves no unmasked head; every
// returned row is masked again at read time with `egress.maskText(...)`.

import type {
  NativeLogEntry,
  NativeLogSource,
  NativeLogStream,
  NativeSessionHandle,
} from "../engine/native-types.js";
import type { EgressSanitiser } from "../util/egress-sanitiser.js";
import { sanitizeUrlsInText } from "../util/url-sanitizer.js";
import { capConsoleText, type ConsoleMessage } from "./console.js";

/** Maximum lines retained per native session ring buffer (matches console_read max). */
export const NATIVE_LOG_RING_CAP = 500;
/** Idle debounce after the first line arrives on a fresh stream start. */
const DEFAULT_SETTLE_MS = 40;
/** Hard ceiling on waiting for an initial burst on a newly spawned stream. */
const DEFAULT_MAX_WAIT_MS = 250;

export type NativeLogReadResult =
  { kind: "rows"; rows: ConsoleMessage[] } | { kind: "refusal"; error: string; hint?: string };

export interface NativeLogTailOptions {
  cap?: number;
  settleMs?: number;
  maxWaitMs?: number;
}

export class NativeLogTail {
  private readonly ring: NativeLogEntry[] = [];
  private readonly cap: number;
  private readonly settleMs: number;
  private readonly maxWaitMs: number;
  private stream: NativeLogStream | null = null;
  private activeScopeKey: string | null = null;
  private activeAppKey: string | null = null;
  private streamClosed = false;
  private disposed = false;
  private startSeq = 0;
  private pendingStart: {
    scopeKey: string;
    promise: Promise<NativeLogReadResult | null>;
  } | null = null;
  private lastError: Error | null = null;
  private getEgress: () => EgressSanitiser;
  private onActivity: (() => void) | null = null;
  private onDone: (() => void) | null = null;

  constructor(
    private readonly source: NativeLogSource,
    getEgress: () => EgressSanitiser,
    opts: NativeLogTailOptions = {},
  ) {
    this.getEgress = getEgress;
    this.cap = opts.cap ?? NATIVE_LOG_RING_CAP;
    this.settleMs = opts.settleMs ?? DEFAULT_SETTLE_MS;
    this.maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  }

  async read(limit: number, getEgress: () => EgressSanitiser): Promise<NativeLogReadResult> {
    if (this.disposed) return this.closedRefusal();
    this.getEgress = getEgress;
    const scope = await this.source.resolveScope();
    if (this.disposed) return this.closedRefusal();
    if (scope.kind === "refusal") {
      this.stopStream();
      return scope;
    }

    if (
      scope.appKey !== undefined &&
      this.activeAppKey !== null &&
      this.activeAppKey !== scope.appKey
    ) {
      this.ring.length = 0;
    }

    const startErr = await this.ensureStarted(scope.scopeKey, scope.appKey, scope.start);
    if (startErr) return startErr;

    const egress = getEgress();
    const boundedLimit = Math.min(Math.max(1, Math.floor(limit)), this.cap);
    const rows: ConsoleMessage[] = this.ring
      .slice(-boundedLimit)
      .map((entry) => ({ ...entry, text: egress.maskText(entry.text) }));
    return { kind: "rows", rows };
  }

  private closedRefusal(): NativeLogReadResult {
    return {
      kind: "refusal",
      error: "native-log-closed: session closed while reading device logs.",
    };
  }

  private async ensureStarted(
    scopeKey: string,
    appKey: string | undefined,
    start: () => Promise<NativeLogStream>,
  ): Promise<NativeLogReadResult | null> {
    const needsStart = !this.stream || this.streamClosed || this.activeScopeKey !== scopeKey;
    if (!needsStart) {
      if (appKey !== undefined) this.activeAppKey = appKey;
      return null;
    }
    let startResult: NativeLogReadResult | null;
    if (this.pendingStart && this.pendingStart.scopeKey === scopeKey) {
      startResult = await this.pendingStart.promise;
    } else {
      const promise = this.startScopedStream(scopeKey, appKey, start);
      const entry = { scopeKey, promise };
      this.pendingStart = entry;
      try {
        startResult = await promise;
      } finally {
        if (this.pendingStart === entry) this.pendingStart = null;
      }
    }
    if (startResult) return startResult;
    return this.disposed ? this.closedRefusal() : null;
  }

  stop(): void {
    this.disposed = true;
    this.startSeq += 1;
    this.stopStream();
  }

  private async startScopedStream(
    scopeKey: string,
    appKey: string | undefined,
    start: () => Promise<NativeLogStream>,
  ): Promise<NativeLogReadResult | null> {
    this.stopStream();
    this.lastError = null;
    const mySeq = ++this.startSeq;
    let started: NativeLogStream;
    try {
      started = await start();
    } catch (err) {
      return {
        kind: "refusal",
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (this.disposed) {
      started.stop();
      return {
        kind: "refusal",
        error: "native-log-closed: session closed while reading device logs.",
      };
    }
    if (mySeq !== this.startSeq) {
      started.stop();
      return null;
    }
    this.attachStream(started, scopeKey, appKey);
    await this.waitInitialBurst();
    if (this.disposed) {
      return {
        kind: "refusal",
        error: "native-log-closed: session closed while reading device logs.",
      };
    }
    const startErr = this.currentError();
    if (startErr && this.ring.length === 0) {
      return { kind: "refusal", error: startErr.message };
    }
    return null;
  }

  private currentError(): Error | null {
    return this.lastError;
  }

  private attachStream(stream: NativeLogStream, scopeKey: string, appKey?: string): void {
    if (this.stream) this.stopStream();
    this.stream = stream;
    this.activeScopeKey = scopeKey;
    if (appKey !== undefined) this.activeAppKey = appKey;
    this.streamClosed = false;
    stream.onLine((raw) => {
      if (this.stream !== stream) return;
      this.ingestRawLine(raw);
      this.onActivity?.();
    });
    stream.onError((err) => {
      if (this.stream !== stream) return;
      this.lastError = err;
      this.onDone?.();
    });
    stream.onClose(() => {
      if (this.stream !== stream) return;
      this.streamClosed = true;
      this.onDone?.();
    });
  }

  private ingestRawLine(rawLine: string): void {
    const parsed = this.source.parseLine(rawLine, Date.now());
    if (!parsed) return;
    const sanitised = sanitizeUrlsInText(parsed.text);
    const capped = capConsoleText(sanitised, this.getEgress().textCut());
    this.ring.push({ ts: parsed.ts, type: parsed.type, text: capped });
    if (this.ring.length > this.cap) this.ring.shift();
  }

  private waitInitialBurst(): Promise<void> {
    if (this.streamClosed || this.lastError) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let finished = false;
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const done = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(maxTimer);
        if (idleTimer) clearTimeout(idleTimer);
        this.onActivity = null;
        this.onDone = null;
        resolve();
      };
      const maxTimer = setTimeout(done, this.maxWaitMs);
      maxTimer.unref();
      this.onDone = done;
      this.onActivity = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(done, this.settleMs);
        idleTimer.unref();
      };
    });
  }

  private stopStream(): void {
    this.onDone?.();
    if (this.stream) {
      const prev = this.stream;
      this.stream = null;
      prev.stop();
    }
    this.activeScopeKey = null;
    this.streamClosed = false;
  }
}

/** Per-session native log tails, GC-safe and keyed by session handle. */
const TAILS = new WeakMap<NativeSessionHandle, NativeLogTail>();

/** Read the newest `limit` device log entries for a native session, starting
 *  the platform log tail lazily on first read and re-scoping on PID/app change. */
export async function readNativeDeviceLogs(
  handle: NativeSessionHandle,
  limit: number,
  getEgress: () => EgressSanitiser,
): Promise<NativeLogReadResult> {
  if (!handle.deviceLogs) {
    return {
      kind: "refusal",
      error: `native-log-unavailable: the "${handle.engine}" session has no device log source configured.`,
    };
  }
  let tail = TAILS.get(handle);
  if (!tail) {
    tail = new NativeLogTail(handle.deviceLogs, getEgress);
    TAILS.set(handle, tail);
  }
  return tail.read(limit, getEgress);
}

/** Stop and dispose any active device log tail for a native session. Safe no-op
 *  when `console_read` was never called. */
export function stopNativeDeviceLogs(handle: NativeSessionHandle): void {
  const tail = TAILS.get(handle);
  if (!tail) return;
  tail.stop();
  TAILS.delete(handle);
}
