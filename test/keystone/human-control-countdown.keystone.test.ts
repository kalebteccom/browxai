// The in-page control's detection countdown and `via: "control"` (RFC 0029).
// Real headless Chromium; the countdown and the Not yet button are page-side
// code, so a mocked evaluate proves nothing.
//
// The test plays the person with real input (`page.mouse`, which the renderer
// marks trusted) and plays detection by calling the bridge's own
// `completeDetected`, which is what `await_human` does once a watch settles.
//
//   1. With the control up, detection shows "Sign-in detected, continuing in
//      N s" and a Not yet button. A real Not yet click vetoes it: the wait
//      stays open, detection stays off for the rest of it, and Done then
//      answers with `via: "control"`.
//   2. Page JS cannot veto: a synthetic click on the host and a call to the
//      main world's `__browx` do nothing, and the countdown runs out.
//   3. Done during the countdown answers at once, as the person.
//   4. A DevTools answer during a prompt with the control up is
//      `via: "devtools"`, and a DevTools call cannot veto.
//   5. A login that moves on to an MFA step during the countdown: the control
//      is drawn again on the MFA page with the countdown and Not yet still up,
//      and when the countdown runs out the wait does not end as detected
//      (`lapsed`), because the watch no longer holds.
//   6. A popup the page opens during the countdown gets the countdown and Not
//      yet too, and Not yet there vetoes it.

