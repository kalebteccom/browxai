// `until:"auto"` sign-in detection keystone, in real Chromium.
//
// The probe (src/page/auth-surface.ts) is page-side code shipped to a CDP
// isolated world, so only a real browser proves it: a mocked evaluate would run
// it in Node and pass with the serialization broken. Each flow below plays the
// person's part with Playwright directly (no MCP tool), and asserts what
// `startAuthAutoWatch` decides: armed or not at ask time, pending (with the
// rule that holds it) on each sign-in step, and settled with a redacted URL on
// the first signed-in page.
//
// Two sites, app.test and idp.test, both on one loopback server through
// --host-resolver-rules, so the cross-site rule is exercised for real.

import { afterAll, beforeAll, beforeEach, afterEach, expect, it } from "vitest";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import {
  startAuthAutoWatch,
  type AuthAutoWatch,
  type AutoDetection,
} from "../../src/page/auth-surface-watch.js";
import {
  APP_HOST,
  IDP_HOST,
  startSignInFixture,
  type SignInFixture,
} from "./auth-surface-fixture.js";
import { waitFor } from "./fixture.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";

const KEYSTONE_TIMEOUT = 60_000;
// Short windows keep the run fast; the rules are the same at the 2 s default.
const OPTS = { settleMs: 500, pollMs: 100 };
const SETTLE_WAIT_MS = 10_000;

const gate = engineGate("chromium");
const describeChromium = gatedDescribe(gate);

let fixture: SignInFixture;
let browser: Browser;
let context: BrowserContext;
let page: Page;
const watches: AuthAutoWatch[] = [];

async function watchOn(p: Page = page): Promise<AuthAutoWatch> {
  const w = await startAuthAutoWatch(p, OPTS);
  watches.push(w);
  return w;
}

/** The detection, or "pending" when none came within `ms`. */
async function settledWithin(
  w: AuthAutoWatch,
  ms = SETTLE_WAIT_MS,
): Promise<AutoDetection | "pending"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<"pending">((r) => (timer = setTimeout(() => r("pending"), ms)));
  try {
    return await Promise.race([w.settled, pending]);
  } finally {
    clearTimeout(timer);
  }
}

/** Asserts the wait stays pending for longer than a settle window, held by
 *  `reason`. Counts probes, so the observation window is state, not a sleep. */
async function expectHeld(w: AuthAutoWatch, reason: string): Promise<void> {
  await waitFor(() => w.inspect().reason === reason, {
    timeoutMs: 5_000,
    intervalMs: 25,
    what: `reason ${reason}`,
  });
  const from = w.inspect().probes;
  // pollMs 100, so 10 probes cover two settle windows of 500 ms.
  await waitFor(() => w.inspect().probes >= from + 10, {
    timeoutMs: 10_000,
    intervalMs: 25,
    what: "ten more probes",
  });
  expect(w.inspect().reason).toBe(reason);
  expect(await settledWithin(w, 1)).toBe("pending");
}

async function signIn(p: Page, button = "#submit"): Promise<void> {
  await p.fill("#pw", "correct horse battery staple");
  await Promise.all([p.waitForLoadState("load"), p.click(button)]);
}

