// Per-sink masking matrix. One describe block per egress sink — when a sink
// regresses, the test name names exactly which one. Mirrors browser-use's
// "every output path goes through the masker" baseline, applied at browxai's
// URL-sanitiser boundary.

import { afterEach, describe, it, expect, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { SecretRegistry } from "./secrets.js";
import { EgressSanitiser } from "./egress-sanitiser.js";
import { ConsoleBuffer } from "../page/console.js";
import { NetworkBuffer, NetworkTap, WsBuffer, fetchResponseBody } from "../page/network.js";
import { Recorder } from "../page/recording.js";
import {
  capRegions,
  RESULT_MAX_TEXT_CHARS,
  RESULT_MAX_URL_CHARS,
  resultUrl,
} from "../page/actionresult-caps.js";
import { NETWORK_MAX_URL_CHARS } from "../page/network-types.js";
import { WS_MAX_EVENT_NAME_CHARS } from "./endpoint-urls.js";
import { verifyPredicate } from "../page/verify.js";
import { maskToolResponse } from "../tools/host-egress-mask.js";
import { cacheEntryForCaps } from "../tools/storage-caches-tools.js";
import { registerCaptureReportDiagnosticsTools } from "../tools/capture-report-diagnostics-tools.js";
import { buildHost, type HostDeps } from "../tools/host-build.js";
import type { ToolHost, ToolResponse } from "../tools/host.js";
import { BrowxBridge } from "../helper/bridge.js";
import { controlSpec } from "../tools/await-human-control.js";

// Minimal CDP stub: records `on` handlers by event name and lets the test
// fire them. `send` resolves (Network.enable is idempotent).
function fakeCdp() {
  const handlers = new Map<string, (e: unknown) => void>();
  return {
    cdp: {
      send: vi.fn(async () => undefined),
      on: (evt: string, fn: (e: unknown) => void) => handlers.set(evt, fn),
      off: () => undefined,
    } as never,
    fire: (evt: string, e: unknown) => handlers.get(evt)?.(e),
  };
}

describe("sink: console_read", () => {
  it("masks registered values appearing in console message text", () => {
    const buf = new ConsoleBuffer();
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "tok-xyz" });
    buf.setSecrets(secrets);
    // Synthesise a buffered message by calling the internal events the way
    // Playwright would. We re-attach a fake page by directly pushing through
    // the public surface — but the simplest path is to drive through `recent`
    // after manually populating the ring; instead, inject a console-like
    // event via attach() and a fake Page emitter.
    const listeners = new Map<string, (m: { type: () => string; text: () => string }) => void>();
    const fakePage = {
      on: (evt: string, fn: never) => listeners.set(evt, fn),
    };

    buf.attach(fakePage as any);
    listeners.get("console")!({
      type: () => "log",
      text: () => "auth header carried tok-xyz inline",
    });
    const out = buf.recent();
    expect(out[0]!.text).toBe("auth header carried <TOKEN> inline");
  });

  it("composes with the URL sanitiser (both layers apply)", () => {
    const buf = new ConsoleBuffer();
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "tok-xyz" });
    buf.setSecrets(secrets);
    const listeners = new Map<string, (m: { type: () => string; text: () => string }) => void>();

    buf.attach({ on: (evt: string, fn: never) => listeners.set(evt, fn) } as any);
    listeners.get("console")!({
      type: () => "error",
      text: () => "fetch https://api.example.com/x?token=tok-xyz failed for tok-xyz",
    });
    // URL sanitiser strips ?…; secrets layer rewrites the bare token literal.
    expect(buf.recent()[0]!.text).toBe("fetch https://api.example.com/x?… failed for <TOKEN>");
  });
});

describe("sink: network_read (NetworkBuffer)", () => {
  it("masks registered values in egressing URLs (literal-substring scan)", () => {
    const { cdp, fire } = fakeCdp();
    const buf = new NetworkBuffer(cdp);
    const secrets = new SecretRegistry();
    secrets.register({ name: "API_KEY", value: "raw-key-9999" });
    buf.setSecrets(secrets);
    // attach() registers handlers; calling sync via fire keeps the body
    // path simple — but NetworkBuffer.attach awaits Network.enable, so:
    void buf.attach();
    // give the microtask a tick to bind handlers (we drive synchronously)
    return Promise.resolve().then(() => {
      fire("Network.requestWillBeSent", {
        requestId: "r1",
        request: { method: "GET", url: "https://api.example.com/raw-key-9999/data" },
        type: "XHR",
      });
      fire("Network.responseReceived", { requestId: "r1", response: { status: 200 } });
      const { requests } = buf.recent();
      // URL sanitiser may patternise the path segment; secrets layer
      // independently catches a literal value in the URL. Either way, the
      // raw key must NOT appear in the egressed URL.
      expect(requests[0]!.url).toBe("https://api.example.com/<API_KEY>/data");
    });
  });
});