import { it, expect, beforeAll, afterAll } from "vitest";
import { createServer as createHttp, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { BrowxBridge, type BrowxSignal } from "../../src/helper/bridge.js";
import type { OperatorPrompt } from "../../src/helper/operator-channel.js";
import { withHumanControl } from "../../src/tools/await-human-control.js";
import { endWhenDetected } from "../../src/tools/await-human-until.js";
import { startUntilWatch } from "../../src/page/until-watch.js";
import type { DetectionOutcome, PendingDetection } from "../../src/helper/human-detection.js";
import { waitFor } from "./fixture.js";
import * as person from "./support/human-control-person.js";
import { controlTree, stillPending, textOf } from "./support/human-control-person.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";

const KEYSTONE_TIMEOUT = 120_000;
const gate = engineGate("chromium");
const describeChromium = gatedDescribe(gate);

const PAGE =
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>home</title></head>` +
  `<body style="margin:0;background:#fff"><main><h1>Signed in</h1></main></body></html>`;
const DETECTED = { rule: "auto", url: "https://app.example/home" } as const;

const doc = (title: string, body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body style="margin:0;background:#fff">${body}</body></html>`;

// The page plays the person: it signs in on its own, lands on a page with no
// sign-in field, and moves on to an MFA step 3.5 s later, which is inside the
// countdown that starts about 2 s after it landed.
const ROUTES: Record<string, string> = {
  "/login": doc(
    "Sign in",
    `<input autocomplete="username"><input type="password">` +
      `<script>setTimeout(() => { location.href = "/landed"; }, 1000);</script>`,
  ),
  "/landed": doc(
    "Welcome",
    `<h1>Welcome</h1><script>setTimeout(() => { location.href = "/mfa"; }, 3500);</script>`,
  ),
  "/mfa": doc("Two-factor", `<input autocomplete="one-time-code" inputmode="numeric">`),
};
const ACK: OperatorPrompt = { kind: "human", humanKind: "acknowledge", prompt: "sign in" };

let http: Server;
let base = "";
let browser: Browser;
const savedLocale = process.env.LC_ALL;

beforeAll(async () => {
  process.env.LC_ALL = "en_US.UTF-8";
  http = createHttp((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(ROUTES[(req.url ?? "/").split("?")[0]!] ?? PAGE);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  if (gate.run) browser = await chromium.launch({ headless: true });
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  await browser?.close().catch(() => undefined);
  await new Promise<void>((r) => http.close(() => r()));
  if (savedLocale === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = savedLocale;
}, KEYSTONE_TIMEOUT);

interface Rig {
  context: BrowserContext;
  page: Page;
  bridge: BrowxBridge;
  world: (name: string) => boolean;
}

async function rig(path = "/home"): Promise<Rig> {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const page = await context.newPage();
  const bridge = new BrowxBridge();
  await bridge.attach(context);
  await page.goto(`${base}${path}`);
  return { context, page, bridge, world: (name) => name === bridge.world };
}

async function close(r: Rig): Promise<void> {
  await r.bridge.detach();
  await r.context.close();
}

/** What `await_human` does for an acknowledge: draw the control and wait. */
function ask(r: Rig): { ticket: string; answered: Promise<BrowxSignal> } {
  const ticket = r.bridge.newTicket();
  const answered = withHumanControl(
    r.bridge,
    { kind: "acknowledge", prompt: "keystone: finish signing in", secret: false, ticket },
    () => r.bridge.awaitSignal("proceed", 60_000, ticket, ACK, { abortable: true }),
  );
  answered.catch(() => undefined);
  return { ticket, answered };
}

/** The control's visible text on `page`, through the pierced DOM. */
async function panelText(r: Rig, page: Page = r.page): Promise<string> {
  const s = await person.controlState(page, r.world).catch(() => null);
  if (!s?.shown) return "";
  const host = await controlTree(page, s.tag).catch(() => null);
  return host ? textOf(host.shadowRoots![0]!) : "";
}

const COUNTDOWN = /Sign-in detected, continuing in [1-3] s/;

async function countdownShown(r: Rig, page: Page = r.page): Promise<void> {
  await waitFor(async () => COUNTDOWN.test(await panelText(r, page)), {
    timeoutMs: 2_500,
    intervalMs: 50,
    what: "the countdown line",
  });
}

/** True when the Not yet button is drawn and not hidden on `page`. */
async function notYetShown(r: Rig, page: Page): Promise<boolean> {
  const s = await person.controlState(page, r.world).catch(() => null);
  if (!s?.shown) return false;
  const host = await controlTree(page, s.tag).catch(() => null);
  const button = host
    ? person.findNode(host, (n) => n.localName === "button" && textOf(n) === "Not yet")
    : null;
  const attrs = button?.attributes ?? [];
  return !!button && !attrs.includes("hidden");
}

describeChromium("in-page control: detection countdown and via (real Chromium)", () => {
  it(
    "a real Not yet click keeps the wait open, and Done then answers via control",
    async () => {
      const r = await rig();
      try {
        const a = ask(r);
        await person.armedState(r.page, r.world);
        const outcome = r.bridge.completeDetected(a.ticket, DETECTED);
        await countdownShown(r);
        await person.press(r.page, r.world, "Not yet");
        await expect(outcome).resolves.toBe("vetoed");
        expect(await stillPending(a.answered, 300), "Not yet answers nothing").toBe("pending");
        await waitFor(async () => !(await panelText(r)).includes("Sign-in detected"), {
          what: "the countdown taken down",
        });
        await expect(r.bridge.completeDetected(a.ticket, DETECTED)).resolves.toBe("vetoed");
        await person.press(r.page, r.world, "Done");
        const sig = await a.answered;
        expect(sig).toMatchObject({ name: "proceed", ticket: a.ticket, via: "control" });
        expect(sig.detected).toBeUndefined();
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "page JS cannot veto, and the countdown runs out into a detected end",
    async () => {
      const r = await rig();
      try {
        const a = ask(r);
        const s = await person.armedState(r.page, r.world);
        const started = Date.now();
        const outcome = r.bridge.completeDetected(a.ticket, DETECTED);
        await countdownShown(r);
        await r.page.evaluate((tag) => {
          const host = document.querySelector<HTMLElement>(tag);
          host?.click();
          host?.dispatchEvent(new MouseEvent("click", { bubbles: true, composed: true }));
          const stub = (window as unknown as { __browx?: Record<string, unknown> }).__browx;
          const fn = stub?.control as ((...a: unknown[]) => unknown) | undefined;
          fn?.("x".repeat(32), "veto", null, "x");
        }, s.tag);
        await expect(outcome).resolves.toBe("completed");
        expect(Date.now() - started).toBeGreaterThanOrEqual(2_900);
        const sig = await a.answered;
        expect(sig.detected).toEqual(DETECTED);
        expect(sig.via).toBeUndefined();
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "Done during the countdown answers at once, as the person",
    async () => {
      const r = await rig();
      try {
        const a = ask(r);
        await person.armedState(r.page, r.world);
        const outcome = r.bridge.completeDetected(a.ticket, DETECTED);
        await countdownShown(r);
        await person.press(r.page, r.world, "Done");
        const sig = await a.answered;
        expect(sig).toMatchObject({ name: "proceed", via: "control" });
        expect(sig.detected).toBeUndefined();
        await expect(outcome).resolves.toBe("no-wait");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a login that moves on to an MFA step during the countdown does not end as detected",
    async () => {
      const r = await rig("/login");
      try {
        const outcomes: Array<Promise<DetectionOutcome>> = [];
        r.bridge.onDetectionPending((p: PendingDetection) => {
          outcomes.push(p.outcome);
          return false;
        });
        const ticket = r.bridge.newTicket();
        const watch = await startUntilWatch(r.page, "auto", { pollMs: 100 });
        expect(watch.armed).toBe(true);
        const answered = withHumanControl(
          r.bridge,
          { kind: "acknowledge", prompt: "keystone: sign in", secret: false, ticket },
          () => {
            const asked = r.bridge.awaitSignal("proceed", 60_000, ticket, ACK, {
              abortable: true,
            });
            endWhenDetected(r.bridge, ticket, watch);
            return asked;
          },
        );
        answered.catch(() => undefined);
        await waitFor(() => outcomes.length > 0, { timeoutMs: 15_000, what: "a detection" });
        await countdownShown(r);
        await r.page.waitForURL(`${base}/mfa`, { timeout: 10_000 });
        await waitFor(
          async () => COUNTDOWN.test(await panelText(r)) && (await notYetShown(r, r.page)),
          { timeoutMs: 2_000, intervalMs: 50, what: "the countdown redrawn on the MFA page" },
        );
        await expect(outcomes[0]).resolves.toBe("lapsed");
        expect(await stillPending(answered, 1_000), "the wait goes on").toBe("pending");
        await waitFor(async () => !COUNTDOWN.test(await panelText(r)), {
          what: "the countdown taken down",
        });
        expect(await notYetShown(r, r.page)).toBe(false);
        expect(outcomes).toHaveLength(1);
        await person.press(r.page, r.world, "Done");
        const sig = await answered;
        expect(sig).toMatchObject({ name: "proceed", via: "control" });
        expect(sig.detected).toBeUndefined();
        await watch.stop();
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a popup opened during the countdown shows it too, and Not yet there vetoes",
    async () => {
      const r = await rig();
      try {
        const a = ask(r);
        await person.armedState(r.page, r.world);
        const outcome = r.bridge.completeDetected(a.ticket, DETECTED);
        await countdownShown(r);
        const [popup] = await Promise.all([
          r.context.waitForEvent("page"),
          r.page.evaluate((url) => void window.open(url, "_blank", "popup"), `${base}/popup`),
        ]);
        await popup.waitForLoadState("domcontentloaded");
        await countdownShown(r, popup);
        expect(await notYetShown(r, popup)).toBe(true);
        await person.press(popup, r.world, "Not yet");
        await expect(outcome).resolves.toBe("vetoed");
        expect(await stillPending(a.answered, 300)).toBe("pending");
        await person.press(r.page, r.world, "Done");
        expect(await a.answered).toMatchObject({ name: "proceed", via: "control" });
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a DevTools answer is via devtools, and a DevTools call cannot veto",
    async () => {
      const r = await rig();
      try {
        const a = ask(r);
        await person.armedState(r.page, r.world);
        const outcome = r.bridge.completeDetected(a.ticket, DETECTED);
        await countdownShown(r);
        await person.asHuman(
          r.page,
          r.world,
          `__browx.control("${"0".repeat(32)}", "veto", null, "${a.ticket}")`,
        );
        await expect(outcome).resolves.toBe("completed");
        expect((await a.answered).detected).toEqual(DETECTED);

        const b = ask(r);
        await person.armedState(r.page, r.world);
        await person.asHuman(r.page, r.world, `__browx.proceed("${b.ticket}")`);
        expect(await b.answered).toMatchObject({ name: "proceed", via: "devtools" });
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );
});
