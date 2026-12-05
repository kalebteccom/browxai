// Drift guard for the Browxai.app update check (RFC 0022). The app's Swift
// models copy the version rules of the npm runtime updater and facts from the
// release scripts. Each copy is pinned to a golden file under
// test/fixtures/app-updates/.
//
// This file holds the version cases to `compareVersions` and `isVersion`, the
// schedule to the runtime updater's `SCHEDULE`, the labels and asset names to
// scripts/macos/release-app.sh and make-cask.sh, the repository to package.json
// and the bundle id to `MACOS_APP_BUNDLE_ID`, the check's rate-limit answers to a
// reference clamp, and checks every other file is well formed. macos/launcher/status-update-check.swift (local, not in CI) holds the
// Swift models to the same files, so neither side drifts without a failure.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compareVersions, isVersion } from "../../src/cli/runtime-layout.js";
import { SCHEDULE, nextBackoffMs, nextCheckAfter } from "../../src/cli/runtime-schedule.js";
import { MACOS_APP_BUNDLE_ID } from "../../src/cli/macos-app.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN = join(ROOT, "test", "fixtures", "app-updates");

function golden<T>(name: string): T {
  return JSON.parse(readFileSync(join(GOLDEN, name), "utf8")) as T;
}

const sign = (n: number): number => (n < 0 ? -1 : n > 0 ? 1 : 0);
const seconds = (iso: string): number => Date.parse(iso) / 1000;

/** The runtime updater's backoff after `failures` failed contacts in a row. */
function backoffSeconds(failures: number): number {
  let ms = 0;
  let last: number | undefined;
  for (let i = 0; i < failures; i++) ms = last = nextBackoffMs(last);
  return ms / 1000;
}

/** The runtime updater's jitter for one draw of the random source, in whole seconds. */
function jitterSeconds(random: number): number {
  return Math.floor((Date.parse(nextCheckAfter(0, () => random)) - SCHEDULE.checkEveryMs) / 1000);
}

/** The latest-channel tag rule: `v` and a release version, no prerelease. */
function latestTagVersion(tag: string): string | undefined {
  const v = tag.startsWith("v") ? tag.slice(1) : undefined;
  return v !== undefined && isVersion(v) && !v.includes("-") ? v : undefined;
}

/** The forward-only rule, in the order runtime-schedule.ts and RFC 0022 F9 apply it. */
function forwardRefusal(
  candidate: string,
  running: string,
  highWater: string | null,
  held: string[],
): string | null {
  if (!isVersion(running)) return "running-unknown";
  if (candidate.includes("-")) return "prerelease";
  if (compareVersions(candidate, running) <= 0) return "not-newer";
  if (highWater !== null && compareVersions(candidate, highWater) <= 0) {
    return "not-above-high-water";
  }
  if (held.some((h) => compareVersions(h, candidate) === 0)) return "held";
  return null;
}

describe("versions.json", () => {
  const g = golden<{
    valid: string[];
    invalid: string[];
    ascending: string[];
    pairs: { a: string; b: string; cmp: number }[];
    latestTags: { accepted: { tag: string; version: string }[]; refused: string[] };
    forward: {
      name: string;
      candidate: string;
      running: string;
      highWater: string | null;
      held: string[];
      refusal: string | null;
    }[];
  }>("versions.json");

  it("parses every valid version and refuses every invalid one, as isVersion does", () => {
    for (const v of g.valid) expect(isVersion(v), v).toBe(true);
    for (const v of g.invalid) expect(isVersion(v), JSON.stringify(v)).toBe(false);
  });

  it("orders the ascending list as compareVersions does, pair by pair", () => {
    for (const [i, a] of g.ascending.entries()) {
      for (const [j, b] of g.ascending.entries()) {
        expect(sign(compareVersions(a, b)), `${a} vs ${b}`).toBe(sign(i - j));
      }
    }
  });

  it.each(g.pairs.map((p) => [`${p.a} vs ${p.b}`, p] as const))("%s", (_n, p) => {
    expect(sign(compareVersions(p.a, p.b))).toBe(p.cmp);
    expect(sign(compareVersions(p.b, p.a))).toBe(sign(-p.cmp));
  });

  it("names a version only for a release tag on latest", () => {
    for (const t of g.latestTags.accepted) expect(latestTagVersion(t.tag), t.tag).toBe(t.version);
    for (const t of g.latestTags.refused) {
      expect(latestTagVersion(t), JSON.stringify(t)).toBeUndefined();
    }
  });

  it.each(g.forward.map((c) => [c.name, c] as const))("forward: %s", (_n, c) => {
    expect(forwardRefusal(c.candidate, c.running, c.highWater, c.held)).toBe(c.refusal);
  });
});

