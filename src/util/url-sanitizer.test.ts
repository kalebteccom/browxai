import { describe, it, expect } from "vitest";
import {
  redactUrlForLog,
  sanitizeUrl,
  sanitizeUrlsInText,
  patterniseSegment,
} from "./url-sanitizer.js";

describe("sanitizeUrl — credential/identity redaction", () => {
  it.each<[string, Array<[string, string]>]>([
    [
      "strips the query string but signals one was present",
      [
        [
          "https://api.example.com/v1/stream?token=abc.def.ghi&u=42",
          "https://api.example.com/v1/stream?…",
        ],
      ],
    ],
    [
      "strips the fragment too",
      [["https://example.com/p#access_token=xyz", "https://example.com/p#…"]],
    ],
    [
      "strips user:pass@ userinfo",
      [[["https://user", "secret"].join(":") + "@example.com/path", "https://example.com/path"]],
    ],
    [
      "patternises id / token-shaped path segments, keeps route words",
      [
        [
          "https://api.example.com/users/12345/profile",
          "https://api.example.com/users/:id/profile",
        ],
        [
          "https://cdn.example.com/s/eyJhbGciOiJI1NiJ9aGVsbG8x/clip.m3u8",
          "https://cdn.example.com/s/:id/clip.m3u8",
        ],
      ],
    ],
    [
      "collapses opaque blob:/data: urls to just the scheme",
      [
        ["blob:https://example.com/9f1c-uuid-here", "blob:…"],
        ["data:text/html;base64,SGVsbG8=", "data:…"],
      ],
    ],
    ["returns non-URL input unchanged", [["not a url", "not a url"]]],
  ])("sanitizeUrl: %s", (_label, pairs) => {
    for (const [input, expected] of pairs) expect(sanitizeUrl(input)).toBe(expected);
  });
});

describe("patterniseSegment — token heuristic is conservative", () => {
  it("keeps human route words (no digit → never a token)", () => {
    expect(patterniseSegment("documentation")).toBe("documentation");
    expect(patterniseSegment("profile")).toBe("profile");
    expect(patterniseSegment("v2")).toBe("v2"); // short, under the length floor
  });

  it("redacts long high-entropy mixed tokens", () => {
    expect(patterniseSegment("aB3xK9zQ1mN7pR2tV5wL")).toBe(":id");
  });
});

describe("sanitizeUrlsInText — url substrings inside free text", () => {
  it.each([
    [
      "redacts a credentialled url embedded in a console message",
      'WebSocket connection to "wss://rt.example.com/ws?token=SEKRET99" failed',
      'WebSocket connection to "wss://rt.example.com/ws?…" failed',
    ],
    [
      "redacts multiple urls in one line independently",
      "from https://a.example.com/x?k=1 to http://b.example.com/y/12345",
      "from https://a.example.com/x?… to http://b.example.com/y/:id",
    ],
    [
      "drops a query that holds brackets",
      "GET https://a.example.com/s?f[0]=1&k=SEKRET99 failed",
      "GET https://a.example.com/s?… failed",
    ],
    [
      "drops the query after brackets in the path",
      "GET https://a.example.com/f(1)/x?k=SEKRET99 failed",
      "GET https://a.example.com/f(1)/x?… failed",
    ],
    [
      "drops the query of a URL on an IPv6 host",
      "GET http://[::1]:8080/x?k=SEKRET99 failed",
      "GET http://[::1]:8080/x?… failed",
    ],
    [
      "drops userinfo before a bare IPv6 host",
      `GET http://${["user", "SEKRET99"].join(":")}@[::1] failed`,
      "GET http://[::1]/ failed",
    ],
    [
      "keeps the brackets around a URL and redacts both URLs of a link",
      "see (https://a.example.com/x?k=1) or [https://b.example.com/y](https://b.example.com/z?k=1)",
      "see (https://a.example.com/x?…) or [https://b.example.com/y](https://b.example.com/z?…)",
    ],
    [
      "patternises a path that punctuation follows",
      "{https://a.example.com/users/12345}, (https://a.example.com/reset/AbC123def456ghi789jkl).",
      "{https://a.example.com/users/:id}, (https://a.example.com/reset/:id).",
    ],
    [
      "drops the query of a URL nested in a path",
      "https://a.example.com/next_https://b.example.com/?k=SEKRET99",
      "https://a.example.com/next_https://b.example.com/?…",
    ],
    [
      "drops the query of a URL without a host",
      "https://a.example.com/f(1)/https://?k=SEKRET99",
      "https://a.example.com/f(1)/https://?…",
    ],
    [
      "redacts a URL joined to one on an IPv6 host",
      `http://[::1]/x,https://${["user", "SEKRET99"].join(":")}@b.example.com/users/12345`,
      "http://[::1]/x,https://b.example.com/users/:id",
    ],
  ])("sanitizeUrlsInText: %s", (_label, input, expected) => {
    expect(sanitizeUrlsInText(input)).toBe(expected);
  });
});

