// The XCUITest transport for the ios-app engine — an HTTP client over a running
// WebDriverAgent.
//
// WHY HTTP AND NOT A LIBRARY. Reading the XCUITest element hierarchy needs code
// running inside an XCUITest host on the device; there is no out-of-process API
// for it. WebDriverAgent (Apache-2.0, github.com/appium/WebDriverAgent) is that
// host, and it speaks a WebDriver-shaped HTTP protocol on a local port. browxai
// speaks to it with `fetch` and takes NO npm dependency — the same shape as the
// safari engine, which speaks WebDriver Classic to a locally-running
// `safaridriver`. Nothing GPL is reachable from here, directly or transitively:
// GPL-3.0 `pymobiledevice3` is excluded by RFC 0008's licence floor and is a
// real-device tunnelling tool this simulator-only engine never needs.
//
// WDA IS OPERATOR-SUPPLIED, like Xcode and like the credentials provider.
// browxai does not build it, does not vendor it, and does not fetch it. The
// operator runs it against a booted simulator and points `BROWX_IOS_WDA_URL` at
// it; with nothing listening, session creation refuses with the structured error
// below rather than degrading into a snapshot that answers with an empty tree.
//
// `Http` is the injectable seam. The endpoint construction and the
// response-envelope unwrapping are what these tests cover without a simulator —
// the same split `adb.ts` draws between pure logic and the IO that needs a device.

import { readBoundedText } from "../../../util/bounded-http.js";

/** The one IO primitive this client needs. Injected so every endpoint and every
 *  envelope shape is unit-testable with no WebDriverAgent running. */
export type Http = (
  url: string,
  init: { method: "GET" | "POST" | "DELETE"; body?: string },
) => Promise<{ ok: boolean; status: number; text: string }>;

/** The default `BROWX_IOS_WDA_URL`. WebDriverAgent's own default listen port. */
export const DEFAULT_WDA_URL = "http://127.0.0.1:8100";

/** Which kind of iOS device the WebDriverAgent runs against. Picks the fix text. */
export type WdaTarget = "simulator" | "device";

const SIMULATOR_FIX =
  "The ios-app engine reads the XCUITest element hierarchy through WebDriverAgent, which " +
  "browxai does not bundle, build or install. It is operator-supplied, like Xcode itself. Build " +
  "and run it against your booted simulator (`xcodebuild -project WebDriverAgent.xcodeproj " +
  "-scheme WebDriverAgentRunner -destination 'id=<udid>' test`), then point BROWX_IOS_WDA_URL at " +
  "its port. Simulator and application lifecycle (boot / install / launch / terminate / " +
  "screenshot) run through `xcrun simctl` and need no WebDriverAgent.";

/** The phone variant (RFC 0014 §3, §8). It names the causes a phone adds and does
 *  not print the simulator's build line. */
const DEVICE_FIX =
  "On a phone, check in this order: the phone is unlocked and its screen is on; the " +
  "WebDriverAgent runner is still running on it (an expired provisioning profile stops it from " +
  "starting); the program that started browxai is allowed in System Settings, Privacy & " +
  "Security, Local Network on this Mac; and BROWX_IOS_WDA_URL is the phone's current address on " +
  "the local network. browxai never starts the runner.";

const ADDRESS = /\[[0-9a-f:.]+\](:\d+)?|\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/gi;

/** A phone's address is personal data here (RFC 0014 §10), so a phone's error
 *  names the variable and the route, and any address in the transport's own
 *  message is masked. A simulator's loopback address is shown as it is. */
function phoneSafe(url: string, detail: string): { at: string; detail: string } {
  let at = "BROWX_IOS_WDA_URL";
  let host = "";
  try {
    const u = new URL(url);
    host = u.host;
    if (u.pathname !== "/") at += ` ${u.pathname}`;
  } catch {
    /* an unparsable URL is shown as the variable alone */
  }
  const masked = (host ? detail.split(host).join("<phone address>") : detail).replace(
    ADDRESS,
    "<address>",
  );
  return { at, detail: masked };
}

