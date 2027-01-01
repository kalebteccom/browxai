import { describe, it, expect } from "vitest";
import {
  capWatchField,
  clipWatchText,
  MAX_PAYLOAD_CHARS,
  originKeyOf,
  parseWatchBindingPayload,
  sanitizeWatchUrl,
  watchOriginMatches,
  WatchRingBuffer,
  watchTokenMatches,
} from "./persistent-watch-ring.js";

describe("WatchRingBuffer", () => {
  it("rejects out-of-range caps", () => {
    expect(() => new WatchRingBuffer(0)).toThrow();
    expect(() => new WatchRingBuffer(-5)).toThrow();
    expect(() => new WatchRingBuffer(10_000)).toThrow();
  });

  it("assigns strictly monotonic seq IDs and tracks overflow/dropped on eviction", () => {
    const ring = new WatchRingBuffer(3);
    for (let i = 1; i <= 5; i++) {
      ring.push({
        ts: i * 10,
        kind: "added",
        selector: ".msg",
        target: "div.msg",
        url: "https://app.example/chat",
        text: `m${i}`,
      });
    }
    expect(ring.size).toBe(3);
    expect(ring.dropped).toBe(2);
    expect(ring.earliestSeq).toBe(3);
    expect(ring.nextSeq).toBe(6);

    const stale = ring.read({ afterSeq: 0, limit: 10 });
    expect(stale.overflowed).toBe(true);
    expect(stale.events.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(stale.hasMore).toBe(false);

    const partial = ring.read({ afterSeq: 2, limit: 2 });
    expect(partial.overflowed).toBe(false);
    expect(partial.events.map((e) => e.seq)).toEqual([3, 4]);
    expect(partial.hasMore).toBe(true);

    const tail = ring.read({ afterSeq: 4, limit: 10 });
    expect(tail.overflowed).toBe(false);
    expect(tail.events.map((e) => e.seq)).toEqual([5]);
    expect(tail.hasMore).toBe(false);
  });

  it("wakes waitForEvent on push, close, timeout, and abort", async () => {
    const ring = new WatchRingBuffer(10);
    const waiter = ring.waitForEvent(0, 5_000);
    setTimeout(() => {
      ring.push({
        ts: 1,
        kind: "text",
        selector: ".m",
        target: "div",
        url: "https://app.example/",
        text: "hi",
      });
    }, 5);
    expect(await waiter).toBe(true);

    // Already has event > 0 -> resolves immediately
    expect(await ring.waitForEvent(0, 1)).toBe(true);

    // AbortSignal resolves false immediately
    const ac = new AbortController();
    const abortWait = ring.waitForEvent(1, 5_000, ac.signal);
    ac.abort();
    expect(await abortWait).toBe(false);

    // Close wakes pending waiter with false
    const closeWait = ring.waitForEvent(1, 5_000);
    ring.close();
    expect(await closeWait).toBe(false);

    // Timeout returns false
    const ring2 = new WatchRingBuffer(5);
    expect(await ring2.waitForEvent(0, 10)).toBe(false);
  });
});

describe("payload parsing, token compare, and origin scope", () => {
  it("rejects malformed, non-string, and oversized payloads before trusting fields", () => {
    expect(parseWatchBindingPayload(null)).toBeNull();
    expect(parseWatchBindingPayload(123)).toBeNull();
    expect(parseWatchBindingPayload("")).toBeNull();
    expect(parseWatchBindingPayload("x".repeat(MAX_PAYLOAD_CHARS + 1))).toBeNull();
    expect(parseWatchBindingPayload("{not-json")).toBeNull();
    expect(parseWatchBindingPayload("[]")).toBeNull();
    expect(
      parseWatchBindingPayload(JSON.stringify({ watchId: "w", token: "t", kind: "bogus" })),
    ).toBeNull();
    expect(
      parseWatchBindingPayload(
        JSON.stringify({
          watchId: "w-1",
          token: "abc",
          kind: "attribute",
          target: "div#x",
          attrName: "data-count",
          attrValue: "3",
          matchCount: 5.9,
        }),
      ),
    ).toEqual({
      watchId: "w-1",
      token: "abc",
      kind: "attribute",
      target: "div#x",
      attrName: "data-count",
      attrValue: "3",
      matchCount: 5,
    });
  });

  it("compares tokens in constant time", () => {
    expect(watchTokenMatches("abcd1234", "abcd1234")).toBe(true);
    expect(watchTokenMatches("abcd1234", "abcd1235")).toBe(false);
    expect(watchTokenMatches("abcd", "abcd1234")).toBe(false);
  });

  it("masks secrets BEFORE cutting text and sanitizes URLs", () => {
    const secret = "sk-live-SUPERSECRET999";
    const mask = (s: string) => s.replaceAll(secret, "<API_KEY>");
    const raw = `hello ${secret} trailing-padding`;
    const clipped = clipWatchText(raw, 18, { mask, slack: 32 }, 32);
    expect(clipped).not.toContain("sk-live");
    expect(clipped).not.toContain("SUPERSECRET");
    expect(clipped).toContain("<API_KEY>");

    const field = capWatchField(`div ${secret} more`, 16, { mask, slack: 32 });
    expect(field).not.toContain("SUPERSECRET");

    // P0-1 regression: URL shrink before masking must NOT hide upstream page cut
    const longUrl = "https://example.test/" + "a".repeat(4_200);
    const partialSecret = "S".repeat(391);
    const fullSecret = "S".repeat(500);
    const rawCut = `${longUrl} ${partialSecret}`;
    const shrunkClipped = clipWatchText(
      rawCut,
      512,
      { mask: (s) => s.replaceAll(fullSecret, "<BIG>"), slack: 4_096 },
      4_096,
    );
    expect(shrunkClipped).not.toContain("SSSSS");

    // P0-1 regression: secret registered AFTER watch_start with slack > pageSlack
    const lateSecret = "Z".repeat(5_000);
    const lateRaw = `${"p".repeat(512)} ${lateSecret.slice(0, 4_096)}`;
    const lateClipped = clipWatchText(
      lateRaw,
      512,
      { mask: (s) => s.replaceAll(lateSecret, "<LATE>"), slack: 4_999 },
      4_096,
    );
    expect(lateClipped).not.toContain("ZZZZZ");

    // P1-3 regression: PLAIN_CUT (no secrets) + cut long URL preserves message prefix
    const plainLongUrl = "Order confirmed! https://shop.example/r?data=" + "x".repeat(5_000);
    const plainClipped = clipWatchText(plainLongUrl, 512, { mask: null, slack: 0 }, 4_096);
    expect(plainClipped).toContain("Order confirmed!");
    expect(plainClipped).toBe("Order confirmed! https://shop.example/r?……");

    // P0-1 / P2-1 regression: earlier URL shrinks while tail URL expands (/1 -> /:id)
    // Total sanitized length is well under maxChars (512) so safe < keep is exercised.
    const mixedSecret = "SECRET_HEAD_12345 https://b.test" + "/1".repeat(30) + "TAIL";
    const mixedRaw = "https://a.test/?" + "x".repeat(4_500) + " " + mixedSecret.slice(0, 92);
    const mixedClipped = clipWatchText(
      mixedRaw,
      512,
      { mask: (s) => s.replaceAll(mixedSecret, "<MIX>"), slack: mixedSecret.length - 1 },
      4_096,
    );
    expect(mixedClipped).not.toContain("SECRET_HEAD");
    expect(mixedClipped).not.toContain("/:id");

    // P0-1 regression: expanding short secret alias inside a cut longer secret tail
    // Case A: safeEnd === 0 (late secret, zero URLs)
    const expShort = "1234";
    const expLong = "LEAKED_HEAD_" + expShort.repeat(100) + "z".repeat(4_589);
    const expMask = (s: string) =>
      s.replaceAll(expLong, "<LONG>").replaceAll(expShort, "<MY_PIN_SECRET>");
    const expClipA = clipWatchText(
      expLong.slice(0, 4_609),
      512,
      { mask: expMask, slack: expLong.length - 1 },
      4_096,
    );
    expect(expClipA).toBe("…");

    // Case B: safeEnd === 0 with earlier URL shrink
    const k1 = "123456";
    const k2 = `sk-live-SUPERSECRET-${k1}-${k1}-` + "x".repeat(166);
    const kMask = (s: string) =>
      s.replaceAll(k2, "<K2>").replaceAll(k1, "<LONG_SECRET_ALIAS_NAME_1>");
    const expClipB = clipWatchText(
      "https://a.test/?" + "q".repeat(4_500) + " " + k2.slice(0, 92),
      512,
      { mask: kMask, slack: k2.length - 1 },
      4_096,
    );
    expect(expClipB).toBe("…");

    // Case C: safeEnd > 0 with expanding short secret inside tail after a clean URL
    const expTail = "LEAKED_HEAD_" + expShort.repeat(20) + "z".repeat(89);
    const expTailMask = (s: string) =>
      s.replaceAll(expTail, "<TAIL>").replaceAll(expShort, "<MY_PIN_SECRET>");
    const expClipC = clipWatchText(
      "https://a.test/?" + "q".repeat(4_420) + " SAFE " + expTail.slice(0, 180),
      512,
      { mask: expTailMask, slack: expTail.length - 1 },
      4_096,
    );
    expect(expClipC).toBe("https://a.test/?… SAFE …");
    expect(expClipC).not.toContain("LEAKED_HEAD");
    expect(expClipC).not.toContain("<MY_PIN_SECRET>");

    // Prefix before a cut-crossing URL is preserved when secrets are registered
    const shortSec = "sec-1234567890";
    const shortRaw =
      "Order ok! https://shop.example/r?d=" + "x".repeat(4_580) + " " + shortSec.slice(0, 8);
    const shortClipped = clipWatchText(
      shortRaw,
      512,
      { mask: (s) => s.replaceAll(shortSec, "<S>"), slack: shortSec.length - 1 },
      4_096,
    );
    expect(shortClipped).toBe("Order ok! …");
    expect(shortClipped).not.toContain("sec-123");

    const creds = ["user", "pass"].join(":");
    const credUrl = ["https://", creds, "@", `app.example/room/123456?token=${secret}#frag`].join(
      "",
    );
    const url = sanitizeWatchUrl(credUrl, {
      mask,
      slack: 32,
    });
    expect(url).toBe("https://app.example/room/:id?…#…");
  });

  it("enforces sameOriginOnly and fails closed on opaque origins", () => {
    expect(originKeyOf("https://web.whatsapp.com/foo")).toBe("https://web.whatsapp.com");
    expect(originKeyOf("blob:https://web.whatsapp.com/uuid")).toBe("https://web.whatsapp.com");
    expect(originKeyOf("about:blank")).toBeNull();
    expect(originKeyOf("data:text/html,hi")).toBeNull();

    const httpsScope = {
      sameOriginOnly: true,
      origin: "https://app.example",
      initialOpaqueUrl: null,
    };
    expect(watchOriginMatches(httpsScope, "https://app.example/next")).toBe(true);
    expect(watchOriginMatches(httpsScope, "https://evil.example/")).toBe(false);

    const opaqueScope = {
      sameOriginOnly: true,
      origin: null,
      initialOpaqueUrl: "about:blank",
    };
    expect(watchOriginMatches(opaqueScope, "about:blank")).toBe(true);
    expect(watchOriginMatches(opaqueScope, "https://evil.example/")).toBe(false);

    const crossScope = {
      sameOriginOnly: false,
      origin: "https://app.example",
      initialOpaqueUrl: null,
    };
    expect(watchOriginMatches(crossScope, "https://other.example/")).toBe(true);
  });
});
