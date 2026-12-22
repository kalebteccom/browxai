// One session's egress guard state, engine-blind: the policy, the shared
// lookup, the hosts caught connecting to a refused address, and the refusals
// so far. The browser wiring (`session/egress-guard.ts`) writes refusals here;
// the navigation tools and the ActionResult read them.

import { trimTrailingDots } from "../util/trailing-dots.js";
import {
  networkUrl,
  refusalLine,
  resolvedVerdict,
  type EgressPolicy,
  type EgressVerdict,
  type HostLookup,
} from "./egress-policy.js";
import { egressLookup } from "./egress-lookup.js";

interface Refusal {
  at: number;
  line: string;
  /** A main-frame document: the page itself did not load from there. */
  navigation: boolean;
  /** The page the refusal belongs to, when known. An opaque key. */
  owner: object | undefined;
}

/** How many refusals the log keeps. */
const KEEP = 200;
/** How many distinct lines one ActionResult carries. */
const LINES_PER_RESULT = 5;
/** Longest a tool waits for a page reset the guard started. */
const RESET_WAIT_MS = 3000;

/** The caught-host key of a network URL: host and port, without the trailing
 *  dots of an absolute name, so `a.example.` and `a.example` share an entry. */
const caughtKey = (url: URL): string =>
  `${trimTrailingDots(url.hostname)}${url.port ? `:${url.port}` : ""}`;

export class EgressLog {
  private refusals: Refusal[] = [];
  private resets = new Set<Promise<unknown>>();
  /** Hosts the connection check caught. Refused before any lookup from then
   *  on, so a name that rebinds gets one request through, not one per lookup. */
  private caught = new Map<string, EgressVerdict>();
  readonly lookup: HostLookup;

  constructor(
    readonly policy: EgressPolicy,
    lookup?: HostLookup,
    private readonly now: () => number = Date.now,
  ) {
    this.lookup = lookup ?? egressLookup();
  }

  /** Why a request to `url` must not go out, or null. */
  async verdict(url: string): Promise<EgressVerdict | null> {
    const parsed = networkUrl(url);
    const caught = parsed ? this.caught.get(caughtKey(parsed)) : undefined;
    if (parsed && caught) return { ...caught, target: `${parsed.protocol}//${parsed.host}` };
    return resolvedVerdict(url, this.policy, this.lookup);
  }

  /** The refusal line for a URL a tool is about to open, or null. */
  async check(url: string): Promise<string | null> {
    const v = await this.verdict(url);
    return v ? refusalLine(v) : null;
  }

  /** Remember that requests to `url`'s host connected to a refused address. */
  catchHost(url: string, v: EgressVerdict): void {
    const parsed = networkUrl(url);
    if (parsed) this.caught.set(caughtKey(parsed), v);
  }

  /** Note a refusal. `after` is the page-reset suffix, when the page was reset. */
  record(v: EgressVerdict, navigation: boolean, after = "", owner?: object): string {
    const line = refusalLine(v) + after;
    this.keep({ at: this.now(), line, navigation, owner });
    return line;
  }

  /** Note a line that is no address verdict (a target the guard could not
   *  watch and so held or closed). */
  note(line: string, owner?: object): void {
    this.keep({ at: this.now(), line, navigation: false, owner });
  }

  private keep(refusal: Refusal): void {
    this.refusals.push(refusal);
    if (this.refusals.length > KEEP) this.refusals.splice(0, this.refusals.length - KEEP);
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

  /** The first refused main-frame document of `owner`'s page since `t`, or
   *  null. A popup's or another tab's refusal does not count. */
  navigationSince(t: number, owner: object): string | null {
    return this.refusals.find((r) => r.at >= t && r.navigation && r.owner === owner)?.line ?? null;
  }
}