describe("assets.json", () => {
  const g = golden<{
    archLabels: { archs: string[]; label: string | null }[];
    labelPreference: Record<string, string[]>;
    assetNames: { version: string; label: string; zip: string; checksum: string }[];
  }>("assets.json");
  const release = readFileSync(join(ROOT, "scripts", "macos", "release-app.sh"), "utf8");
  const cask = readFileSync(join(ROOT, "scripts", "macos", "make-cask.sh"), "utf8");

  it("maps architecture sets as the case in release-app.sh does", () => {
    const block = /case "\$APP_ARCHS" in([\s\S]*?)esac/.exec(release)?.[1] ?? "";
    const table = new Map(
      [...block.matchAll(/"([a-z0-9_ ]+)"\) ARCH="([a-z0-9]+)"/g)].map((m) => [m[1], m[2]]),
    );
    expect(table.size).toBe(3);
    for (const c of g.archLabels) {
      const key = [...new Set(c.archs)].sort().join(" ");
      expect(table.get(key) ?? null, c.archs.join(",")).toBe(c.label);
    }
    expect(Object.keys(g.labelPreference).sort()).toEqual([...table.values()].sort());
  });

  it("takes the own label first, then universal, never universal to thin", () => {
    for (const [label, order] of Object.entries(g.labelPreference)) {
      expect(order[0]).toBe(label);
      expect(order.at(-1)).toBe("universal");
    }
    expect(g.labelPreference.universal).toEqual(["universal"]);
  });

  it("names the zip and checksum as release-app.sh writes them and make-cask.sh reads them", () => {
    expect(release).toContain('ZIP_NAME="browxai-$VERSION-macos-$ARCH.zip"');
    expect(release).toContain('"$ZIP_NAME.sha256"');
    for (const label of Object.keys(g.labelPreference)) {
      expect(cask).toContain(`"browxai-$VERSION-macos-${label}.zip") ARCH="${label}"`);
    }
    for (const c of g.assetNames) {
      expect(isVersion(c.version)).toBe(true);
      expect(c.zip).toBe(`browxai-${c.version}-macos-${c.label}.zip`);
      expect(c.checksum).toBe(`${c.zip}.sha256`);
    }
  });
});

describe("urls.json", () => {
  const g = golden<{
    repository: string;
    latestReleaseURL: string;
    maxRedirects: number;
    redirectHosts: string[];
    assetURLs: { name: string; tag: string; asset: string; url: string; accepted: boolean }[];
    releasePages: { name: string; tag: string; url: string; accepted: boolean }[];
    redirects: { name: string; url: string; redirectsFollowed: number; accepted: boolean }[];
  }>("urls.json");

  it("pins the repository package.json names", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      repository: { url: string };
    };
    expect(pkg.repository.url).toBe(`git+https://github.com/${g.repository}.git`);
    expect(g.latestReleaseURL).toBe(`https://api.github.com/repos/${g.repository}/releases/latest`);
  });

  it.each(g.assetURLs.map((c) => [c.name, c] as const))("F1: %s", (_n, c) => {
    const pinned = `https://github.com/${g.repository}/releases/download/${c.tag}/${c.asset}`;
    expect(c.url === pinned).toBe(c.accepted);
  });

  it.each(g.releasePages.map((c) => [c.name, c] as const))("release page: %s", (_n, c) => {
    expect(c.url === `https://github.com/${g.repository}/releases/tag/${c.tag}`).toBe(c.accepted);
  });

  it.each(g.redirects.map((c) => [c.name, c] as const))("F2: %s", (_n, c) => {
    // Printable ASCII only after the host: no space, tab, CR, LF or NUL.
    const m = /^https:\/\/([a-z0-9.-]+)(?::443)?(?:\/[\x21-\x7E]*)?$/.exec(c.url);
    const ok =
      m !== null &&
      g.redirectHosts.includes(m[1]!) &&
      c.redirectsFollowed >= 0 &&
      c.redirectsFollowed < g.maxRedirects;
    expect(ok).toBe(c.accepted);
  });

  it("lists every redirect host in an accepted case", () => {
    for (const host of g.redirectHosts) {
      expect(
        g.redirects.some((c) => c.accepted && new URL(c.url).hostname === host),
        host,
      ).toBe(true);
    }
  });
});