describe("redactUrlForLog: a URL as a log line prints it", () => {
  const userinfo = ["user", "hunter2"].join(":");
  it.each<[string, string, string]>([
    [
      "drops userinfo",
      `http://${userinfo}@127.0.0.1:9222/json/version`,
      "http://127.0.0.1:9222/json/version",
    ],
    [
      "replaces a query with a marker",
      "https://x.test/reset?token=abc123&next=home",
      "https://x.test/reset?…",
    ],
    [
      "replaces a fragment with a marker",
      "https://x.test/cb#access_token=abc123",
      "https://x.test/cb#…",
    ],
    [
      "userinfo, query and fragment together",
      `wss://${userinfo}@rt.x.test:8443/ws?ticket=abc#frag`,
      "wss://rt.x.test:8443/ws?…#…",
    ],
    ["keeps an IPv6 host and port", "http://[::1]:9222/json?key=abc", "http://[::1]:9222/json?…"],
    [
      "prints an identifier in the path as :id, as tool output does",
      "ws://127.0.0.1:9222/devtools/browser/0a1b2c3d-1111-2222-3333-444455556666",
      "ws://127.0.0.1:9222/devtools/browser/:id",
    ],
    ["keeps a file path", "file:///srv/site/page.html?draft=1", "file:///srv/site/page.html?…"],
    ["collapses a data: URL to its scheme", "data:text/html,<p>hi</p>", "data:…"],
    ["leaves a URL with nothing to strip alone", "https://x.test/a/b", "https://x.test/a/b"],
    ["leaves a bare host and port alone", "localhost:9222", "localhost:9222"],
    ["leaves about:blank alone", "about:blank", "about:blank"],
    [
      "drops userinfo from a bare host and port",
      `${userinfo}@127.0.0.1:9222/json?x=1`,
      "127.0.0.1:9222/json?…",
    ],
    ["cuts text that is no URL at its first ? or #", "not a url ?token=abc#frag", "not a url ?…"],
    ["cuts at a # that comes first", "page#section?x=1", "page#…"],
    ["leaves plain text alone", "no url here", "no url here"],
    ["leaves an empty string alone", "", ""],
  ])("%s", (_label, input, expected) => {
    expect(redactUrlForLog(input)).toBe(expected);
  });

  it("never returns a query value, fragment or password for any row shape", () => {
    const out = [
      redactUrlForLog(`https://${userinfo}@x.test/p?token=tok-12345#frag-67890`),
      redactUrlForLog("x.test/p?token=tok-12345#frag-67890"),
    ].join(" ");
    expect(out).not.toMatch(/hunter2|tok-12345|frag-67890/);
  });
});

describe("sanitizeUrl / redactUrlForLog with preserveAssetFilename", () => {
  const opts = { preserveAssetFilename: true };

  it.each<[string, string, string]>([
    [
      "preserves hashed .js bundle filename",
      "https://cdn.example.com/assets/chunk-a1b2c3d4e5f6.js",
      "https://cdn.example.com/assets/chunk-a1b2c3d4e5f6.js",
    ],
    [
      "preserves hashed .mjs bundle filename",
      "https://cdn.example.com/assets/vendor-a1b2c3d4e5f67890.mjs",
      "https://cdn.example.com/assets/vendor-a1b2c3d4e5f67890.mjs",
    ],
    [
      "preserves hashed .cjs bundle filename",
      "https://cdn.example.com/assets/runtime.a1b2c3d4e5f67890.cjs",
      "https://cdn.example.com/assets/runtime.a1b2c3d4e5f67890.cjs",
    ],
    [
      "preserves hashed .css bundle filename",
      "https://cdn.example.com/assets/main.9f8e7d6c12345678.css",
      "https://cdn.example.com/assets/main.9f8e7d6c12345678.css",
    ],
    [
      "preserves hashed .wasm bundle filename",
      "https://cdn.example.com/assets/engine.1234567890abcdef.wasm",
      "https://cdn.example.com/assets/engine.1234567890abcdef.wasm",
    ],
    [
      "preserves hashed .map sourcemap filename",
      "https://cdn.example.com/assets/chunk-a1b2c3d4e5f6.js.map",
      "https://cdn.example.com/assets/chunk-a1b2c3d4e5f6.js.map",
    ],
    [
      "preserves pure content-hash filename with .js extension",
      "https://cdn.example.com/assets/0123456789abcdef1234567890abcdef.js",
      "https://cdn.example.com/assets/0123456789abcdef1234567890abcdef.js",
    ],
    [
      "still redacts earlier path IDs, userinfo, query strings and fragments",
      "https://user:secret@cdn.example.com/tenants/0a1b2c3d-1111-2222-3333-444455556666/users/12345/aB3xK9zQ1mN7pR2tV5wL/chunk-a1b2c3d4e5f6.js?token=xyz#frag", // trufflehog:ignore
      "https://cdn.example.com/tenants/:id/users/:id/:id/chunk-a1b2c3d4e5f6.js?…#…",
    ],
    [
      "still redacts non-final segments that happen to end with .js",
      "https://cdn.example.com/chunk-a1b2c3d4e5f67890.js/profile",
      "https://cdn.example.com/:id/profile",
    ],
    [
      "still redacts non-asset opaque trailing filenames",
      "https://cdn.example.com/exports/aB3xK9zQ1mN7pR2tV5wL.json",
      "https://cdn.example.com/exports/:id",
    ],
    [
      "still collapses blob: and data: URLs",
      "blob:https://cdn.example.com/chunk-a1b2c3d4e5f6.js",
      "blob:…",
    ],
  ])("%s", (_label, input, expected) => {
    expect(sanitizeUrl(input, opts)).toBe(expected);
    expect(redactUrlForLog(input, opts)).toBe(expected);
  });

  it("keeps default behavior unchanged when preserveAssetFilename is omitted", () => {
    expect(sanitizeUrl("https://cdn.example.com/assets/chunk-a1b2c3d4e5f6.js")).toBe(
      "https://cdn.example.com/assets/:id",
    );
  });
});
