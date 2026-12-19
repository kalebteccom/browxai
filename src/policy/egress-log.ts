// One session's egress guard state, engine-blind: the policy, the shared
// lookup, and the refusals so far. The browser wiring (`session/egress-guard.ts`)
// writes refusals here; the navigation tools and the ActionResult read them.

import {
  cachedLookup,
  refusalLine,
  resolvedVerdict,
  type EgressPolicy,
  type EgressVerdict,
  type HostLookup,
} from "./egress-policy.js";

interface Refusal {
  at: number;
  line: string;
  /** A main-frame document: the page itself did not load from there. */
  navigation: boolean;
}

/** How many refusals the log keeps. */
const KEEP = 200;
/** How many distinct lines one ActionResult carries. */
const LINES_PER_RESULT = 5;
/** Longest a tool waits for a page reset the guard started. */
const RESET_WAIT_MS = 3000;

export class EgressLog {
  private refusals: Refusal[] = [];
  private resets = new Set<Promise<unknown>>();
  readonly lookup: HostLookup;

  constructor(
    readonly policy: EgressPolicy,
    lookup?: HostLookup,
    private readonly now: () => number = Date.now,
  ) {
    this.lookup = lookup ?? cachedLookup();
  }

  /** The refusal line for a URL a tool is about to open, or null. */
  async check(url: string): Promise<string | null> {
    const v = await resolvedVerdict(url, this.policy, this.lookup);
    return v ? refusalLine(v) : null;
  }

  /** Note a refusal. `after` is the page-reset suffix, when the page was reset. */
  record(v: EgressVerdict, navigation: boolean, after = ""): string {
    const line = refusalLine(v) + after;
    this.refusals.push({ at: this.now(), line, navigation });
    if (this.refusals.length > KEEP) this.refusals.splice(0, this.refusals.length - KEEP);
    return line;
  }

  /** Track a page reset so a tool can wait for it before it reports. */
  track(reset: Promise<unknown>): void {
    const settled = reset.catch(() => undefined).finally(() => this.resets.delete(settled));
    this.resets.add(settled);
  }

  /** Resolves once every page reset in flight has finished, or after a bound. */
  async idle(): Promise<void> {
    if (this.resets.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bound = new Promise<void>((done) => {
      timer = setTimeout(done, RESET_WAIT_MS);
      timer.unref?.();
    });
    await Promise.race([Promise.all([...this.resets]), bound]).finally(() => clearTimeout(timer));
  }

  /** Distinct refusal lines since `t`, at most a handful, with a count of the rest. */
  since(t: number): string[] {
    const lines = [...new Set(this.refusals.filter((r) => r.at >= t).map((r) => r.line))];
    if (lines.length <= LINES_PER_RESULT) return lines;
    const more = lines.length - LINES_PER_RESULT;
    return [...lines.slice(0, LINES_PER_RESULT), `egress-guard: ${more} more refused requests`];
  }

  /** The first main-frame document refused since `t`, or null. */
  navigationSince(t: number): string | null {
    return this.refusals.find((r) => r.at >= t && r.navigation)?.line ?? null;
  }
}