interface ReleaseCase {
  name: string;
  context: { runningVersion: string; highWater: string | null; held: string[]; manual: boolean };
  release?: {
    tag_name: string;
    html_url: unknown;
    assets: { name: string; browser_download_url: string }[];
  };
  text?: string;
  bom?: boolean;
  fillAssetsTo?: number;
  padBodyTo?: number;
  expect: {
    offer?: { version: string; label: string; zip: string; checksum: string };
    none?: string;
    detail?: string;
  };
}

describe("releases.json", () => {
  const g = golden<{ maxResponseBytes: number; maxAssets: number; cases: ReleaseCase[] }>(
    "releases.json",
  );
  const codes = [
    "draft",
    "prerelease",
    "tag-not-release",
    "running-unknown",
    "not-newer",
    "not-above-high-water",
    "held",
    "no-asset",
    "no-checksum",
    "duplicate-asset",
    "asset-url",
    "checksum-url",
    "asset-size",
    "checksum-size",
    "release-url",
    "bad-digest",
    "bad-checksum-digest",
    "delay",
    "skipped",
    "too-large",
    "invalid-json",
    "root-not-object",
    "missing-field",
    "wrong-type",
    "bad-time",
    "too-many-assets",
  ];

  it("covers every refusal code, and each case has one body and one outcome", () => {
    const seen = new Set(g.cases.map((c) => c.expect.none).filter(Boolean));
    expect([...seen].sort()).toEqual([...codes].sort());
    for (const c of g.cases) {
      expect((c.release === undefined) !== (c.text === undefined), c.name).toBe(true);
      expect((c.expect.offer === undefined) !== (c.expect.none === undefined), c.name).toBe(true);
    }
  });

  it("offers only a release tag, newer than the running version, from pinned assets", () => {
    for (const c of g.cases.filter((x) => x.expect.offer)) {
      const o = c.expect.offer!;
      expect(latestTagVersion(c.release!.tag_name), c.name).toBe(o.version);
      expect(
        forwardRefusal(o.version, c.context.runningVersion, c.context.highWater, c.context.held),
      ).toBeNull();
      expect(o.zip).toBe(`browxai-${o.version}-macos-${o.label}.zip`);
      expect(o.checksum).toBe(`${o.zip}.sha256`);
      expect(c.release!.html_url, c.name).toBe(
        `https://github.com/kalebteccom/browxai/releases/tag/${c.release!.tag_name}`,
      );
      for (const name of [o.zip, o.checksum]) {
        const a = c.release!.assets.find((x) => x.name === name);
        expect(a?.browser_download_url, `${c.name}: ${name}`).toBe(
          `https://github.com/kalebteccom/browxai/releases/download/${c.release!.tag_name}/${name}`,
        );
      }
    }
  });

  it("refuses each version case for the reason compareVersions gives", () => {
    const versionCodes = ["running-unknown", "not-newer", "not-above-high-water", "held"];
    for (const c of g.cases.filter((x) => versionCodes.includes(x.expect.none ?? ""))) {
      const v = latestTagVersion(c.release!.tag_name)!;
      const got = forwardRefusal(v, c.context.runningVersion, c.context.highWater, c.context.held);
      expect(got, c.name).toBe(c.expect.none);
    }
  });

  it("sets the size and count directives past and at the caps", () => {
    const fills = g.cases.filter((c) => c.fillAssetsTo !== undefined);
    expect(fills.map((c) => c.fillAssetsTo).sort()).toEqual([g.maxAssets, g.maxAssets + 1]);
    expect(g.cases.some((c) => (c.padBodyTo ?? 0) > g.maxResponseBytes)).toBe(true);
    for (const c of g.cases.filter((x) => x.expect.none === "invalid-json")) {
      expect(() => JSON.parse((c.bom ? "﻿" : "") + c.text!), c.name).toThrow();
    }
  });
});

