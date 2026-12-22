// What one action window keeps of the network, shared by the CDP tap
// (`network-cdp.ts`) and its Playwright-event twin (`network-playwright.ts`).
//
// A page decides how many requests an action causes and how long their URLs are,
// so everything held here has a cap: requests waiting for an answer, finished
// requests, URL and method length, response-body probes, and the time `close()`
// waits for those probes. What goes past a cap is counted in `dropped`.

import { withDeadline } from "../util/deadline.js";
import type { SecretRegistry } from "../util/secrets.js";
import {
  type MutationDetail,
  type MutationEntry,
  type NetworkEntry,
  type NetworkSummary,
  foldInteresting,
  isListedRequest,
  mutationWithoutShape,
  MUTATION_METHODS,
  ringMethod,
  ringUrl,
  tallyRequest,
} from "./network-types.js";

/** The most finished requests one window keeps, and the most it holds while
 *  they wait for a response. */
export const WINDOW_MAX_REQUESTS = 500;
/** The most write-shaped requests one window reports. Each reads a response
 *  body, so this is also how many bodies one action can pull in. */
export const WINDOW_MAX_MUTATIONS = 20;
/** How long `close()` waits for the body probes still running. */
export const PROBE_WAIT_MS = 2_000;

/** What a tap's `close()` returns, on every engine. */
export interface WindowNetwork {
  summary: NetworkSummary;
  requests: NetworkEntry[];
  mutations: MutationEntry[];
  /** Requests that left the origin allowlist, the ones past the caps included.
   *  Absent when the tap was opened without an allowlist test. */
  offAllowlist?: number;
  /** How many went past the caps. Absent when none did. */
  dropped?: { requests: number; mutations: number };
}

/** Whether a URL is outside the origin allowlist. */
export type OffAllowlistTest = (url: string) => boolean;

interface PendingRequest {
  method: string;
  url: string;
  urlChars?: number;
  type: string;
  startedAt: number;
}

/** `K` identifies a request: a CDP request id, or a Playwright `Request`. */
export class WindowLog<K> {
  private pending = new Map<K, PendingRequest>();
  private kept: NetworkEntry[] = [];
  /** Finished requests past the cap: counted, not kept. */
  private readonly overflow: NetworkSummary = { total: 0, byType: {}, failed: 0 };
  private probes: Array<{ detail: MutationDetail; entry: Promise<MutationEntry | null> }> = [];
  private readonly dropped = { requests: 0, mutations: 0 };

  private offAllowlist = 0;

  constructor(
    private readonly secrets: SecretRegistry | null,
    private readonly isOffAllowlist?: OffAllowlistTest,
  ) {}

  /** A request left the page. Past the cap the oldest waiting one is dropped. */
  request(key: K, r: { method: string; url: string; type: string }): void {
    this.pending.delete(key);
    this.pending.set(key, {
      method: ringMethod(r.method, this.secrets),
      ...ringUrl(r.url, this.secrets),
      type: r.type,
      startedAt: Date.now(),
    });
    if (this.pending.size > WINDOW_MAX_REQUESTS) {
      const oldest = this.pending.entries().next();
      if (!oldest.done) {
        // It left the page, and its answer will not be seen here.
        this.countOffAllowlist(oldest.value[1]);
        this.pending.delete(oldest.value[0]);
      }
      this.dropped.requests++;
    }
  }

  /** A response arrived. Returns the detail to probe when it answers a
   *  write-shaped request with a 2xx and the window still has a probe left. */
  responded(key: K, status: number): MutationDetail | null {
    const r = this.take(key);
    if (!r) return null;
    const { startedAt, ...request } = r;
    const ms = Date.now() - startedAt;
    this.finish({ ...request, status, ms });
    if (!MUTATION_METHODS.has(r.method) || status < 200 || status >= 300) return null;
    if (this.probes.length >= WINDOW_MAX_MUTATIONS) {
      this.dropped.mutations++;
      return null;
    }
    return { method: r.method, url: r.url, status, durationMs: ms };
  }

  /** Record the probe started for a detail `responded` returned. */
  probe(detail: MutationDetail, entry: Promise<MutationEntry | null>): void {
    this.probes.push({ detail, entry });
  }

  failed(key: K): void {
    const r = this.take(key);
    if (!r) return;
    const { startedAt, ...request } = r;
    this.finish({ ...request, failed: true, ms: Date.now() - startedAt });
  }

  /** Fold the window into its result. A probe still running after
   *  `PROBE_WAIT_MS` is reported without its response shape. */
  async close(): Promise<WindowNetwork> {
    // `foldInteresting` is the shared rule: noise and beacon entries collapse
    // into `summary.byType.other` and stay out of `requests`, failures count
    // toward `summary.failed`, and the entries left are URL-masked at egress.
    const { summary, requests } = foldInteresting(this.kept, this.secrets);
    summary.total += this.overflow.total;
    summary.failed += this.overflow.failed;
    for (const [type, n] of Object.entries(this.overflow.byType)) {
      summary.byType[type] = (summary.byType[type] ?? 0) + n;
    }
    const probed = await Promise.all(
      this.probes.map(({ detail, entry }) =>
        withDeadline(entry, PROBE_WAIT_MS, "mutation-probe").catch(() =>
          mutationWithoutShape(detail),
        ),
      ),
    );
    const mutations = probed.filter((m): m is MutationEntry => m !== null);
    return {
      summary,
      requests,
      mutations: mutations.map((m) => this.masked(m)),
      ...(this.isOffAllowlist ? { offAllowlist: this.offAllowlist } : {}),
      ...(this.dropped.requests + this.dropped.mutations > 0
        ? { dropped: { ...this.dropped } }
        : {}),
    };
  }

  private take(key: K): PendingRequest | undefined {
    const r = this.pending.get(key);
    this.pending.delete(key);
    return r;
  }

  /** Counted as each request goes by, so a page cannot hide one behind a flood
   *  that fills the list. The rule is the list's own: noise is not counted. */
  private countOffAllowlist(r: { type: string; url: string }): void {
    if (this.isOffAllowlist && isListedRequest(r) && this.isOffAllowlist(r.url)) {
      this.offAllowlist++;
    }
  }

  private finish(entry: NetworkEntry): void {
    this.countOffAllowlist(entry);
    if (this.kept.length < WINDOW_MAX_REQUESTS) {
      this.kept.push(entry);
      return;
    }
    tallyRequest(this.overflow, entry);
    this.dropped.requests++;
  }

  /** Mask a mutation's URL and response keys at egress. A key name rarely equals
   *  a registered value, but it is page text like the rest. */
  private masked(m: MutationEntry): MutationEntry {
    const secrets = this.secrets;
    if (!secrets) return m;
    return {
      ...m,
      urlPattern: secrets.applyMaskInText(m.urlPattern),
      ...(m.responseShape
        ? { responseShape: m.responseShape.map((k) => secrets.applyMaskInText(k)) }
        : {}),
    };
  }
}