describeChromium("auth surface keystone", () => {
  beforeAll(async () => {
    fixture = await startSignInFixture();
    browser = await chromium.launch({
      channel: "chromium",
      headless: true,
      args: [`--host-resolver-rules=MAP ${APP_HOST} 127.0.0.1, MAP ${IDP_HOST} 127.0.0.1`],
    });
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await browser?.close().catch(() => undefined);
    await fixture?.close().catch(() => undefined);
  }, KEYSTONE_TIMEOUT);

  beforeEach(async () => {
    context = await browser.newContext();
    page = await context.newPage();
  });

  afterEach(async () => {
    await Promise.all(watches.splice(0).map((w) => w.stop()));
    await context.close().catch(() => undefined);
  });

  it.each([
    ["hidden-password", false],
    ["honeypot", false],
    ["transparent", false],
    ["shadow-password", true],
    ["iframe-password", true],
    ["otp-autocomplete", true],
    ["otp-named", true],
    ["otp-cells", true],
    ["postal-code", false],
    ["plain-form", false],
    ["identifier", true],
    ["patched-dom", true],
    ["card-form", false],
    ["huge-password", false],
  ])("probe: %s arms=%s", async (name, armed) => {
    await page.goto(fixture.app(`/probe/${name}`), { waitUntil: "load" });
    const w = await watchOn();
    // `armed` comes from the page-side function's return value crossing CDP.
    expect(w.armed).toBe(armed);
    expect(w.inspect().reason).toBe(armed ? null : "not-armed");
  });

  it("same-site login: pending on the form, settles on the next page", async () => {
    await page.goto(fixture.app("/login"));
    const w = await watchOn();
    expect(w.armed).toBe(true);
    await expectHeld(w, "surface-present");
    await signIn(page);
    expect(await settledWithin(w)).toEqual({ rule: "auto", url: fixture.app("/home") });
  });

  it("a page past the probe's node bound is unknown: the wait stays pending", async () => {
    await page.goto(fixture.app("/huge-login"));
    const w = await watchOn();
    expect(w.armed).toBe(true);
    await Promise.all([page.waitForURL("**/huge-home"), signIn(page)]);
    await expectHeld(w, "probe-failed");
  });

  it("two-step login: the email step arms, the password step holds", async () => {
    await page.goto(fixture.app("/two/email"));
    const w = await watchOn();
    expect(w.armed).toBe(true);
    await page.fill("#email", "person@example.com");
    await Promise.all([page.waitForURL("**/two/password"), page.click("#next")]);
    await expectHeld(w, "surface-present");
    await signIn(page);
    expect(await settledWithin(w)).toEqual({ rule: "auto", url: fixture.app("/home") });
  });

  it("TOTP step: the code page stays pending until the code is in", async () => {
    await page.goto(fixture.app("/mfa-login"));
    const w = await watchOn();
    await Promise.all([page.waitForURL("**/mfa"), signIn(page)]);
    await expectHeld(w, "surface-present");
    await page.fill("#code", "123456");
    await Promise.all([page.waitForURL("**/home"), page.click("#verify")]);
    expect(await settledWithin(w)).toEqual({ rule: "auto", url: fixture.app("/home") });
  });

  it("cross-site OAuth: the provider's consent page stays pending", async () => {
    await page.goto(fixture.app("/oauth-login"));
    const w = await watchOn();
    await Promise.all([page.waitForURL(`**${IDP_HOST}*/login`), page.click("#idp")]);
    await expectHeld(w, "surface-present");
    await Promise.all([page.waitForURL("**/consent"), signIn(page)]);
    await expectHeld(w, "site-saw-surface");
    await Promise.all([page.waitForURL(`**${APP_HOST}*/home`), page.click("#allow")]);
    const detection = await settledWithin(w);
    // The callback's ?code= never reaches the result.
    expect(detection).toEqual({ rule: "auto", url: fixture.app("/home") });
  });

  it("SPA login that swaps the form and changes the path settles", async () => {
    await page.goto(fixture.app("/spa"));
    await page.waitForSelector("#pw");
    const w = await watchOn();
    expect(w.armed).toBe(true);
    await page.fill("#pw", "pw");
    await page.click("#submit");
    await page.waitForURL("**/spa/dashboard");
    expect(await settledWithin(w)).toEqual({ rule: "auto", url: fixture.app("/spa/dashboard") });
  });

  it("SPA login that swaps the form on the same URL stays pending", async () => {
    await page.goto(fixture.app("/spa-same"));
    await page.waitForSelector("#pw");
    const w = await watchOn();
    await page.fill("#pw", "pw");
    await page.click("#submit");
    await page.waitForSelector("h1");
    await expectHeld(w, "url-seen-with-surface");
  });

  it("popup SSO: an already-open popup arms the wait and holds it", async () => {
    await page.goto(fixture.app("/popup-start"));
    const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#sso")]);
    await popup.waitForSelector("#pw");
    const w = await watchOn();
    // The asking page has no field: the popup it opened armed the wait.
    expect(w.armed).toBe(true);
    await expectHeld(w, "surface-present");
    await popup.fill("#pw", "pw");
    await Promise.all([
      popup.waitForEvent("close"),
      page.waitForURL("**/home"),
      popup.click("#submit"),
    ]);
    expect(await settledWithin(w)).toEqual({ rule: "auto", url: fixture.app("/home") });
  });

  it("popup SSO: a popup opened after the ask is followed too", async () => {
    await page.goto(fixture.app("/oauth-login"));
    await page.evaluate((url) => {
      const a = document.getElementById("idp") as HTMLAnchorElement;
      a.removeAttribute("href");
      a.onclick = () => void window.open(url, "sso");
    }, fixture.idp("/popup-login"));
    await page.evaluate(() => {
      addEventListener("message", (e) => {
        if (e.data === "signed-in") location.href = "/home";
      });
    });
    const w = await watchOn();
    const [popup] = await Promise.all([context.waitForEvent("page"), page.click("#idp")]);
    await popup.waitForSelector("#pw");
    // The asking page still shows its own form, so rule 1 holds either way;
    // drop it to prove the popup alone holds the wait.
    await page.evaluate(() => document.querySelector("form")?.remove());
    await expectHeld(w, "surface-present");
    await popup.fill("#pw", "pw");
    await Promise.all([popup.waitForEvent("close"), popup.click("#submit")]);
    await page.waitForURL("**/home");
    expect(await settledWithin(w)).toEqual({ rule: "auto", url: fixture.app("/home") });
  });

  it("challenge page: arms on the interstitial, settles once it is cleared", async () => {
    const res = await page.goto(fixture.app("/challenge"));
    expect(res?.status()).toBe(403);
    const w = await watchOn();
    expect(w.armed).toBe(true);
    await expectHeld(w, "surface-present");
    await Promise.all([page.waitForURL("**/home"), page.click("#verify")]);
    expect(await settledWithin(w)).toEqual({ rule: "auto", url: fixture.app("/home") });
  });

  it("a wait that starts with no sign-in surface is never ended by detection", async () => {
    await page.goto(fixture.app("/home"));
    const w = await watchOn();
    expect(w.armed).toBe(false);
    await page.goto(fixture.app("/login"));
    await signIn(page);
    await page.goto(fixture.idp("/consent"));
    expect(w.inspect()).toEqual({ armed: false, probes: 0, reason: "not-armed" });
    expect(await settledWithin(w, 1)).toBe("pending");
  });

  it("stop() ends detection before the person is done", async () => {
    await page.goto(fixture.app("/login"));
    const w = await watchOn();
    await w.stop();
    await signIn(page);
    expect(w.inspect().reason).toBe("stopped");
    expect(await settledWithin(w, 1)).toBe("pending");
  });
});