describe("signed-identity.json", () => {
  const g = golden<{
    bundleIdentifier: string;
    cases: {
      name: string;
      facts: { bundleIdentifier: string | null; shortVersion: string | null };
      offeredVersion: string;
      running: string;
      highWater: string | null;
      held: string[];
      refusal: string | null;
    }[];
  }>("signed-identity.json");

  it("pins the bundle id the CLI knows the app by", () => {
    expect(g.bundleIdentifier).toBe(MACOS_APP_BUNDLE_ID);
  });

  it.each(g.cases.map((c) => [c.name, c] as const))("%s", (_n, c) => {
    const versionRefusal = forwardRefusal(c.offeredVersion, c.running, c.highWater, c.held);
    if (c.refusal === null) {
      expect(c.facts.bundleIdentifier).toBe(MACOS_APP_BUNDLE_ID);
      expect(c.facts.shortVersion).toBe(c.offeredVersion);
      expect(versionRefusal).toBeNull();
    } else if (["bundle-id", "version-mismatch", "architecture"].includes(c.refusal)) {
      expect(versionRefusal, "a facts refusal on an otherwise forward version").toBeNull();
    } else {
      expect(versionRefusal).toBe(c.refusal);
    }
  });
});

describe("schedule.json", () => {
  const g = golden<{
    constants: Record<string, number>;
    backoff: { failures: number; seconds: number }[];
    jitter: { random: number; seconds: number }[];
    due: {
      name: string;
      autoCheck: boolean;
      launchedAt: string;
      now: string;
      lastCheck: { at: string; result: string; failures: number } | null;
      random: number;
      due: string | null;
    }[];
    delay: { createdAt: string; now: string; manual: boolean; elapsed: boolean }[];
    manual: { now: string; lastManualAt: string | null; allowed: boolean }[];
  }>("schedule.json");
  const k = g.constants;

  it("shares the runtime updater's backoff, jitter span and delay after publish", () => {
    expect(k.backoffFirstSeconds! * 1000).toBe(SCHEDULE.backoffFirstMs);
    expect(k.backoffMaxSeconds! * 1000).toBe(SCHEDULE.backoffMaxMs);
    expect(k.jitterSeconds! * 1000).toBe(SCHEDULE.jitterMs);
    expect(k.publishDelaySeconds).toBe(SCHEDULE.cooldownHours * 3600);
    expect(k.firstCheckDelaySeconds).toBe(600);
    expect(k.intervalSeconds).toBe(86_400);
  });

  it("backs off as nextBackoffMs does after each failure in a row", () => {
    for (const c of g.backoff) expect(backoffSeconds(c.failures), `${c.failures}`).toBe(c.seconds);
  });

  it("draws jitter as nextCheckAfter does, in whole seconds", () => {
    for (const c of g.jitter) expect(jitterSeconds(c.random), String(c.random)).toBe(c.seconds);
  });

  it.each(g.due.map((c) => [c.name, c] as const))("due: %s", (_n, c) => {
    const earliest = seconds(c.launchedAt) + k.firstCheckDelaySeconds!;
    let due = earliest;
    if (c.lastCheck) {
      const base = Math.min(seconds(c.lastCheck.at), seconds(c.now));
      const wait =
        c.lastCheck.result === "failed"
          ? backoffSeconds(Math.max(1, c.lastCheck.failures))
          : k.intervalSeconds! + jitterSeconds(c.random);
      due = Math.max(base + wait, earliest);
    }
    const want = c.autoCheck ? new Date(due * 1000).toISOString().replace(".000Z", "Z") : null;
    expect(want).toBe(c.due);
  });

  it("waits a day after the upload on a scheduled check only, and lets a manual check run once a minute", () => {
    for (const c of g.delay) {
      const elapsed = c.manual || seconds(c.now) - seconds(c.createdAt) >= k.publishDelaySeconds!;
      expect(elapsed).toBe(c.elapsed);
    }
    for (const c of g.manual) {
      const gap = c.lastManualAt === null ? Infinity : seconds(c.now) - seconds(c.lastManualAt);
      expect(gap >= k.manualMinIntervalSeconds! || gap < 0).toBe(c.allowed);
    }
  });
});

