// Unit tests for the WebDriverAgent transport and the source-JSON → `NativeNode`
// conversion, against a faked `Http` — the same shape `safaridriver-hybrid.test.ts`
// uses for its faked WebDriver client. What they pin is what a fake CAN pin: the
// endpoints, the envelope unwrapping, the error classification, and the lossy
// parts of the field mapping. Whether a real WebDriverAgent answers those
// endpoints is the simulator-gated keystone's claim, not this file's.

import { describe, it, expect, vi, afterEach } from "vitest";
import {
  DEFAULT_WDA_URL,
  WDA_MAX_RESPONSE_BYTES,
  WdaClient,
  WdaCommandError,
  WdaUnreachableError,
  defaultHttp,
  type Http,
} from "./wda-client.js";
import { elementType, identifierOf, toNativeTree } from "./xcui-driver.js";

interface Call {
  url: string;
  method: string;
  body?: string;
}

/** A fake WebDriverAgent that records every call and answers from a table. The
 *  table holds the `value` payload; the fake wraps it in WebDriver's `{value: …}`
 *  envelope, so the unwrapping under test is genuinely exercised. The longest
 *  matching key wins, so `/element/E42/value` beats `/element`. */
function fakeHttp(answers: Record<string, unknown>): { http: Http; calls: Call[] } {
  const calls: Call[] = [];
  const keys = Object.keys(answers).sort((a, b) => b.length - a.length);
  // Match on the route AFTER `/session/<id>`, so `/element` does not also match
  // the session-creation URL that every scoped call is built on top of.
  const routeOf = (url: string): string => {
    const at = url.indexOf("/session/");
    return at === -1 ? url : url.slice(url.indexOf("/", at + "/session/".length));
  };
  const http: Http = (url, init) => {
    calls.push({ url, method: init.method, ...(init.body ? { body: init.body } : {}) });
    const route = routeOf(url);
    const key = keys.find((k) => route.includes(k));
    const value = key ? answers[key] : null;
    return Promise.resolve({ ok: true, status: 200, text: JSON.stringify({ value }) });
  };
  return { http, calls };
}

async function openedClient(answers: Record<string, unknown> = {}): Promise<{
  client: WdaClient;
  calls: Call[];
}> {
  const { http, calls } = fakeHttp({ "/session": { sessionId: "S1" }, ...answers });
  const client = new WdaClient(DEFAULT_WDA_URL, http);
  await client.newSession("com.acme.checkout");
  calls.length = 0;
  return { client, calls };
}

describe("WdaClient session lifecycle", () => {
  it("creates a session scoped to the app under test", async () => {
    const { http, calls } = fakeHttp({ "/session": { sessionId: "S1" } });
    const client = new WdaClient(DEFAULT_WDA_URL, http);
    expect(await client.newSession("com.acme.checkout")).toBe("S1");
    expect(client.session).toBe("S1");
    expect(calls[0]!.url).toBe("http://127.0.0.1:8100/session");
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      capabilities: { alwaysMatch: { bundleId: "com.acme.checkout" } },
    });
  });

  it("forgets the session id after delete, so a later call refuses instead of using a dead id", async () => {
    const { client } = await openedClient();
    await client.deleteSession();
    expect(client.session).toBeUndefined();
    await expect(client.screenshot()).rejects.toThrow(WdaCommandError);
  });
});