/** Nothing is listening where WebDriverAgent should be. Structured — the fix is
 *  in the error, because this is the first-run failure on every fresh machine. */
export class WdaUnreachableError extends Error {
  constructor(url: string, detail: string, target: WdaTarget = "simulator") {
    const shown = target === "device" ? phoneSafe(url, detail) : { at: url, detail };
    super(
      `wda-unreachable: no WebDriverAgent answered at ${shown.at} (${shown.detail}). ` +
        (target === "device" ? DEVICE_FIX : SIMULATOR_FIX),
    );
    this.name = "WdaUnreachableError";
  }
}

/** WebDriverAgent answered, and said no. Carries its own error code so a caller
 *  can tell "no such element" from "the session died". */
export class WdaCommandError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`wda-error [${code}]: ${message}`);
    this.name = "WdaCommandError";
    this.code = code;
  }
}

/** A WebDriver error code: lowercase words (`invalid session id`, `element not
 *  interactable`) or an HTTP status. Anything else in the code slot is treated
 *  as reply text. */
const WEBDRIVER_CODE = /^(?:[a-z]+(?: [a-z]+){0,5}|\d{3})$/;

/** The WebDriver response envelope: `{ value: … }`, or `{ value: { error, message } }`. */
interface WdaEnvelope {
  value?: unknown;
  sessionId?: string;
}

function unwrap(text: string, status: number): unknown {
  let body: WdaEnvelope;
  try {
    body = JSON.parse(text) as WdaEnvelope;
  } catch {
    throw new WdaCommandError(String(status), text.slice(0, 200));
  }
  const value = body.value;
  if (value && typeof value === "object" && "error" in value) {
    const err = value as { error?: unknown; message?: unknown };
    throw new WdaCommandError(
      typeof err.error === "string" ? err.error : String(status),
      typeof err.message === "string" ? err.message : text.slice(0, 200),
    );
  }
  return value;
}

/** Maximum response size accepted from WebDriverAgent (XML/JSON hierarchy or screenshot). */
export const WDA_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/** The default `Http` — `fetch` with a bounded timeout, no redirects, and a
 *  bounded streaming byte cap. A transport-level failure becomes
 *  `WdaUnreachableError`; an HTTP-level refusal is handed on so `unwrap`
 *  can read WebDriverAgent's own error code out of the body. */