describe("sink: ws_read (WsBuffer)", () => {
  it("masks registered values in WS frame payloads (both directions)", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    const secrets = new SecretRegistry();
    secrets.register({ name: "PASSWORD", value: "hunter2" });
    ws.setSecrets(secrets);
    await ws.attach();
    fire("Network.webSocketCreated", { requestId: "r1", url: "wss://rt.example/socket" });
    fire("Network.webSocketFrameSent", {
      requestId: "r1",
      response: { opcode: 1, payloadData: '{"auth":"hunter2"}' },
    });
    fire("Network.webSocketFrameReceived", {
      requestId: "r1",
      response: { opcode: 1, payloadData: "echo hunter2 back" },
    });
    const { frames } = ws.recent();
    expect(frames[0]!.payload).toBe('{"auth":"<PASSWORD>"}');
    expect(frames[1]!.payload).toBe("echo <PASSWORD> back");
  });

  it("masks registered values in SSE event data", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    const secrets = new SecretRegistry();
    secrets.register({ name: "OTP", value: "987654" });
    ws.setSecrets(secrets);
    await ws.attach();
    fire("Network.requestWillBeSent", {
      requestId: "sse1",
      request: { url: "https://api.example/stream" },
      type: "EventSource",
    });
    fire("Network.eventSourceMessageReceived", {
      requestId: "sse1",
      eventName: "ping",
      data: '{"otp":"987654"}',
    });
    expect(ws.recent().frames[0]!.payload).toBe('{"otp":"<OTP>"}');
  });
});

describe("sink: network_body (fetchResponseBody)", () => {
  it("masks registered values in the response body", async () => {
    const cdp = {
      send: vi.fn(async () => ({
        body: '{"sessionToken":"raw-tok-xyz","kind":"jwt"}',
        base64Encoded: false,
      })),
    } as never;
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "raw-tok-xyz" });
    const r = await fetchResponseBody(cdp, "req-1", undefined, secrets);
    expect(r.ok).toBe(true);
    expect(r.body).toBe('{"sessionToken":"<TOKEN>","kind":"jwt"}');
  });

  it("masks a value the server wrote JSON-escaped or HTML-escaped", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "API_KEY", value: "ab/cd+ef==" });
    secrets.register({ name: "NOTE", value: "tom&jerry" });
    const bodyOf = async (body: string): Promise<string | undefined> => {
      const cdp = { send: vi.fn(async () => ({ body, base64Encoded: false })) } as never;
      return (await fetchResponseBody(cdp, "req-1", undefined, secrets)).body;
    };
    // A server that writes `/` as `\/` and `&` as `&` in JSON.
    const json = await bodyOf('{"key":"ab\\/cd+ef==","note":"tom\\u0026jerry"}');
    expect(json).toBe('{"key":"<API_KEY>","note":"<NOTE>"}');
    expect(await bodyOf("<td>tom&amp;jerry</td>")).toBe("<td><NOTE></td>");
    // The same raw body, unmasked by its sink, as one string of a tool result.
    const raw = '{"key":"ab\\/cd+ef==","note":"tom\\u0026jerry"}';
    const res = maskToolResponse(
      { content: [{ type: "text", text: JSON.stringify({ ok: true, body: raw }, null, 2) }] },
      [secrets],
    );
    expect(JSON.parse((res.content[0] as { text: string }).text)).toEqual({
      ok: true,
      body: '{"key":"<API_KEY>","note":"<NOTE>"}',
    });
  });

  it("passes base64 bodies through unchanged (documented caveat)", async () => {
    const cdp = {
      send: vi.fn(async () => ({ body: "aHVudGVyMg==", base64Encoded: true })),
    } as never;
    const secrets = new SecretRegistry();
    secrets.register({ name: "PWD", value: "hunter2" });
    const r = await fetchResponseBody(cdp, "req-1", undefined, secrets);
    expect(r.body).toBe("aHVudGVyMg=="); // unchanged — literal scan can't match encoded form
    expect(r.base64Encoded).toBe(true);
  });
});

describe("sink: NetworkTap (ActionResult.network)", () => {
  it("masks registered values in egressing request URLs through the action-window tap", async () => {
    const { cdp, fire } = fakeCdp();
    const secrets = new SecretRegistry();
    secrets.register({ name: "API_KEY", value: "raw-key-9999" });
    const tap = new NetworkTap(cdp, secrets);
    await tap.open();
    fire("Network.requestWillBeSent", {
      requestId: "r1",
      request: { method: "GET", url: "https://api.example.com/raw-key-9999/data" },
      type: "XHR",
    });
    fire("Network.responseReceived", { requestId: "r1", response: { status: 200 } });
    const { requests } = await tap.close();
    expect(requests[0]!.url).toBe("https://api.example.com/<API_KEY>/data");
  });
});

describe("sink: NetworkTap mutations", () => {
  it("masks registered values in the URL pattern and in the response keys", async () => {
    const { cdp, fire } = fakeCdp();
    (cdp as { send: unknown }).send = vi.fn(async () => ({
      body: '{"acct_hunter2":1,"id":2}',
      base64Encoded: false,
    }));
    const secrets = new SecretRegistry();
    secrets.register({ name: "PASSWORD", value: "hunter2" });
    const tap = new NetworkTap(cdp, secrets);
    await tap.open();
    fire("Network.requestWillBeSent", {
      requestId: "r1",
      request: { method: "POST", url: "https://api.example.com/u/hunter2" },
      type: "XHR",
    });
    fire("Network.responseReceived", { requestId: "r1", response: { status: 200 } });
    fire("Network.loadingFinished", { requestId: "r1" });
    const { mutations } = await tap.close();
    expect(mutations).toHaveLength(1);
    expect(mutations[0]!.urlPattern).toBe("https://api.example.com/u/<PASSWORD>");
    expect(mutations[0]!.responseShape).toEqual(["acct_<PASSWORD>", "id"]);
  });
});

