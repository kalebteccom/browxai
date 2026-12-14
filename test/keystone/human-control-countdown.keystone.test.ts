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

import { it, expect, beforeAll, afterAll } from "vitest";
import { createServer as createHttp, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { BrowxBridge, type BrowxSignal } from "../../src/helper/bridge.js";
import type { OperatorPrompt } from "../../src/helper/operator-channel.js";
import { withHumanControl } from "../../src/tools/await-human-control.js";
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
const ACK: OperatorPrompt = { kind: "human", humanKind: "acknowledge", prompt: "sign in" };

let http: Server;
let base = "";
let browser: Browser;
const savedLocale = process.env.LC_ALL;

beforeAll(async () => {
  process.env.LC_ALL = "en_US.UTF-8";
  http = createHttp((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(PAGE);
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

async function rig(): Promise<Rig> {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const page = await context.newPage();
  const bridge = new BrowxBridge();
  await bridge.attach(context);
  await page.goto(`${base}/home`);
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

/** The control's visible text, through the pierced DOM. */
async function panelText(r: Rig): Promise<string> {
  const s = await person.controlState(r.page, r.world);
  if (!s?.shown) return "";
  const host = await controlTree(r.page, s.tag);
  return textOf(host.shadowRoots![0]!);
}

async function countdownShown(r: Rig): Promise<void> {
  await waitFor(async () => /Sign-in detected, continuing in [1-3] s/.test(await panelText(r)), {
    timeoutMs: 2_500,
    intervalMs: 50,
    what: "the countdown line",
  });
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