export function defaultHttp(timeoutMs = 30_000, target: WdaTarget = "simulator"): Http {
  return async (url, init) => {
    try {
      const res = await fetch(url, {
        method: init.method,
        ...(init.body !== undefined
          ? { body: init.body, headers: { "content-type": "application/json" } }
          : {}),
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await readBoundedText(res, WDA_MAX_RESPONSE_BYTES);
      return { ok: res.ok, status: res.status, text };
    } catch (err) {
      throw new WdaUnreachableError(url, err instanceof Error ? err.message : String(err), target);
    }
  };
}

/** A WebDriverAgent client, scoped to one session once `newSession` has run.
 *  Every method is one round trip and returns plain data — no handles, nothing
 *  cached between calls (RFC 0008 §3). */
export class WdaClient {
  private sessionId: string | undefined;

  constructor(
    private readonly baseUrl: string = DEFAULT_WDA_URL,
    private readonly http: Http = defaultHttp(),
  ) {}

  /** The session this client is bound to, or undefined before `newSession`. */
  get session(): string | undefined {
    return this.sessionId;
  }

  /** Confirm WebDriverAgent is up before anything else runs. `GET /status` is
   *  the one endpoint that needs no session. */
  async status(): Promise<Record<string, unknown>> {
    return (await this.get("/status")) as Record<string, unknown>;
  }

  /** Attach XCUITest to `bundleId` and hold the session id. */
  async newSession(bundleId: string): Promise<string> {
    const body = JSON.stringify({ capabilities: { alwaysMatch: { bundleId } } });
    const raw = await this.http(`${this.baseUrl}/session`, { method: "POST", body });
    const value = unwrap(raw.text, raw.status) as { sessionId?: string } | undefined;
    const parsed = JSON.parse(raw.text) as { sessionId?: string };
    const id = value?.sessionId ?? parsed.sessionId;
    if (!id) throw new WdaCommandError("session not created", raw.text.slice(0, 200));
    this.sessionId = id;
    return id;
  }

  async deleteSession(): Promise<void> {
    if (!this.sessionId) return;
    await this.http(`${this.baseUrl}/session/${this.sessionId}`, { method: "DELETE" }).catch(
      () => undefined,
    );
    this.sessionId = undefined;
  }

  /** The full XCUITest element hierarchy as JSON. */
  async source(): Promise<unknown> {
    return this.get(`${this.scoped()}/source?format=json`);
  }

  /** Base64 PNG of the whole screen. WebDriverAgent's own screenshot rather than
   *  simctl's, so the frame matches the hierarchy the caller just read. */
  async screenshot(): Promise<string> {
    return (await this.get(`${this.scoped()}/screenshot`)) as string;
  }

  /** Screenshot pixels per point, or undefined from a build that does not say. */
  async screenScale(): Promise<number | undefined> {
    try {
      const screen = (await this.get(`${this.scoped()}/wda/screen`)) as { scale?: unknown } | null;
      const scale = screen?.scale;
      return typeof scale === "number" && Number.isFinite(scale) && scale >= 1 ? scale : undefined;
    } catch (err) {
      if (err instanceof WdaCommandError && !/invalid session id/i.test(err.code)) return undefined;
      throw err;
    }
  }

  /** The frontmost application, as WebDriverAgent reports it. */
  async activeAppInfo(): Promise<{ bundleId?: string; pid?: number; name?: string }> {
    return (await this.get(`${this.scoped()}/wda/activeAppInfo`)) as {
      bundleId?: string;
      pid?: number;
      name?: string;
    };
  }

  /** Resolve an accessibility identifier to a WebDriverAgent element id, or null
   *  when nothing matches. `accessibility id` is XCUITest's own identifier
   *  strategy — it queries `accessibilityIdentifier`, which is what a React
   *  Native `testID` compiles to. */
  async findByAccessibilityId(identifier: string): Promise<string | null> {
    try {
      const value = (await this.post(`${this.scoped()}/element`, {
        using: "accessibility id",
        value: identifier,
      })) as Record<string, string> | null;
      return value ? (Object.values(value)[0] ?? null) : null;
    } catch (err) {
      if (err instanceof WdaCommandError && /no such element/i.test(err.code)) return null;
      throw err;
    }
  }

  /** WebDriver's element clear. */
  async clear(elementId: string): Promise<void> {
    await this.post(`${this.scoped()}/element/${elementId}/clear`, {});
  }

  /** Element-scoped set-value. The value never reaches a shell (RFC 0008 §6). */
  async setValue(elementId: string, text: string): Promise<void> {
    await this.post(`${this.scoped()}/element/${elementId}/value`, { value: [...text] });
  }

  /** Type into whatever holds keyboard focus. */
  async keys(text: string): Promise<void> {
    await this.post(`${this.scoped()}/wda/keys`, { value: [...text] });
  }

  /** Type one chunk of a blind secret into whatever holds keyboard focus
   *  (RFC 0019 D5). The same `/wda/keys` call as `keys`, with two differences:
   *  the chunk travels only in the request body, and a refusal never carries
   *  WebDriverAgent's reply text, which can echo the body. Only the reply's
   *  error code survives, and only when it looks like a WebDriver code that
   *  neither contains the chunk nor sits inside it. A dropped
   *  connection passes through unchanged: its message names the address and
   *  the transport failure, never the body. */
  async typeSecretChunk(chunk: string): Promise<void> {
    const url = `${this.scoped()}/wda/keys`;
    try {
      await this.post(url, { value: [...chunk] });
    } catch (err) {
      if (err instanceof WdaUnreachableError) throw err;
      const code =
        err instanceof WdaCommandError &&
        WEBDRIVER_CODE.test(err.code) &&
        !err.code.includes(chunk) &&
        !chunk.includes(err.code)
          ? err.code
          : "unknown error";
      throw new WdaCommandError(
        code,
        "WebDriverAgent refused the secret input. Its reply is not shown, because it can " +
          "repeat the typed text.",
      );
    }
  }

  async tap(x: number, y: number): Promise<void> {
    await this.post(`${this.scoped()}/wda/tap/0`, { x, y });
  }

  /** `dragfromtoforduration` is XCUITest's OWN drag primitive, not three
   *  synthesised touch events — which is why `ActionSubstrate.gesture` names
   *  swipe as its own request kind (RFC 0009 P3 / RFC 0008 §1). */
  async drag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    durationSec: number,
  ): Promise<void> {
    await this.post(`${this.scoped()}/wda/dragfromtoforduration`, {
      fromX: from.x,
      fromY: from.y,
      toX: to.x,
      toY: to.y,
      duration: durationSec,
    });
  }

  /** `XCUIElement.pinch(withScale:velocity:)` is element-scoped in XCUITest, so
   *  the pinch applies to the element under `elementId` — the application element
   *  when the caller pinches the whole screen. WebDriverAgent serves this under
   *  `/wda/element/:id/pinch`. The plain `/element/:id/pinch` route answers
   *  "unknown command" (measured against WebDriverAgent v16.15.3 on a real iPhone). */
  async pinch(elementId: string, scale: number, velocity: number): Promise<void> {
    await this.post(`${this.scoped()}/wda/element/${elementId}/pinch`, { scale, velocity });
  }

  /** The application element id — the pinch target for a whole-screen gesture. */
  async activeElementRoot(): Promise<string | null> {
    const value = (await this.post(`${this.scoped()}/element`, {
      using: "class name",
      value: "XCUIElementTypeApplication",
    }).catch(() => null)) as Record<string, string> | null;
    return value ? (Object.values(value)[0] ?? null) : null;
  }

  /** Bring an installed app to the front, launching it when it is not running. */
  async launchApp(bundleId: string): Promise<void> {
    await this.post(`${this.scoped()}/wda/apps/launch`, { bundleId });
  }

  async terminateApp(bundleId: string): Promise<void> {
    await this.post(`${this.scoped()}/wda/apps/terminate`, { bundleId });
  }

  /** Open a URL the way another app would, so the running app keeps its state. */
  async openUrl(url: string): Promise<void> {
    await this.post(`${this.scoped()}/url`, { url });
  }

  /** Whether the screen is locked. Needs no session. */
  async locked(): Promise<boolean> {
    return (await this.get("/wda/locked")) === true;
  }

  /** A hardware or software button: `home`, `volumeUp`, `volumeDown`. */
  async pressButton(name: string): Promise<void> {
    await this.post(`${this.scoped()}/wda/pressButton`, { name });
  }

  private scoped(): string {
    if (!this.sessionId) {
      throw new WdaCommandError("invalid session id", "no WebDriverAgent session is open");
    }
    return `${this.baseUrl}/session/${this.sessionId}`;
  }

  private async get(path: string): Promise<unknown> {
    const url = path.startsWith("http") ? path : `${this.baseUrl}${path}`;
    const res = await this.http(url, { method: "GET" });
    return unwrap(res.text, res.status);
  }

  private async post(url: string, body: unknown): Promise<unknown> {
    const res = await this.http(url, { method: "POST", body: JSON.stringify(body) });
    return unwrap(res.text, res.status);
  }
}