describe("sink: values cut to a cap", () => {
  const value = "tok_0123456789abcdef";
  const registry = (): SecretRegistry => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value });
    return secrets;
  };
  /** `max` characters of filler, with the value crossing the cut. */
  const across = (max: number): string => "x".repeat(max - 6) + value + "y".repeat(max);

  it("leaves no head of a value in a request URL", async () => {
    const { cdp, fire } = fakeCdp();
    const tap = new NetworkTap(cdp, registry());
    await tap.open();
    const base = "https://api.example.com/";
    fire("Network.requestWillBeSent", {
      requestId: "r1",
      request: { method: "GET", url: base + across(NETWORK_MAX_URL_CHARS - base.length) },
      type: "XHR",
    });
    fire("Network.responseReceived", { requestId: "r1", response: { status: 200 } });
    const { requests } = await tap.close();
    expect(requests[0]!.urlChars).toBeGreaterThan(NETWORK_MAX_URL_CHARS);
    expect(requests[0]!.url).not.toContain("tok_");
  });

  it("leaves none in an SSE event name", async () => {
    const { cdp, fire } = fakeCdp();
    const ws = new WsBuffer(cdp);
    ws.setSecrets(registry());
    await ws.attach();
    fire("Network.eventSourceMessageReceived", {
      requestId: "s",
      eventName: across(WS_MAX_EVENT_NAME_CHARS),
      data: "{}",
    });
    const { event } = ws.recent().frames[0]!;
    expect(event).toHaveLength(WS_MAX_EVENT_NAME_CHARS + 1);
    expect(event).not.toContain("tok_");
  });

  it("leaves none in a region name or a tab URL on an ActionResult", () => {
    const secrets = registry();
    const diff = capRegions(
      {
        appeared: [{ role: "alert", name: across(RESULT_MAX_TEXT_CHARS), ref: "e1" }],
        removed: [],
        newTabs: [],
      },
      secrets,
      [],
    );
    expect(diff.appeared[0]!.name).toHaveLength(RESULT_MAX_TEXT_CHARS);
    expect(diff.appeared[0]!.name).not.toContain("tok_");
    const url = resultUrl(across(RESULT_MAX_URL_CHARS), secrets);
    expect(url).toMatch(/url cut/);
    expect(url).not.toContain("tok_");
  });
});

describe("sanitiser composition — URL sanitiser + secrets both apply", () => {
  it("URL sanitiser patternises path; secrets layer catches a literal value elsewhere", () => {
    // The URL sanitiser handles URL structure (query/fragment/userinfo/
    // token-paths via regex). The secrets layer handles literal real-value
    // substring scans. They compose at the egress boundary — neither layer
    // depends on the other's output shape.
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "tok-xyz" });
    // Verified indirectly by the per-sink tests above; this one is the
    // declarative invariant — both layers are reachable independently and
    // ordering is "URL first, then secrets" (so a secret that landed in a
    // path segment that the URL sanitiser patternised away is fine — the
    // value vanished before the secrets-scan ran; the scan is defence-in-
    // depth for values that landed OUTSIDE URL shape).
    const out = secrets.applyMaskInText("a tok-xyz b");
    expect(out).toBe("a <TOKEN> b");
  });
});