interface StateCase {
  name: string;
  text: string;
  bom?: boolean;
  padTo?: number;
  accepted: boolean;
  state?: { highWater: string | null; skipped: string | null; held: { version: string }[] };
  error?: string;
  detail?: string;
}

describe("update-state.json", () => {
  const g = golden<{
    version: number;
    maxBytes: number;
    maxHeld: number;
    keys: string[];
    cases: StateCase[];
  }>("update-state.json");
  const accepted = g.cases.filter((c) => c.accepted);

  it("covers every refusal code", () => {
    const seen = new Set(g.cases.filter((c) => !c.accepted).map((c) => c.error));
    expect([...seen].sort()).toEqual(
      [
        "too-large",
        "invalid-json",
        "root-not-object",
        "unknown-key",
        "unsupported-version",
        "wrong-type",
        "invalid-version",
        "invalid-time",
        "invalid-etag",
        "too-many-held",
        "duplicate-held",
      ].sort(),
    );
    expect(accepted.length).toBeGreaterThanOrEqual(10);
  });

  it.each(accepted.map((c) => [c.name, c] as const))("accepted: %s", (_n, c) => {
    const root = JSON.parse(c.text) as Record<string, unknown>;
    expect(root.version).toBe(g.version);
    for (const key of Object.keys(root)) expect(g.keys).toContain(key);
    expect(Buffer.byteLength(c.text)).toBeLessThanOrEqual(g.maxBytes);
    const s = c.state!;
    for (const v of [s.highWater, s.skipped, ...s.held.map((h) => h.version)]) {
      if (v !== null) expect(isVersion(v), v).toBe(true);
    }
    expect(s.held.length).toBeLessThanOrEqual(g.maxHeld);
  });

  it("refuses what JSON.parse refuses, and pads past the size cap", () => {
    for (const c of g.cases.filter((x) => x.error === "invalid-json")) {
      expect(() => JSON.parse((c.bom ? "﻿" : "") + c.text), c.name).toThrow();
    }
    expect(g.cases.find((c) => c.error === "too-large")?.padTo).toBeGreaterThan(g.maxBytes);
  });
});