describe("WdaClient endpoints", () => {
  it.each([
    {
      label: "asks for the hierarchy as JSON, not XML",
      answers: { "/source": {} },
      run: (c: WdaClient) => c.source(),
      url: "http://127.0.0.1:8100/session/S1/source?format=json",
    },
    {
      // The materialised secret exists only inside the driver dispatch. A
      // per-character array is WebDriverAgent's own value form.
      label: "sets a value element-scoped, never as a shell string",
      answers: { "/value": null },
      run: (c: WdaClient) => c.setValue("E42", "hunter2"),
      url: "http://127.0.0.1:8100/session/S1/element/E42/value",
      body: { value: ["h", "u", "n", "t", "e", "r", "2"] },
    },
    {
      label: "drags with the XCUITest duration primitive, in seconds",
      answers: { dragfromto: null },
      run: (c: WdaClient) => c.drag({ x: 10, y: 20 }, { x: 10, y: 400 }, 0.25),
      urlContains: "/wda/dragfromtoforduration",
      body: { fromX: 10, fromY: 20, toX: 10, toY: 400, duration: 0.25 },
    },
    {
      label: "clears an element on the WebDriver clear route",
      answers: { "/clear": null },
      run: (c: WdaClient) => c.clear("E9"),
      url: "http://127.0.0.1:8100/session/S1/element/E9/clear",
      body: {},
    },
    {
      label: "queries the accessibility identifier strategy, which is what a testID compiles to",
      answers: { "/element": { "element-6066-e4a": "E7" } },
      run: (c: WdaClient) => c.findByAccessibilityId("checkout-submit"),
      result: "E7",
      body: { using: "accessibility id", value: "checkout-submit" },
    },
    {
      // WebDriverAgent serves the pinch under `/wda/element/:id/pinch`. The plain
      // `/element/:id/pinch` answers "unknown command" on a real iPhone, so an
      // exact URL match here is what keeps the old route from coming back.
      label: "pinches on the /wda/element route a real WebDriverAgent serves",
      answers: { "/pinch": null },
      run: (c: WdaClient) => c.pinch("E9", 2, 1.5),
      url: "http://127.0.0.1:8100/session/S1/wda/element/E9/pinch",
      body: { scale: 2, velocity: 1.5 },
    },
    {
      label: "finds the application element by class name for a whole-screen pinch",
      answers: { "/element": { "element-6066-e4a": "APP1" } },
      run: (c: WdaClient) => c.activeElementRoot(),
      url: "http://127.0.0.1:8100/session/S1/element",
      result: "APP1",
      body: { using: "class name", value: "XCUIElementTypeApplication" },
    },
  ] as Array<{
    label: string;
    answers: Record<string, unknown>;
    run: (c: WdaClient) => Promise<unknown>;
    url?: string;
    urlContains?: string;
    body?: unknown;
    result?: unknown;
  }>)("endpoint: $label", async ({ answers, run, url, urlContains, body, result }) => {
    const { client, calls } = await openedClient(answers);
    const got = await run(client);
    if (url !== undefined) expect(calls[0]!.url).toBe(url);
    if (urlContains !== undefined) expect(calls[0]!.url).toContain(urlContains);
    if (body !== undefined) expect(JSON.parse(calls[0]!.body!)).toEqual(body);
    if (result !== undefined) expect(got).toBe(result);
  });
});

describe("WdaClient error classification", () => {
  it("reports a missing element as null, not as a failure", async () => {
    const http: Http = () =>
      Promise.resolve({
        ok: false,
        status: 404,
        text: JSON.stringify({ value: { error: "no such element", message: "nope" } }),
      });
    const { http: open } = fakeHttp({ "/session": { sessionId: "S1" } });
    const client = new WdaClient(DEFAULT_WDA_URL, (url, init) =>
      url.endsWith("/session") ? open(url, init) : http(url, init),
    );
    await client.newSession("com.acme.checkout");
    expect(await client.findByAccessibilityId("absent")).toBeNull();
  });

  it("carries WebDriverAgent's own error code so a caller can classify it", async () => {
    const http: Http = () =>
      Promise.resolve({
        ok: false,
        status: 500,
        text: JSON.stringify({ value: { error: "invalid session id", message: "gone" } }),
      });
    const client = new WdaClient(DEFAULT_WDA_URL, http);
    await expect(client.newSession("com.acme.checkout")).rejects.toMatchObject({
      name: "WdaCommandError",
      code: "invalid session id",
    });
  });

  it("turns a transport failure into an error that names the fix", async () => {
    const http = defaultHttp(1);
    const client = new WdaClient("http://127.0.0.1:1/", http);
    const err = await client.status().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(WdaUnreachableError);
    expect((err as Error).message).toMatch(/operator-supplied/);
    // And it says what still works without WebDriverAgent, so the operator is not
    // left thinking the whole engine is down.
    expect((err as Error).message).toMatch(/simctl/);
  });
});