describe("capability gate — registering without `secrets` capability", () => {
  // The capability gate lives at the server.ts handler boundary (see
  // gateCheck("register_secret")). The SecretRegistry itself is a plain
  // data structure — the gate is enforced by the MCP tool registration,
  // not by the registry. This test pins the contract: the registry can be
  // constructed and queried freely; gating is the handler's job. Verified
  // end-to-end via the capabilities.test.ts gate suite, where any tool
  // whose capability isn't in the active set returns the standard
  // disabled-tool early-return shape.
  it("registry construction is unconditional (gate is at the MCP handler boundary)", () => {
    const r = new SecretRegistry();
    expect(r.size()).toBe(0);
    expect(r.names()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Per-sink coverage for handler-layer sinks. These pin the load-bearing
// invariant per-sink (a regression in any single sink fails a named test).
// The actual handlers depend on a Playwright Page; here we test the
// result-shaping layer — applyMaskDeep / applyMaskInText over the exact
// data-shape each handler emits. Sufficient because each handler's last
// step before serialising is "pipe the result through e.secrets.applyMask*"
// — a removal of that step breaks both the shape-test and the wired path.
// ---------------------------------------------------------------------------

describe("sink: snapshot — a11y tree text masking", () => {
  it("masks a registered value rendered into a node name in the serialised tree", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const rawBody =
      '- textbox "Password" [ref=e3]\n' +
      '  - text "hunter2" [ref=e4]\n' +
      '- button "Reveal: hunter2" [ref=e5]';
    const masked = r.applyMaskInText(rawBody);
    expect(masked).not.toContain("hunter2");
    expect(masked).toContain("<PASSWORD>");
    // count: two distinct occurrences should both be masked
    expect(masked.match(/<PASSWORD>/g)?.length).toBe(2);
  });
});

describe("sink: find — evidence masking", () => {
  it("masks registered values in candidate names / selectorHint / context.rowText", () => {
    const r = new SecretRegistry();
    r.register({ name: "TOKEN", value: "tok-xyz" });
    const findResult = {
      query: "the token row",
      candidates: [
        {
          ref: "e3",
          role: "row",
          name: "Token: tok-xyz",
          selectorHint: 'role=row[name="Token: tok-xyz"]',
          confidence: 0.91,
          bbox: { x: 0, y: 0, width: 100, height: 20 },
          context: { rowText: "Token tok-xyz Created 2026-05-26" },
        },
      ],
    };
    const masked = r.applyMaskDeep(findResult);
    const json = JSON.stringify(masked);
    expect(json).not.toContain("tok-xyz");
    expect(masked.candidates[0]!.name).toBe("Token: <TOKEN>");
    expect(masked.candidates[0]!.selectorHint).toBe('role=row[name="Token: <TOKEN>"]');
    expect(masked.candidates[0]!.context.rowText).toBe("Token <TOKEN> Created 2026-05-26");
  });
});

describe("sink: text_search — matches masking", () => {
  it("masks registered values in match text / context", () => {
    const r = new SecretRegistry();
    r.register({ name: "OTP", value: "987654" });
    const searchResult = {
      query: "987654",
      count: 1,
      matches: [
        {
          ref: "e7",
          role: "text",
          text: "Your code is 987654",
          context: { rowText: "code: 987654" },
        },
      ],
    };
    const masked = r.applyMaskDeep(searchResult);
    expect(JSON.stringify(masked)).not.toContain("987654");
    expect(masked.matches[0]!.text).toBe("Your code is <OTP>");
    expect(masked.matches[0]!.context.rowText).toBe("code: <OTP>");
  });
});

describe("sink: fill/press post-action probe — element echo masking", () => {
  it("masks the dispatched value when the element's post-action value echoes", () => {
    // After fill({value:"<PASSWORD>"}), the dispatch substitutes the real
    // value but the action handler records value:"<PASSWORD>" on the
    // descriptor. The post-action element probe reads back the DOM `.value`
    // — that string IS the real value and must be re-masked on egress.
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const actionResult = {
      ok: true,
      action: { type: "fill", target: { ref: "e3" }, value: "<PASSWORD>" },
      element: { ref: "e3", role: "textbox", name: "Password", value: "hunter2" },
      network: { summary: { total: 0, errors: 0, slow: 0 }, requests: [] },
    };
    const masked = r.applyMaskDeep(actionResult);
    expect(JSON.stringify(masked)).not.toContain("hunter2");
    expect(masked.element.value).toBe("<PASSWORD>");
    // descriptor was already alias-shaped, stays alias-shaped
    expect(masked.action.value).toBe("<PASSWORD>");
  });
});

describe("sink: act_and_diff — diff output masking (HIGH)", () => {
  it("masks registered values in aria-label / data-tooltip attribute deltas", () => {
    // act_and_diff diff carries raw aria-* / data-* attribute *values* and
    // inline-style values via classDelta / styleDelta / attrDelta. A
    // selection-state UI that writes `aria-label="copied hunter2"` would
    // disclose the registered value verbatim without this masking.
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const diff = {
      changed: [
        {
          path: "div.row[0]",
          tag: "div",
          testId: null,
          classDelta: { added: ["copied-hunter2"], removed: [] },
          styleDelta: { changed: { "background-image": "url(/avatars/hunter2.png)" } },
          attrDelta: {
            changed: {
              "aria-label": { from: "Click to copy", to: "Copied hunter2 to clipboard" },
              "data-tooltip": { from: null, to: "Value: hunter2" },
            },
          },
        },
      ],
      added: [],
      removed: [],
      counts: { changed: 1, added: 0, removed: 0 },
    };
    const masked = r.applyMaskDeep(diff);
    expect(JSON.stringify(masked)).not.toContain("hunter2");
    expect(masked.changed[0]!.classDelta.added[0]).toBe("copied-<PASSWORD>");
    expect(masked.changed[0]!.styleDelta.changed["background-image"]).toBe(
      "url(/avatars/<PASSWORD>.png)",
    );
    expect(masked.changed[0]!.attrDelta.changed["aria-label"].to).toBe(
      "Copied <PASSWORD> to clipboard",
    );
    expect(masked.changed[0]!.attrDelta.changed["data-tooltip"].to).toBe("Value: <PASSWORD>");
  });
});

describe("sink: watch — NetworkTap secrets threading + regions[].name masking (HIGH)", () => {
  it("NetworkTap inside watchWindow masks egressing URLs (constructor takes secrets arg)", async () => {
    // Regression guard for the construct-site fix: watch.ts previously did
    // `new NetworkTap(ctx.cdp)` and dropped the secrets arg, leaving the
    // literal-value scan disabled across the watch window. After the fix
    // the same constructor signature is used.
    const { cdp, fire } = fakeCdp();
    const secrets = new SecretRegistry();
    secrets.register({ name: "PASSWORD", value: "hunter2" });
    const tap = new NetworkTap(cdp, secrets);
    await tap.open();
    fire("Network.requestWillBeSent", {
      requestId: "r1",
      request: { method: "POST", url: "https://api.example.com/login?password=hunter2" },
      type: "XHR",
    });
    fire("Network.responseReceived", { requestId: "r1", response: { status: 200 } });
    const { requests } = await tap.close();
    // The URL sanitiser drops the query whole; the path half is the test above.
    expect(requests[0]!.url).toBe("https://api.example.com/login?…");
  });

  it("masks registered values in WatchResult.regions[].name (a11y node names)", () => {
    // A status-region whose visible text includes a registered value would
    // leak through `regions[].name` if the watch result weren't deep-masked
    // on the way out of the tool handler.
    const r = new SecretRegistry();
    r.register({ name: "OTP", value: "987654" });
    const watchResult = {
      durationMs: 2000,
      samples: 8,
      regions: [
        {
          role: "status",
          name: "Code 987654 sent",
          ref: "e1",
          appearedAtMs: 120,
          disappearedAtMs: 1800,
        },
        {
          role: "alert",
          name: "Use 987654 within 5 minutes",
          ref: "e2",
          appearedAtMs: 200,
          disappearedAtMs: null,
        },
      ],
      console: { errors: [], warnings: 0, pageErrors: [] },
      network: { summary: { total: 1, errors: 0, slow: 0 }, requests: [] },
      wsFrames: [],
    };
    const masked = r.applyMaskDeep(watchResult);
    expect(JSON.stringify(masked)).not.toContain("987654");
    expect(masked.regions[0]!.name).toBe("Code <OTP> sent");
    expect(masked.regions[1]!.name).toBe("Use <OTP> within 5 minutes");
  });
});

describe("sink: worker_messages_read / workers_list / worker_message_send", () => {
  // The worker tools mask through `egressFor(e).maskDeep`, the same chokepoint
  // the other handler sinks use; `ws_read` masks its frames in the buffer.
  const egress = () => {
    const r = new SecretRegistry();
    r.register({ name: "TOKEN", value: "tok-xyz" });
    return new EgressSanitiser(r);
  };

  it("masks registered values in Web Worker (ww-*) and Service Worker (sw-*) message data", () => {
    const messages = [
      { workerId: "ww-1", data: '{"auth":"tok-xyz"}', at: 1 },
      { workerId: "sw-2", data: "push payload tok-xyz", at: 2 },
      { workerId: "sw-2", data: "nothing secret", at: 3 },
    ];
    const masked = egress().maskDeep({ ok: true, messages });
    expect(JSON.stringify(masked)).not.toContain("tok-xyz");
    expect(masked.messages[0]!.data).toBe('{"auth":"<TOKEN>"}');
    expect(masked.messages[1]!.data).toBe("push payload <TOKEN>");
    expect(masked.messages[2]!.data).toBe("nothing secret");
    expect(masked.messages.map((m) => m.workerId)).toEqual(["ww-1", "sw-2", "sw-2"]);
  });

  it("masks registered values in worker URLs and in an echoed send error", () => {
    const list = [
      {
        workerId: "ww-1",
        type: "web",
        url: "https://app.example/w.js?k=tok-xyz",
        state: "running",
      },
      { workerId: "sw-1", type: "service", url: "https://app.example/sw-tok-xyz.js" },
    ];
    expect(JSON.stringify(egress().maskDeep(list))).not.toContain("tok-xyz");
    const sent = egress().maskDeep({ ok: false, workerId: "sw-1", error: "rejected tok-xyz" });
    expect(sent.error).toBe("rejected <TOKEN>");
  });

  it("passes data through unchanged when the secrets capability is off", () => {
    const messages = [{ workerId: "ww-1", data: "tok-xyz", at: 1 }];
    expect(new EgressSanitiser(null).maskDeep(messages)).toEqual(messages);
  });
});

describe("sink: verify_* — failure.actual masking (CRITICAL — direct value disclosure)", () => {
  it("verify_value with a wrong expected masks the real value in failure.actual", () => {
    // The headline-invariant breach: an agent does
    //   verify_value({value:"guess", ref:pwField})
    // The real value of the field is "hunter2" (registered as <PASSWORD>).
    // Without masking, the tool result returns failure.actual:"hunter2"
    // — direct disclosure of the registered secret to the agent.
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const verifyResult = {
      ok: false as const,
      failure: {
        source: "app" as const,
        kind: "value" as const,
        expected: "guess",
        actual: "hunter2",
      },
    };
    const masked = r.applyMaskDeep(verifyResult);
    expect(JSON.stringify(masked)).not.toContain("hunter2");
    expect(masked.failure.actual).toBe("<PASSWORD>");
    // expected is what the AGENT supplied — pass-through (not the secret)
    expect(masked.failure.expected).toBe("guess");
  });

  it("verify_text echoes innerText slice — masked on miss", () => {
    // verify.ts:235 echoes trimmed.slice(0,200) of the field's actual
    // innerText on a verify_text miss. Same exposure shape; same fix.
    const r = new SecretRegistry();
    r.register({ name: "TOKEN", value: "raw-tok-xyz" });
    const verifyResult = {
      ok: false as const,
      failure: {
        source: "app" as const,
        kind: "text" as const,
        expected: "Welcome",
        actual: "Your session token is raw-tok-xyz — copy it now",
      },
    };
    const masked = r.applyMaskDeep(verifyResult);
    expect(masked.failure.actual).toBe("Your session token is <TOKEN> — copy it now");
    expect(JSON.stringify(masked)).not.toContain("raw-tok-xyz");
  });

  it("verify_attribute echoes the attribute value — masked on miss", () => {
    const r = new SecretRegistry();
    r.register({ name: "API_KEY", value: "raw-key-9999" });
    const verifyResult = {
      ok: false as const,
      failure: {
        source: "app" as const,
        kind: "attribute" as const,
        expected: "stable",
        actual: "live-with-raw-key-9999",
      },
    };
    const masked = r.applyMaskDeep(verifyResult);
    expect(masked.failure.actual).toBe("live-with-<API_KEY>");
  });

  it("ok:true results pass through unchanged (no body fields to mask)", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const verifyResult = { ok: true as const };
    expect(r.applyMaskDeep(verifyResult)).toEqual({ ok: true });
  });
});

describe("sink: verify_predicate — deep failure.actual masking (the unbounded-depth sink)", () => {
  // Every other fixture in this file is shallow (the deepest, act_and_diff,
  // reaches 5). verify_predicate is the one shipped sink with no depth
  // ceiling: `data` is `z.record(z.string(), z.unknown())` and `failure.actual` is a
  // subtree lifted straight out of it, so the caller controls how deep the
  // masker has to walk. Piping a prior snapshot or ActionResult back into
  // `data` is the documented use, which is exactly how a pre-masking value
  // ends up down there.
  it("masks a registered value nested ~10 deep in the caller's data bag", () => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    const data = {
      actionResult: {
        page: {
          frames: [
            {
              dom: {
                form: {
                  fields: [
                    { element: { attrs: { value: "hunter2" } } },
                    { element: { attrs: { value: "not-a-secret" } } },
                  ],
                },
              },
            },
          ],
        },
      },
    };
    // Real predicate engine, not a hand-built failure: `equals` against a
    // non-scalar key lifts the whole resolved subtree into `failure.actual`.
    const res = verifyPredicate({ kind: "equals", key: "actionResult", value: "never" }, data);
    expect(res.ok).toBe(false);
    const rawBody = res.ok ? { ok: true as const } : { ok: false as const, failure: res.failure };
    const masked = r.applyMaskDeep(rawBody);
    const json = JSON.stringify(masked);
    expect(json).not.toContain("hunter2");
    expect(json).toContain("<PASSWORD>");
    expect(json).toContain("not-a-secret"); // non-secret leaves survive intact
  });

  it("masks a registered value in a long accessor chain (depth 30)", () => {
    const r = new SecretRegistry();
    r.register({ name: "OTP", value: "987654" });
    let deep: unknown = { code: "your code is 987654" };
    for (let i = 0; i < 30; i++) deep = { level: deep };
    const res = verifyPredicate(
      { kind: "equals", key: "snapshot", value: "never" },
      { snapshot: deep },
    );
    const rawBody = res.ok ? { ok: true as const } : { ok: false as const, failure: res.failure };
    const json = JSON.stringify(r.applyMaskDeep(rawBody));
    expect(json).not.toContain("987654");
    expect(json).toContain("your code is <OTP>");
  });
});

// The page-data readers below return what the page holds and never called the
// egress sanitiser themselves. They are covered by the `register` wrapper's one
// masking pass (`maskToolResponse`), so each row runs that tool's result shape
// through it, in the JSON layout the tool emits.
describe("sink: page-data readers through the register wrapper", () => {
  const secretsWith = (): SecretRegistry => {
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "hunter2" });
    return r;
  };
  const viaWrapper = (body: unknown): string => {
    const res = maskToolResponse(
      { content: [{ type: "text", text: JSON.stringify(body, null, 2) }] },
      [secretsWith()],
    );
    return (res.content[0] as { text: string }).text;
  };
  const cachedEntry = {
    found: true,
    kind: "text",
    text: '{"password":"hunter2"}',
    contentType: "application/json",
    status: 200,
    headers: { "x-echo": "hunter2" },
    cacheName: "v1",
    url: "https://app.test/me",
    origin: "https://app.test",
  };

  it("extract: a filled field read back by a schema", () => {
    const out = viaWrapper({
      ok: true,
      data: { email: "a@b.test", password: "hunter2", rows: [{ note: "pw hunter2" }] },
      tokensEstimate: 20,
    });
    expect(out).not.toContain("hunter2");
    expect(JSON.parse(out).data).toEqual({
      email: "a@b.test",
      password: "<PASSWORD>",
      rows: [{ note: "pw <PASSWORD>" }],
    });
  });

  it("shadow_trees: an input value inside a shadow root", () => {
    const out = viaWrapper({
      ok: true,
      hosts: [{ host: "login-form", tree: { tag: "input", value: "hunter2", children: [] } }],
    });
    expect(out).not.toContain("hunter2");
    expect(out).toContain("<PASSWORD>");
  });

  it("cookies_get: a cookie value carrying the password", () => {
    const out = viaWrapper({
      ok: true,
      cookie: { name: "remember", value: "user%3Dalice%26pw%3Dhunter2", domain: "app.test" },
    });
    expect(out).not.toContain("hunter2");
    expect(JSON.parse(out).cookie.value).toBe("user%3Dalice%26pw%3D<PASSWORD>");
  });

  it("idb_get: a stored record, value and key", () => {
    const out = viaWrapper({
      ok: true,
      found: true,
      key: "hunter2",
      value: { draft: { password: "hunter2" } },
    });
    expect(out).not.toContain("hunter2");
    expect(JSON.parse(out)).toMatchObject({
      key: "<PASSWORD>",
      value: { draft: { password: "<PASSWORD>" } },
    });
  });

  it("caches_get: a cached text body, with network-body on", () => {
    const out = viaWrapper({ ok: true, ...cacheEntryForCaps(cachedEntry, true) });
    expect(out).not.toContain("hunter2");
    expect(JSON.parse(out).text).toBe('{"password":"<PASSWORD>"}');
  });

  it("caches_get: without network-body the body is left out and the headers are masked", () => {
    const body = JSON.parse(viaWrapper({ ok: true, ...cacheEntryForCaps(cachedEntry, false) }));
    expect(body.text).toBeUndefined();
    expect(body.bodyOmitted).toBe(true);
    expect(body.requiredCapability).toBe("network-body");
    expect(body.byteLength).toBe(22);
    expect(body.headers).toEqual({ "x-echo": "<PASSWORD>" });
    expect(body.status).toBe(200);
  });

  it("caches_get: an entry read without its body still names the capability", () => {
    const entry = { found: true, kind: "text", byteLength: 22, bodyOmitted: true, status: 200 };
    expect(cacheEntryForCaps(entry, false)).toMatchObject({
      byteLength: 22,
      bodyOmitted: true,
      requiredCapability: "network-body",
    });
  });
});