describe("check.json", () => {
  const g = golden<{
    request: {
      method: string;
      url: string;
      headers: [string, string][];
      conditionalHeader: string;
    };
    requestTimeoutSeconds: number;
    resourceTimeoutSeconds: number;
    maxBodyBytes: number;
    rateLimit: { minWaitSeconds: number; maxWaitSeconds: number };
    timerMaxSleepSeconds: number;
    phases: string[];
    busyPhases: string[];
    moves: Record<string, string[]>;
    answers: {
      name: string;
      status: number;
      headers: Record<string, string>;
      now: string;
      rateLimitedUntil?: string;
      failure?: string;
    }[];
  }>("check.json");
  const urls = golden<{ latestReleaseURL: string }>("urls.json");
  const releases = golden<{ maxResponseBytes: number }>("releases.json");
  const schedule = golden<{ constants: Record<string, number> }>("schedule.json");

  it("makes one GET to the pinned URL with a fixed User-Agent and no identifiers", () => {
    expect(g.request.method).toBe("GET");
    expect(g.request.url).toBe(urls.latestReleaseURL);
    expect(g.request.headers).toEqual([
      ["Accept", "application/vnd.github+json"],
      ["User-Agent", "Browxai-update-check"],
      ["Accept-Language", "en"],
    ]);
    expect(g.request.conditionalHeader).toBe("If-None-Match");
    // No version, build number or other digits in the User-Agent.
    expect(g.request.headers.find(([n]) => n === "User-Agent")?.[1]).not.toMatch(/\d/);
    for (const [name] of g.request.headers) {
      expect(["authorization", "cookie"]).not.toContain(name.toLowerCase());
    }
  });

  it("shares the S1 body cap and the schedule's backoff ceiling", () => {
    expect(g.maxBodyBytes).toBe(releases.maxResponseBytes);
    expect(g.rateLimit.maxWaitSeconds).toBe(schedule.constants.backoffMaxSeconds);
    expect(g.requestTimeoutSeconds).toBeLessThan(g.resourceTimeoutSeconds);
    expect(g.timerMaxSleepSeconds).toBeLessThan(schedule.constants.intervalSeconds!);
  });

  it("lists a move set for every phase, reaches each from idle, and never moves in place", () => {
    expect(g.phases).toEqual([
      "idle",
      "checking",
      "available",
      "downloading",
      "verifying",
      "ready",
      "installing",
      "failed",
    ]);
    expect(Object.keys(g.moves).sort()).toEqual([...g.phases].sort());
    const reached = new Set(["idle"]);
    const queue = ["idle"];
    while (queue.length > 0) {
      for (const next of g.moves[queue.pop()!]!) {
        expect(g.phases).toContain(next);
        if (!reached.has(next)) {
          reached.add(next);
          queue.push(next);
        }
      }
    }
    expect(reached.size).toBe(g.phases.length);
    for (const p of g.phases) expect(g.moves[p]).not.toContain(p);
    // Nothing that is running may start a check.
    for (const p of g.busyPhases) expect(g.moves[p]).not.toContain("checking");
  });

  /** The value without HTTP optional whitespace: space and tab only, as the Swift reader trims. */
  const field = (s: string | undefined): string | undefined => s?.replace(/^[ \t]+|[ \t]+$/g, "");

  /** A non-negative decimal integer of at most 12 ASCII digits, as the Swift reader takes it. */
  const integer = (s: string | undefined): number | undefined =>
    s !== undefined && /^[0-9]{1,12}$/.test(s) ? Number(s) : undefined;

  it("trims padded rate-limit values and refuses other whitespace", () => {
    const names = g.answers.map((c) => c.name);
    expect(names.filter((n) => n.includes("padded")).length).toBeGreaterThanOrEqual(2);
    expect(
      g.answers.some((c) => Object.values(c.headers).some((v) => /[\u00a0\u3000]/.test(v))),
    ).toBe(true);
  });

  it.each(g.answers.map((c) => [c.name, c] as const))("answer: %s", (_n, c) => {
    const now = seconds(c.now);
    let until: number | undefined;
    if (c.status === 403 || c.status === 429) {
      const after = integer(field(c.headers["retry-after"]));
      const reset = integer(field(c.headers["x-ratelimit-reset"]));
      if (after !== undefined) until = now + after;
      else if (field(c.headers["x-ratelimit-remaining"]) === "0" && reset !== undefined)
        until = reset;
    }
    if (until === undefined) {
      expect(c.rateLimitedUntil).toBeUndefined();
      expect(c.failure).toBe(c.status === 304 ? "unexpected-not-modified" : `http-${c.status}`);
      return;
    }
    const wait = Math.min(
      Math.max(until - now, g.rateLimit.minWaitSeconds),
      g.rateLimit.maxWaitSeconds,
    );
    expect(seconds(c.rateLimitedUntil!)).toBe(now + wait);
  });
});