describe("source JSON → NativeNode", () => {
  const SOURCE = {
    type: "XCUIElementTypeApplication",
    name: "Checkout",
    label: "Checkout",
    rect: { x: 0, y: 0, width: 393, height: 852 },
    isEnabled: "true",
    isVisible: "1",
    children: [
      {
        type: "XCUIElementTypeButton",
        rawIdentifier: "checkout-submit",
        name: "checkout-submit",
        label: "Pay now",
        rect: { x: 20, y: 700, width: 353, height: 48 },
        isEnabled: true,
        isVisible: true,
        children: [],
      },
      {
        type: "XCUIElementTypeTextField",
        name: "Card number",
        label: "Card number",
        value: "4242",
        placeholderValue: "0000 0000 0000 0000",
        rect: { x: 20, y: 300, width: 353, height: 44 },
        isEnabled: "false",
        isVisible: "0",
        children: [],
      },
    ],
  };

  const tree = toNativeTree(SOURCE);

  it("strips the XCUIElementType prefix off the element type", () => {
    expect(elementType("XCUIElementTypeButton")).toBe("Button");
    // Idempotent — older WebDriverAgent builds already strip it.
    expect(elementType("Button")).toBe("Button");
    expect(elementType(undefined)).toBe("Other");
    expect(tree.type).toBe("Application");
    expect(tree.children.map((c) => c.type)).toEqual(["Button", "TextField"]);
  });

  it("reads the identifier, the label, the value and the placeholder apart", () => {
    const button = tree.children[0]!;
    expect(button.identifier).toBe("checkout-submit");
    expect(button.label).toBe("Pay now");
    const field = tree.children[1]!;
    expect(field.value).toBe("4242");
    expect(field.placeholder).toBe("0000 0000 0000 0000");
  });

  it("coerces WebDriverAgent's three spellings of a boolean", () => {
    expect(tree.children[0]!.enabled).toBe(true);
    expect(tree.children[0]!.visible).toBe(true);
    expect(tree.children[1]!.enabled).toBe(false);
    expect(tree.children[1]!.visible).toBe(false);
  });

  it("never invents an identifier when the build reports only `name`", () => {
    // The lossy read, pinned in the safe direction. A fabricated identifier would
    // mint a ref that survives a layout change it should not survive.
    expect(identifierOf({ name: "Card number", label: "Card number" })).toBeUndefined();
    expect(identifierOf({ name: "submit-btn", label: "Submit" })).toBe("submit-btn");
    // `rawIdentifier` is exact and wins over the heuristic.
    expect(identifierOf({ rawIdentifier: "real-id", name: "x", label: "y" })).toBe("real-id");
    expect(identifierOf({ rawIdentifier: "", name: "x", label: "y" })).toBe("x");
  });

  it("drops raw value from XCUIElementTypeSecureTextField nodes at conversion time", () => {
    const secureTree = toNativeTree({
      type: "XCUIElementTypeApplication",
      children: [
        {
          type: "XCUIElementTypeSecureTextField",
          rawIdentifier: "pin-input",
          label: "PIN",
          value: "987654",
          placeholderValue: "Enter PIN",
          isEnabled: true,
          isVisible: true,
        },
      ],
    });
    const pin = secureTree.children[0]!;
    expect(pin.type).toBe("SecureTextField");
    expect(pin.identifier).toBe("pin-input");
    expect(pin.label).toBe("PIN");
    expect(pin.placeholder).toBe("Enter PIN");
    expect(pin.value).toBeUndefined();
  });

  it("truncates a pathological tree at the depth cap instead of walking it out", () => {
    let deep: Record<string, unknown> = { type: "Other", children: [] };
    for (let i = 0; i < 20; i++) deep = { type: "Other", children: [deep] };
    const capped = toNativeTree(deep, 3);
    let depth = 0;
    for (let n = capped; n.children.length; n = n.children[0]!) depth++;
    expect(depth).toBe(3);
  });

  it("answers with a well-formed empty root for an empty dump", () => {
    const empty = toNativeTree(null);
    expect(empty).toMatchObject({ type: "Other", enabled: false, visible: false, children: [] });
  });
});

describe("WdaClient phone routes", () => {
  it("posts launch, terminate and url under the session, and reads /wda/locked without one", async () => {
    const { http, calls } = fakeHttp({ "/session": { sessionId: "S1" }, "/wda/locked": true });
    const c = new WdaClient(DEFAULT_WDA_URL, http);
    expect(await c.locked()).toBe(true);
    await c.newSession("com.acme.app");
    await c.launchApp("com.acme.app");
    await c.terminateApp("com.acme.app");
    await c.openUrl("acme://x");
    expect(calls.map((x) => x.url.replace(DEFAULT_WDA_URL, ""))).toEqual([
      "/wda/locked",
      "/session",
      "/session/S1/wda/apps/launch",
      "/session/S1/wda/apps/terminate",
      "/session/S1/url",
    ]);
    expect(calls[4]!.body).toBe(JSON.stringify({ url: "acme://x" }));
  });

  it("the phone variant of wda-unreachable names the phone's causes, not the simulator build line", () => {
    const phone = new WdaUnreachableError("http://192.0.2.1:8100", "timeout", "device").message;
    expect(phone).toMatch(/^wda-unreachable:/);
    expect(phone).toContain("Local Network");
    expect(phone).toContain("unlocked");
    expect(phone).toContain("provisioning profile");
    expect(phone).not.toContain("xcodebuild");
    expect(new WdaUnreachableError("u", "d").message).toContain("xcodebuild");
    const masked = new WdaUnreachableError(
      "http://iphone.example.local:8100/session/S1/source",
      "connect ECONNREFUSED 192.0.2.10:8100 via iphone.example.local:8100 and [fe80::1]:8100",
      "device",
    ).message;
    expect(masked).toContain("BROWX_IOS_WDA_URL /session/S1/source");
    for (const leak of ["192.0.2.10", "iphone.example.local", "fe80::1"]) {
      expect(masked).not.toContain(leak);
    }
  });
});