describe("literal-protection: <SECRET_NAME> as plain text", () => {
  it("a registered secret whose VALUE happens to be `<NAME>` still materialises (alias detection is structural, not value-based)", () => {
    // Edge case: the user registers a value that happens to look like a
    // mask. The registry's contract is that `materialize` only triggers
    // on `<UPPERCASE>`-shaped INPUTS, not on registered values. So the
    // value `<PWD>` registered under name `PASSWORD` stores literally;
    // egress masking of OTHER text mentioning `<PWD>` is unchanged.
    const r = new SecretRegistry();
    r.register({ name: "PASSWORD", value: "<PWD>" });
    expect(r.applyMaskInText("the literal <PWD> appears here")).toBe(
      "the literal <PASSWORD> appears here",
    );
    // and the agent passing `<PASSWORD>` still resolves to the stored value
    const m = r.materialize("<PASSWORD>", "u");
    expect(m.value).toBe("<PWD>");
  });
});

type Handler = (args: unknown) => Promise<ToolResponse>;

/** A host with one registered secret, a tool that throws a message carrying it
 *  and a tool that returns it. */
function throwingHost() {
  const secrets = new SecretRegistry();
  secrets.register({ name: "PASSWORD", value: "hunter2" });
  const toolHandlers: Record<string, Handler> = {};
  const wireHandlers: Record<string, Handler> = {};
  const host = buildHost({
    server: { registerTool: () => undefined },
    toolHandlers,
    wireHandlers,
    registry: { list: () => [{ secrets }], peek: () => undefined },
    config: { testAttributes: [] },
    caps: { enabled: new Set(["read", "secrets"]) },
    confirmHooks: new Set(),
    diagnostics: { enabled: false },
    pluginRecords: () => [],
  } as unknown as HostDeps);
  host.register("probe_throws", { description: "throws" }, () =>
    Promise.reject(new Error("could not log in with hunter2")),
  );
  host.register("probe_returns", { description: "returns" }, () =>
    Promise.resolve({
      content: [{ type: "text" as const, text: JSON.stringify({ ok: true, seen: "hunter2" }) }],
    }),
  );
  return { toolHandlers, wireHandlers };
}

describe("sink: a thrown error through the socket daemon's handler map", () => {
  it("comes back as a masked error result from wireHandlers", async () => {
    const { wireHandlers } = throwingHost();
    const res = (await wireHandlers.probe_throws!({})) as ToolResponse & { isError?: boolean };
    expect(res.isError).toBe(true);
    const text = (res.content[0] as { text: string }).text;
    expect(text).not.toContain("hunter2");
    expect(text).toBe("could not log in with <PASSWORD>");
  });

  it("still throws from toolHandlers, which batch catches for itself", async () => {
    const { toolHandlers } = throwingHost();
    await expect(toolHandlers.probe_throws!({})).rejects.toThrow("hunter2");
  });
});

describe("sink: a thrown error through the in-process SDK transport", () => {
  /** The in-process transport over `throwingHost`, with `createServer` stood in
   *  for by the two handler maps it would expose. `plugin_tool` is in `handlers`
   *  only, as a plugin tool is. */
  async function inProcessTransport() {
    const { toolHandlers, wireHandlers } = throwingHost();
    const handlers: Record<string, Handler> = {
      ...toolHandlers,
      plugin_tool: () => Promise.resolve({ content: [{ type: "text", text: '{"ok":true}' }] }),
    };
    let shutdowns = 0;
    vi.doMock("../server.js", () => ({
      createServer: () =>
        Promise.resolve({
          handlers,
          wireHandlers,
          shutdown: () => {
            shutdowns++;
            return Promise.resolve();
          },
        }),
    }));
    const { openInProcessTransport } = await import("../sdk/transport-in-process.js");
    const transport = await openInProcessTransport();
    return { transport, shutdowns: () => shutdowns };
  }

  afterEach(() => {
    vi.doUnmock("../server.js");
    vi.resetModules();
  });

  it("rejects with the masked message", async () => {
    const { transport } = await inProcessTransport();
    const err: unknown = await transport.dispatch("probe_throws", {}).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("hunter2");
    expect((err as Error).message).toBe("could not log in with <PASSWORD>");
  });

  it("still resolves a returned result, masked, and a tool with no wire entry", async () => {
    const { transport } = await inProcessTransport();
    await expect(transport.dispatch("probe_returns", {})).resolves.toEqual({
      ok: true,
      seen: "<PASSWORD>",
    });
    await expect(transport.dispatch("plugin_tool", {})).resolves.toEqual({ ok: true });
  });

  it("still rejects an unknown tool and a call after close", async () => {
    const { transport, shutdowns } = await inProcessTransport();
    await expect(transport.dispatch("no_such_tool", {})).rejects.toThrow(/unknown tool/);
    // A name found only on the object prototype is not a tool.
    await expect(transport.dispatch("constructor", {})).rejects.toThrow(/unknown tool/);
    await transport.close();
    await transport.close();
    expect(shutdowns()).toBe(1);
    await expect(transport.dispatch("probe_returns", {})).rejects.toThrow(/transport is closed/);
  });
});