describe("WdaClient.typeSecretChunk", () => {
  // Built at runtime from pieces, so no credential-shaped literal sits in the file.
  const chunk = ["Cx", "7q", "-", "Vt", "9"].join("");

  const sessionReply = (): Promise<{ ok: boolean; status: number; text: string }> =>
    Promise.resolve({
      ok: true,
      status: 200,
      text: JSON.stringify({ value: { sessionId: "S1" } }),
    });

  /** A client whose every scoped POST answers `text` with HTTP 500. */
  async function refusingClient(text: string): Promise<WdaClient> {
    const http: Http = (url) =>
      url.endsWith("/session") ? sessionReply() : Promise.resolve({ ok: false, status: 500, text });
    const client = new WdaClient(DEFAULT_WDA_URL, http);
    await client.newSession("com.acme.checkout");
    return client;
  }

  async function refusal(client: WdaClient, typed: string): Promise<WdaCommandError> {
    const err = await client.typeSecretChunk(typed).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(WdaCommandError);
    return err as WdaCommandError;
  }

  it("posts the chunk to /wda/keys in the body only, never in the URL", async () => {
    const { client, calls } = await openedClient();
    await client.typeSecretChunk(chunk);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url).toBe("http://127.0.0.1:8100/session/S1/wda/keys");
    expect(calls[0]!.url).not.toContain(chunk);
    expect(JSON.parse(calls[0]!.body!)).toEqual({ value: [...chunk] });
  });

  it("keeps a WebDriver error code and drops the reply text that echoes the chunk", async () => {
    const client = await refusingClient(
      JSON.stringify({
        value: { error: "element not interactable", message: `could not type ${chunk}` },
      }),
    );
    const err = await refusal(client, chunk);
    expect(err.code).toBe("element not interactable");
    expect(err.message).toMatch(/^wda-error \[element not interactable\]: /);
    expect(err.message).not.toContain(chunk);
  });

  it("drops a code that is not WebDriver-shaped, or that sits inside the chunk", async () => {
    const odd = await refusingClient(JSON.stringify({ value: { error: `bad ${chunk}` } }));
    const oddErr = await refusal(odd, chunk);
    expect(oddErr.code).toBe("unknown error");
    expect(oddErr.message).not.toContain(chunk);

    const lettered = ["ab", "c d", "9"].join("");
    const inside = await refusingClient(JSON.stringify({ value: { error: "abc d" } }));
    const insideErr = await refusal(inside, lettered);
    expect(insideErr.code).toBe("unknown error");
    expect(insideErr.message).not.toContain("abc d");
  });

  it("keeps the HTTP status of a reply that is not JSON, never its text", async () => {
    const client = await refusingClient(`<html>${chunk}</html>`);
    const err = await refusal(client, chunk);
    expect(err.code).toBe("500");
    expect(err.message).not.toContain(chunk);
  });

  it("passes a dropped connection through without the body", async () => {
    const http: Http = (url) =>
      url.endsWith("/session")
        ? sessionReply()
        : Promise.reject(new WdaUnreachableError(url, "socket hang up"));
    const client = new WdaClient(DEFAULT_WDA_URL, http);
    await client.newSession("com.acme.checkout");
    const err = (await client.typeSecretChunk(chunk).catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(WdaUnreachableError);
    expect(err.message).not.toContain(chunk);
  });
});

describe("defaultHttp redirect and byte-cap hardening", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("passes redirect: error and cancels responses exceeding 16 MiB", async () => {
    let initSeen: RequestInit | undefined;
    let cancelled = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        initSeen = init;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(1024));
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-length": String(WDA_MAX_RESPONSE_BYTES + 1) },
        });
      }),
    );
    const http = defaultHttp(5_000);
    await expect(http(`${DEFAULT_WDA_URL}/status`, { method: "GET" })).rejects.toThrow(
      /exceeded 16777216 bytes/,
    );
    expect(initSeen?.redirect).toBe("error");
    expect(cancelled).toBe(true);
  });
});