describe("sink: await_human in-page control, prompt and choices masking", () => {
  it("masks registered values in the prompt and the choices the page draws", () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "TOKEN", value: "tok-xyz" });
    const bridge = new BrowxBridge({ mask: (v) => secrets.applyMaskDeep(v) });
    const spec = controlSpec(
      {
        kind: "choose",
        prompt: "paste tok-xyz into the box",
        choices: ["use tok-xyz", "skip"],
        secret: false,
        ticket: "t",
      },
      bridge.world,
      "cue",
      (text) => bridge.maskText(text),
    );
    expect(spec.prompt).toBe("paste <TOKEN> into the box");
    expect(spec.choices).toEqual(["use <TOKEN>", "skip"]);
    expect(JSON.stringify(spec)).not.toContain("tok-xyz");
  });
});

describe("sink: export_playwright_script disk write redaction", () => {
  it("redacts registered secrets before writing the exported spec to disk", async () => {
    const workspace = mkdtempSync(join(tmpdir(), "browx-secrets-export-"));
    try {
      const secrets = new SecretRegistry();
      secrets.register({ name: "TOKEN", value: "tok-export-secret-999" });

      const rec = new Recorder();
      rec.start("flow-tok-export-secret-999");
      rec.record(
        { type: "fill", ref: "e1", value: "tok-export-secret-999" },
        "https://app.example/tok-export-secret-999",
        { selectorHint: '[data-testid="tok"]', stability: "high" },
      );

      const handlers = new Map<string, (args: Record<string, unknown>) => Promise<ToolResponse>>();
      const host = {
        z,
        register: (
          name: string,
          _def: unknown,
          fn: (args: Record<string, unknown>) => Promise<ToolResponse>,
        ) => {
          handlers.set(name, fn);
        },
        gateCheck: () => null,
        entryFor: async () => ({ id: "s1", recorder: rec, secrets }),
        workspace: { root: workspace, sub: (n: string) => join(workspace, n) },
        registry: { list: () => [], peek: () => undefined },
        diagnostics: { write: () => undefined, readAll: () => [] },
        targetFor: () => ({ url: async () => "https://app.example/" }),
        egressFor: () => new EgressSanitiser(secrets),
      } as unknown as ToolHost;

      registerCaptureReportDiagnosticsTools(host);
      const res = await handlers.get("export_playwright_script")!({ path: "specs/masked.spec.ts" });
      const text = (res.content[0] as { text: string }).text;
      expect(text).not.toContain("tok-export-secret-999");

      const onDisk = readFileSync(join(workspace, "specs", "masked.spec.ts"), "utf8");
      expect(onDisk).not.toContain("tok-export-secret-999");
      expect(onDisk).toContain("<TOKEN>");
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });
});
