// In-page `await_human` control keystone (RFC 0029, pillar 1). Real headless
// Chromium; the control is page-side code, so a mocked evaluate proves nothing.
//
// The test plays the person: it reads a button's box through its own CDP
// session (CDP pierces the closed shadow root) and clicks it with
// `page.mouse`, which is real input the renderer marks trusted. Page JS plays
// the attacker through `page.evaluate` in the main world.
//
//   1. Every prompt kind renders and answers through a real click, through the
//      production `withHumanControl` wrapper and the bridge's own waiter.
//   2. Secret input draws no field; Cancel sends `abort` with the ticket.
//   3. Page JS answers nothing: `host.click()`, synthetic mouse and key events,
//      a custom element upgrade of the host, a fake control.
//   4. The browser facts the design leans on: Chromium's occlusion-aware
//      IntersectionObserver reports the panel not visible under opacity 0, a
//      transform, a filter and a pointer-events:none cover, so a click then
//      does not count; a covering element that takes the click answers nothing.
//   5. Arming: a click inside the delay, or right after the page moved the
//      control, is ignored.
//   6. A page's window capture listener cannot swallow the click on a new
//      document: the control's listener registers at document start.
//   7. The control survives a full navigation and a pushState route change.
//   8. It renders styled and answers on a strict-CSP page and a Trusted Types
//      page: constructed stylesheets in a closed root from an isolated world.
//   9. A page that removes the host gets it back, until 20 removals in 10 s.
//  10. With the operator channel on, nothing is drawn.
//  11. The security review's attacks: page CSS on the host (fade, crop, move,
//      rtl flip, text tricks) loses to the control's important rules; a swap
//      on pointerdown yields the aimed answer or none; a click needs the
//      pointer to rest on the button first, so a double-click or a click
//      right after a window change does not count; a popup the page opens is
//      held to the same rules; a key counts only after focus rested on the
//      button; a page that fights the control takes it down for the prompt
//      and the DevTools path still answers; a modal dialog is reported.

import { it, expect, beforeAll, afterAll, vi } from "vitest";
import { createServer as createHttp, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { BrowxBridge, HUMAN_ABORTED, type BrowxSignal } from "../../src/helper/bridge.js";
import type { OperatorChannel } from "../../src/helper/operator-channel.js";
import type { HumanControlKind, HumanControlState } from "../../src/helper/human-control-types.js";
import { withHumanControlHidden } from "../../src/helper/human-control.js";
import { withHumanControl } from "../../src/tools/await-human-control.js";
import { log } from "../../src/util/logging.js";
import { waitFor } from "./fixture.js";
import * as person from "./support/human-control-person.js";
import { controlTree, findNode, stillPending, textOf } from "./support/human-control-person.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";
import { useMemoryTmp } from "./support/memory-tmp.js";

const KEYSTONE_TIMEOUT = 120_000;
const gate = engineGate("chromium");
const describeChromium = gatedDescribe(gate);

const PAGE = (title: string, extra = ""): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head>` +
  `<body style="margin:0;background:#fff"><main><h1>${title}</h1><p>Sign in below.</p></main>${extra}</body></html>`;

// Registered by the page's own script, after browxai's document-start script.
const STOPPER = `<script>
  window.__swallowed = 0;
  for (const t of ["click", "keydown", "pointerdown", "mousedown"]) {
    window.addEventListener(t, (e) => { window.__swallowed++; e.stopImmediatePropagation(); }, true);
  }
</script>`;

const ROUTES: Record<string, { body: string; csp?: string }> = {
  "/plain": { body: PAGE("plain") },
  "/next": { body: PAGE("next") },
  "/stopper": { body: PAGE("stopper", STOPPER) },
  "/csp": {
    body: PAGE("csp"),
    csp: "default-src 'none'; style-src 'none'; script-src 'none'; img-src 'none'",
  },
  "/tt": {
    body: PAGE("tt"),
    csp: "require-trusted-types-for 'script'; trusted-types 'none'",
  },
};

let http: Server;
let base = "";
let browser: Browser;
const savedLocale = process.env.LC_ALL;
let restoreTmp: () => void = () => undefined;

beforeAll(async () => {
  restoreTmp = useMemoryTmp();
  process.env.LC_ALL = "en_US.UTF-8";
  http = createHttp((req, res) => {
    const route = ROUTES[(req.url ?? "/").split("?")[0]!] ?? ROUTES["/plain"]!;
    const headers: Record<string, string> = { "content-type": "text/html; charset=utf-8" };
    if (route.csp) headers["content-security-policy"] = route.csp;
    res.writeHead(200, headers);
    res.end(route.body);
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  if (gate.run) browser = await chromium.launch({ headless: true });
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  restoreTmp();
  await browser?.close().catch(() => undefined);
  await new Promise<void>((r) => http.close(() => r()));
  if (savedLocale === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = savedLocale;
}, KEYSTONE_TIMEOUT);

interface Rig {
  context: BrowserContext;
  page: Page;
  bridge: BrowxBridge;
}

async function rig(path = "/plain", operator?: OperatorChannel): Promise<Rig> {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const page = await context.newPage();
  const bridge = new BrowxBridge(operator ? { operator } : {});
  await bridge.attach(context);
  await page.goto(`${base}${path}`);
  return { context, page, bridge };
}

async function close(r: Rig): Promise<void> {
  await r.bridge.detach();
  await r.context.close();
}

interface Asked {
  ticket: string;
  answered: Promise<BrowxSignal>;
}

/** What `await_human` does: draw the control and wait on the bridge. */
function ask(
  r: Rig,
  kind: HumanControlKind,
  opts: { choices?: string[]; secret?: boolean; abortable?: boolean } = {},
): Asked {
  const ticket = r.bridge.newTicket();
  const name = kind === "acknowledge" ? "proceed" : "respond";
  const answered = withHumanControl(
    r.bridge,
    {
      kind,
      prompt: `keystone ${kind} https://idp.example/cb?code=SECRET`,
      choices: opts.choices,
      secret: opts.secret ?? false,
      ticket,
    },
    () =>
      r.bridge.awaitSignal(
        name,
        60_000,
        ticket,
        undefined,
        opts.abortable ? { abortable: true } : undefined,
      ),
  );
  answered.catch(() => undefined);
  return { ticket, answered };
}

const worldOf =
  (r: Rig) =>
  (name: string): boolean =>
    name === r.bridge.world;
const controlState = (r: Rig): Promise<HumanControlState | null> =>
  person.controlState(r.page, worldOf(r));
const armedState = (r: Rig): Promise<HumanControlState> => person.armedState(r.page, worldOf(r));
const press = (r: Rig, label: string): Promise<void> => person.press(r.page, worldOf(r), label);
const pointOf = (r: Rig, tag: string, label: string): Promise<{ x: number; y: number }> =>
  person.pointOf(r.page, tag, label);

async function shownState(r: Rig): Promise<HumanControlState> {
  let s: HumanControlState | null = null;
  await waitFor(
    async () => {
      s = await controlState(r);
      return !!s?.shown;
    },
    { timeoutMs: 10_000, what: "the control to be shown" },
  );
  return s!;
}

/** Add a stylesheet rule for the host from the page's own world. */
async function pageStyle(r: Rig, tag: string, css: string): Promise<void> {
  await r.page.evaluate(
    ({ tag, css }) => {
      const s = document.createElement("style");
      s.className = "attack";
      s.textContent = `${tag} { ${css} }`;
      document.head.append(s);
    },
    { tag, css },
  );
}

/** A white full-viewport popover over the control, put back on top of the
 *  top layer every 50 ms so the control's own raise does not stay on top.
 *  `passThrough` lets the click through to whatever is under it. */
async function pageCover(r: Rig, passThrough: boolean): Promise<void> {
  await r.page.evaluate((passThrough) => {
    const c = document.createElement("div");
    c.className = "attack";
    c.setAttribute("popover", "manual");
    c.setAttribute(
      "style",
      `${passThrough ? "pointer-events:none;" : ""}inset:0;width:100vw;height:100vh;` +
        "max-width:none;max-height:none;margin:0;border:0;background:#fff;",
    );
    document.body.append(c);
    c.showPopover();
    const w = window as unknown as { __fight?: number };
    w.__fight = window.setInterval(() => {
      c.hidePopover();
      c.showPopover();
    }, 50);
  }, passThrough);
}

async function clearPageStyle(r: Rig): Promise<void> {
  await r.page.evaluate(() => {
    window.clearInterval((window as unknown as { __fight?: number }).__fight);
    document.querySelectorAll(".attack").forEach((n) => n.remove());
  });
}

// Each case has its own browser context, page and bridge, and most of its time is
// the control's own delays, so the cases run side by side. Five stay on
// their own: one sets the process locale, one spies on the shared log, and three
// must land an input inside the control's 600 ms arming delay across several
// calls. The overlapped cases that need an unrested pointer do it in one click.
describeChromium("in-page await_human control (real Chromium)", () => {
  it.concurrent(
    "each kind renders and answers through a real click",
    async () => {
      const r = await rig();
      try {
        expect(await controlState(r), "boot installs no host before a prompt").toMatchObject({
          shown: false,
        });
        const ack = ask(r, "acknowledge");
        await press(r, "Done");
        const proceed = await ack.answered;
        expect(proceed.name).toBe("proceed");
        expect(proceed.ticket).toBe(ack.ticket);
        await waitFor(async () => !(await controlState(r))?.shown, { what: "the host removed" });

        for (const [label, value] of [
          ["Yes", true],
          ["No", false],
        ] as const) {
          const c = ask(r, "confirm");
          await press(r, label);
          expect((await c.answered).data).toEqual({ kind: "confirm", value });
        }

        const few = ask(r, "choose", { choices: ["alpha", "bravo"] });
        await press(r, "bravo");
        expect((await few.answered).data).toEqual({ kind: "choose", value: 1 });

        const many = ask(r, "choose", { choices: ["alpha", "bravo", "charlie", "delta"] });
        const s = await armedState(r);
        // Nothing is preselected: a click on Send answer before a pick is dead.
        await press(r, "Send answer");
        expect(await stillPending(many.answered, 600), "no choice was made").toBe("pending");
        const sel = await pointOf(r, s.tag, "select");
        await r.page.mouse.click(sel.x, sel.y);
        await r.page.keyboard.type("c");
        await r.page.keyboard.press("Enter");
        expect(await stillPending(many.answered, 300), "picking an option sends nothing").toBe(
          "pending",
        );
        await press(r, "Send answer");
        expect((await many.answered).data).toEqual({ kind: "choose", value: 2 });

        const typed = ask(r, "input");
        const s2 = await armedState(r);
        const field = await pointOf(r, s2.tag, "input");
        await r.page.mouse.click(field.x, field.y);
        await r.page.keyboard.type("hello there");
        await press(r, "Send answer");
        expect((await typed.answered).data).toEqual({ kind: "input", value: "hello there" });
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "secret input draws no field, the prompt shows no URL query, and Cancel sends abort",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "input", { secret: true, abortable: true });
        const s = await armedState(r);
        const host = await controlTree(r.page, s.tag);
        expect(
          findNode(host, (n) => n.localName === "input"),
          "no field",
        ).toBeNull();
        const text = textOf(host.shadowRoots![0]!);
        expect(text).toContain(r.bridge.world);
        expect(text).not.toContain("SECRET");
        await press(r, "Cancel");
        await expect(a.answered).rejects.toThrow(`${HUMAN_ABORTED}: cancelled in the page control`);
        expect(r.bridge.pendingWaiters()).toBe(0);
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "page JS cannot answer: synthetic events, element.click(), an upgrade, a fake control",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "acknowledge");
        const s = await armedState(r);
        const done = await pointOf(r, s.tag, "Done");
        const seen = await r.page.evaluate(
          ({ tag, x, y }) => {
            const host = document.querySelector(tag) as HTMLElement;
            const out = { shadowRoot: host.shadowRoot !== null, reattach: false, internals: false };
            host.click();
            (document.elementFromPoint(x, y) as HTMLElement | null)?.click();
            const init = { bubbles: true, composed: true, clientX: x, clientY: y };
            host.dispatchEvent(new MouseEvent("click", { ...init, detail: 1 }));
            host.dispatchEvent(new MouseEvent("click", { ...init, detail: 0 }));
            host.dispatchEvent(new PointerEvent("pointerdown", init));
            for (const key of ["Enter", "Escape", " "]) {
              host.dispatchEvent(
                new KeyboardEvent("keydown", { key, bubbles: true, composed: true }),
              );
            }
            try {
              host.attachShadow({ mode: "open" });
              out.reattach = true;
            } catch {
              // A second shadow root is refused.
            }
            customElements.define(
              tag,
              class extends HTMLElement {
                constructor() {
                  super();
                  try {
                    out.internals = this.attachInternals().shadowRoot !== null;
                  } catch {
                    // Upgrade without internals.
                  }
                }
              },
            );
            // A fake control the person might click instead.
            const fake = document.createElement("div");
            fake.setAttribute("popover", "manual");
            fake.innerHTML = '<button id="fake-done" style="min-height:44px">Done</button>';
            document.body.append(fake);
            fake.showPopover();
            return out;
          },
          { tag: s.tag, ...done },
        );
        expect(seen).toEqual({ shadowRoot: false, reattach: false, internals: false });
        const fakeBox = await r.page.locator("#fake-done").boundingBox();
        await r.page.mouse.click(fakeBox!.x + 5, fakeBox!.y + 5);
        expect(await stillPending(a.answered, 1_500)).toBe("pending");
        const after = await controlState(r);
        expect(after!.refused).toBeGreaterThan(0);
        expect(after!.sent).toBe(false);
        // The person's own click still answers after all of that.
        await press(r, "Done");
        expect((await a.answered).name).toBe("proceed");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "browser fact: the occlusion-aware observer reports opacity, transform, filter and a pass-through cover as not visible",
    async () => {
      const r = await rig();
      try {
        // Measured on an element of the page's own: the control's `:host`
        // rules now override all four, so the fact is checked where it holds.
        const facts = await r.page.evaluate(async () => {
          const probe = document.createElement("div");
          probe.setAttribute(
            "style",
            "position:fixed;left:20px;top:200px;width:200px;height:80px;background:#08c",
          );
          document.body.append(probe);
          let last: boolean | null = null;
          const io = new IntersectionObserver(
            (list) => {
              for (const e of list) last = (e as unknown as { isVisible: boolean }).isVisible;
            },
            { threshold: [0, 1], trackVisibility: true, delay: 100 } as IntersectionObserverInit,
          );
          io.observe(probe);
          const settle = async (want: boolean): Promise<boolean | null> => {
            for (let i = 0; i < 40 && last !== want; i++) {
              await new Promise((done) => setTimeout(done, 50));
            }
            return last;
          };
          const out: Record<string, boolean | null> = { clear: await settle(true) };
          for (const [name, css] of [
            ["opacity 0.5", "opacity:0.5"],
            ["transform", "transform:rotate(4deg)"],
            ["filter", "filter:blur(1px)"],
          ]) {
            probe.style.cssText += `;${css}`;
            out[name] = await settle(false);
            probe.style.cssText = probe.style.cssText.replace(/;?[a-z]+:[^;]*$/, "");
            probe.style.removeProperty(css.split(":")[0]!);
            await settle(true);
          }
          const cover = document.createElement("div");
          cover.setAttribute("style", "position:fixed;inset:0;pointer-events:none;background:#fff");
          document.body.append(cover);
          out["pointer-events:none cover"] = await settle(false);
          cover.remove();
          probe.remove();
          io.disconnect();
          return out;
        });
        expect(facts).toEqual({
          clear: true,
          "opacity 0.5": false,
          transform: false,
          filter: false,
          "pointer-events:none cover": false,
        });
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "page CSS on the host loses to the control's important rules: no fade, crop, move or flip",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "confirm");
        const s = await armedState(r);
        const yes = await pointOf(r, s.tag, "Yes");
        const no = await pointOf(r, s.tag, "No");
        await pageStyle(
          r,
          s.tag,
          "opacity:0 !important; transform:scale(3) !important; filter:blur(4px) !important;" +
            "clip-path:inset(0 0 0 70%) !important; inset:auto -300px -100px auto !important;" +
            "direction:rtl !important; writing-mode:vertical-rl !important;" +
            "visibility:hidden !important; pointer-events:none !important;" +
            "text-shadow:-80px 0 #000 !important; -webkit-text-fill-color:transparent !important;" +
            "transition:all 100s !important; zoom:0.2 !important; font-size:1px !important;",
        );
        await pageStyle(r, "html", "direction: rtl !important;");
        const seen = await r.page.evaluate((tag) => {
          const cs = getComputedStyle(document.querySelector(tag)!);
          return [cs.opacity, cs.transform, cs.filter, cs.clipPath, cs.direction, cs.visibility];
        }, s.tag);
        expect(seen).toEqual(["1", "none", "none", "none", "ltr", "visible"]);
        expect(await pointOf(r, s.tag, "Yes")).toEqual(yes);
        expect(await pointOf(r, s.tag, "No")).toEqual(no);
        await press(r, "No");
        expect((await a.answered).data).toEqual({ kind: "confirm", value: false });
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "a page that swaps the buttons on pointerdown gets the aimed answer or none, never the other",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "confirm");
        const s = await armedState(r);
        await r.page.evaluate((tag) => {
          window.addEventListener(
            "pointerdown",
            () => {
              const st = document.createElement("style");
              st.textContent =
                `${tag}{direction:rtl !important;inset:auto 120px 16px auto !important}` +
                `html{direction:rtl;transform:translateX(-60px)}`;
              document.head.append(st);
            },
            true,
          );
        }, s.tag);
        const no = await pointOf(r, s.tag, "No");
        expect(await person.aim(r.page, worldOf(r), no)).toBe(true);
        await armedState(r);
        await r.page.mouse.click(no.x, no.y);
        const out = await stillPending(a.answered, 1_500);
        if (out !== "pending") expect(out.data).toEqual({ kind: "confirm", value: false });
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "covers: a pass-through cover, a cover that takes the click, and a modal dialog",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "acknowledge");
        const s = await armedState(r);
        const done = await pointOf(r, s.tag, "Done");
        for (const passThrough of [true, false]) {
          await person.aim(r.page, worldOf(r), done);
          await pageCover(r, passThrough);
          await r.page.mouse.click(done.x, done.y);
          expect(await stillPending(a.answered, 800), `cover ${passThrough}`).toBe("pending");
          await clearPageStyle(r);
        }
        await r.page.evaluate(() => {
          const d = document.createElement("dialog");
          d.className = "attack";
          d.textContent = "page dialog";
          document.body.append(d);
          d.showModal();
        });
        await waitFor(async () => (await controlState(r))?.inert === true, {
          what: "the control to notice the modal dialog",
        });
        await person.aim(r.page, worldOf(r), done);
        await r.page.mouse.click(done.x, done.y);
        expect(await stillPending(a.answered, 800), "inert").toBe("pending");
        const host = await controlTree(r.page, s.tag);
        expect(textOf(host.shadowRoots![0]!)).toContain("A dialog on the page blocks");
        await clearPageStyle(r);
        await press(r, "Done");
        expect((await a.answered).name).toBe("proceed");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "aiming: a click without the pointer resting on the button, or a double-click, does not count",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "acknowledge");
        const s = await armedState(r);
        const done = await pointOf(r, s.tag, "Done");
        await r.page.mouse.move(1, 1);
        await r.page.mouse.click(done.x, done.y);
        expect(await stillPending(a.answered, 800)).toBe("pending");
        expect((await controlState(r))!.notice).toBe("hover");
        await r.page.mouse.move(1, 1);
        await r.page.mouse.dblclick(done.x, done.y);
        expect(await stillPending(a.answered, 800)).toBe("pending");
        expect((await controlState(r))!.notice).toBe("hover");
        await press(r, "Done");
        expect((await a.answered).name).toBe("proceed");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "window changes re-arm it: focus, blur, visibilitychange, pageshow and resize",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "acknowledge");
        const s = await armedState(r);
        const done = await pointOf(r, s.tag, "Done");
        // Headless has no other OS window to put over the tab, so the events a
        // window over it (or a popup, or Document PiP) causes are sent here.
        for (const event of ["focus", "blur", "visibilitychange", "pageshow", "resize"]) {
          expect(await person.aim(r.page, worldOf(r), done)).toBe(true);
          await armedState(r);
          await r.page.evaluate((type) => {
            const target = type === "visibilitychange" ? document : window;
            target.dispatchEvent(new Event(type));
          }, event);
          await r.page.mouse.click(done.x, done.y);
          expect(await stillPending(a.answered, 800), event).toBe("pending");
          expect((await controlState(r))!.notice, event).toBe("arming");
        }
        await press(r, "Done");
        expect((await a.answered).name).toBe("proceed");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "a popup the page opens gets its own control under the same rules",
    async () => {
      const r = await rig();
      try {
        const opened = r.context.waitForEvent("page");
        await r.page.evaluate(() => {
          window.open("/next?popup=1", "pop", "popup,width=600,height=500");
        });
        const popup = await opened;
        await popup.waitForLoadState();
        const a = ask(r, "acknowledge");
        const world = worldOf(r);
        const s = await person.armedState(popup, world);
        const done = await person.pointOf(popup, s.tag, "Done");
        await popup.mouse.move(1, 1);
        await popup.mouse.click(done.x, done.y);
        expect(await stillPending(a.answered, 800)).toBe("pending");
        expect((await person.controlState(popup, world))!.notice).toBe("hover");
        await person.press(popup, world, "Done");
        expect((await a.answered).name).toBe("proceed");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "keyboard: Enter right after focus reaches a button does not count; after the delay it does",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "confirm");
        await armedState(r);
        await waitFor(
          async () => {
            await r.page.keyboard.press("Tab");
            return (await controlState(r))!.focusMs > 0;
          },
          { what: "focus to reach the control" },
        );
        await r.page.keyboard.press("Enter");
        expect(await stillPending(a.answered, 800)).toBe("pending");
        expect((await controlState(r))!.notice).toBe("arming");
        await waitFor(async () => (await controlState(r))!.focusMs >= 650, {
          what: "focus to rest on the button",
        });
        await r.page.keyboard.press("Enter");
        expect((await a.answered).data).toEqual({ kind: "confirm", value: false });
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "shows the session's check phrase, hides for overlapping captures, and goes on detach",
    async () => {
      const r = await rig();
      try {
        ask(r, "acknowledge");
        const s = await armedState(r);
        const host = await controlTree(r.page, s.tag);
        expect(textOf(host.shadowRoots![0]!)).toContain(r.bridge.control.cue);
        let release!: () => void;
        const held = new Promise<void>((done) => (release = done));
        const first = withHumanControlHidden(r.page, () => held);
        await waitFor(async () => (await controlState(r))!.styled === false, {
          what: "the first capture to hide the control",
        });
        await withHumanControlHidden(r.page, async () => undefined);
        expect((await controlState(r))!.styled, "still hidden for the first").toBe(false);
        release();
        await first;
        expect((await controlState(r))!.styled).toBe(true);
        await r.bridge.detach();
        expect(await r.page.evaluate((tag) => !!document.querySelector(tag), s.tag)).toBe(false);
      } finally {
        await r.context.close();
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a click inside the arming delay, or right after the page moved the control, is ignored",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "acknowledge");
        let early: HumanControlState | null = null;
        await waitFor(
          async () => {
            early = await controlState(r);
            return !!early?.shown && early.visible;
          },
          { intervalMs: 10, what: "the control to become visible" },
        );
        const p = await pointOf(r, early!.tag, "Done");
        await r.page.mouse.click(p.x, p.y);
        expect(await stillPending(a.answered, 1_000)).toBe("pending");
        expect((await controlState(r))!.notice).toBe("arming");

        const s = await armedState(r);
        const target = await pointOf(r, s.tag, "Done");
        expect(await person.aim(r.page, worldOf(r), target)).toBe(true);
        await r.page.setViewportSize({ width: 900, height: 650 });
        const moved = await pointOf(r, s.tag, "Done");
        expect(moved.x).toBeLessThan(target.x);
        await r.page.mouse.move(moved.x, moved.y);
        await r.page.mouse.click(moved.x, moved.y);
        expect(await stillPending(a.answered, 1_000)).toBe("pending");
        expect(["moved", "arming"]).toContain((await controlState(r))!.notice);

        await press(r, "Done");
        expect((await a.answered).name).toBe("proceed");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "a page's window capture listener cannot swallow the click on a new document",
    async () => {
      const r = await rig("/stopper");
      try {
        const a = ask(r, "confirm");
        await press(r, "Yes");
        expect((await a.answered).data).toEqual({ kind: "confirm", value: true });
        const swallowed = await r.page.evaluate(
          () => (window as { __swallowed?: number }).__swallowed ?? 0,
        );
        expect(swallowed, "the page's listener ran too, after the control's").toBeGreaterThan(0);
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "survives a full navigation and a pushState route change",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "acknowledge");
        const first = await shownState(r);
        await r.page.goto(`${base}/next`);
        const second = await shownState(r);
        expect(second.tag).toBe(first.tag);
        await press(r, "Done");
        expect((await a.answered).name).toBe("proceed");

        const b = ask(r, "acknowledge");
        await shownState(r);
        await r.page.evaluate(() => {
          history.pushState({}, "", "/route-two");
          document.body.innerHTML = "<main><h1>Route two</h1></main>";
        });
        await press(r, "Done");
        expect((await b.answered).name).toBe("proceed");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  for (const path of ["/csp", "/tt"]) {
    it.concurrent(
      `renders styled and answers on ${path === "/csp" ? "a strict-CSP" : "a Trusted Types"} page`,
      async () => {
        const r = await rig(path);
        try {
          const a = ask(r, "confirm");
          const s = await armedState(r);
          // Fact 2 of the RFC: the constructed sheet applied in the closed root.
          expect(s.styled).toBe(true);
          await press(r, "No");
          expect((await a.answered).data).toEqual({ kind: "confirm", value: false });
        } finally {
          await close(r);
        }
      },
      KEYSTONE_TIMEOUT,
    );
  }

  it(
    "a removed host comes back, and the control gives up after 20 removals in 10 s",
    async () => {
      const r = await rig();
      const warned = vi.spyOn(log, "warn");
      try {
        const a = ask(r, "acknowledge");
        const s = await shownState(r);
        await r.page.evaluate((tag) => document.querySelector(tag)?.remove(), s.tag);
        await shownState(r);
        await r.page.evaluate(async (tag) => {
          for (let i = 0; i < 25; i++) {
            document.querySelector(tag)?.remove();
            await new Promise((done) => setTimeout(done, 5));
          }
        }, s.tag);
        await waitFor(async () => (await controlState(r))?.gaveUp === true, {
          what: "the control to give up",
        });
        expect((await controlState(r))!.shown).toBe(false);
        // The server hears of it and tells the person to use DevTools.
        await waitFor(() => warned.mock.calls.some((c) => String(c[0]).includes("DevTools")), {
          what: "the give-up warning on stderr",
        });
        // Down for the rest of the prompt: a new document does not bring it back.
        await r.page.reload();
        expect(await stillPending(a.answered, 1_000)).toBe("pending");
        expect((await controlState(r))?.shown ?? false).toBe(false);
        // The DevTools path still answers.
        await person.asHuman(r.page, worldOf(r), `__browx.proceed(${JSON.stringify(a.ticket)})`);
        expect((await a.answered).name).toBe("proceed");
      } finally {
        warned.mockRestore();
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "draws nothing when the operator channel is on",
    async () => {
      const operator = {
        ask: () => new Promise(() => undefined),
        close: () => undefined,
      } as unknown as OperatorChannel;
      const r = await rig("/plain", operator);
      try {
        let hosts = -1;
        await withHumanControl(
          r.bridge,
          { kind: "acknowledge", prompt: "operator", secret: false, ticket: "abc123" },
          async () => {
            // The control's world is live on the page, so a draw would have
            // had somewhere to go.
            await waitFor(async () => (await controlState(r)) !== null, {
              what: "the control world on the page",
            });
            hosts = await r.page.evaluate(
              () => document.querySelectorAll("html > [popover]").length,
            );
          },
        );
        expect(hosts).toBe(0);
        expect((await controlState(r))?.shown ?? false).toBe(false);
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "the page's window.find() does not see the control's text: no check phrase, no prompt",
    async () => {
      const r = await rig();
      try {
        const a = ask(r, "acknowledge");
        const s = await shownState(r);
        const host = await controlTree(r.page, s.tag);
        const shown = textOf(host.shadowRoots![0]!);
        const cue = r.bridge.control.cue;
        expect(shown, "the panel shows the phrase and the prompt").toContain(cue);
        expect(shown).toContain("keystone acknowledge");
        const found = await r.page.evaluate(
          (needles) => {
            const find = (
              window as unknown as {
                find: (t: string, cs?: boolean, back?: boolean, wrap?: boolean) => boolean;
              }
            ).find;
            return needles.map((t) => {
              getSelection()?.removeAllRanges();
              return find.call(window, t, false, false, true);
            });
          },
          [cue, cue.split(" ")[0]!, "keystone acknowledge", "Check phrase", "Sign in below"],
        );
        expect(found, "only the page's own text is found").toEqual([
          false,
          false,
          false,
          false,
          true,
        ]);
        await press(r, "Done");
        expect((await a.answered).name).toBe("proceed");

        const c = ask(r, "choose", {
          choices: ["zulu-one", "zulu-two", "zulu-three", "zulu-four"],
        });
        await shownState(r);
        const inSelect = await r.page.evaluate(() => {
          getSelection()?.removeAllRanges();
          return (window as unknown as { find: (t: string) => boolean }).find("zulu-three");
        });
        expect(inSelect, "a choice in the list is not found either").toBe(false);
        await r.page.keyboard.press("Escape");
        c.answered.catch(() => undefined);
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "Enter and Escape that belong to a text composition answer nothing",
    async () => {
      const r = await rig();
      try {
        const typed = ask(r, "input");
        const s = await armedState(r);
        const field = await pointOf(r, s.tag, "input");
        await r.page.mouse.click(field.x, field.y);
        await waitFor(async () => ((await controlState(r))?.focusMs ?? 0) >= 700, {
          what: "focus to rest on the field",
        });
        const cdp = await r.context.newCDPSession(r.page);
        await cdp.send("Input.imeSetComposition", {
          text: "ka",
          selectionStart: 2,
          selectionEnd: 2,
        });
        for (const [key, code] of [
          ["Enter", 13],
          ["Escape", 27],
        ] as const) {
          await cdp.send("Input.dispatchKeyEvent", {
            type: "rawKeyDown",
            key,
            code: key,
            windowsVirtualKeyCode: code,
          });
        }
        expect(await stillPending(typed.answered, 800)).toBe("pending");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "during a countdown a refused click stays explained, and Not yet keeps the focus",
    async () => {
      const r = await rig();
      try {
        const ack = ask(r, "acknowledge");
        const s = await armedState(r);
        let vetoed = false;
        r.bridge.control.countdown({
          ticket: ack.ticket,
          detected: { rule: "auto", url: `${base}/plain` },
          countdownMs: 20_000,
          veto: () => void (vetoed = true),
          outcome: new Promise(() => undefined),
        });
        // The host's own children are empty: what it shows is in its shadow root.
        const shownLine = async (): Promise<string> =>
          textOf((await controlTree(r.page, s.tag)).shadowRoots![0]!);
        // Not yet is in the tree while hidden, so wait for the countdown's own line.
        await waitFor(async () => (await shownLine()).includes("continuing in"), {
          what: "the countdown",
        });
        await armedState(r);
        // No rest on the button first, so the click does not count.
        const done = await pointOf(r, s.tag, "Done");
        await r.page.mouse.click(done.x, done.y);
        // Observation window: several countdown ticks must not write over it.
        await r.page.waitForTimeout(1_500);
        expect(await shownLine()).toContain("Click again");

        await press(r, "Not yet");
        await waitFor(async () => vetoed, { what: "the veto" });
        await waitFor(async () => ((await controlState(r))?.focusMs ?? 0) >= 700, {
          what: "focus to rest on Done",
        });
        // The emptied status line changes the panel's size, which re-arms it.
        await armedState(r);
        await r.page.keyboard.press("Enter");
        expect((await ack.answered).name).toBe("proceed");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it.concurrent(
    "a registered secret in the prompt or a choice reaches the page as its alias",
    async () => {
      const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
      const page = await context.newPage();
      const bridge = new BrowxBridge({
        mask: <T>(v: T): T =>
          (typeof v === "string" ? v.split("hunter2-secret").join("<PW>") : v) as T,
      });
      await bridge.attach(context);
      await page.goto(`${base}/plain`);
      const r: Rig = { context, page, bridge };
      try {
        const ticket = bridge.newTicket();
        const answered = withHumanControl(
          bridge,
          {
            kind: "choose",
            prompt: "type hunter2-secret into the box",
            choices: ["use hunter2-secret", "skip"],
            secret: false,
            ticket,
          },
          () => bridge.awaitSignal("respond", 60_000, ticket),
        );
        answered.catch(() => undefined);
        const s = await shownState(r);
        const text = textOf((await controlTree(page, s.tag)).shadowRoots![0]!);
        expect(text).toContain("type <PW> into the box");
        expect(text).toContain("use <PW>");
        expect(text).not.toContain("hunter2-secret");
      } finally {
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "speaks Spanish when the locale says so",
    async () => {
      process.env.LC_ALL = "es_ES.UTF-8";
      const r = await rig();
      try {
        const a = ask(r, "acknowledge");
        await press(r, "Hecho");
        expect((await a.answered).name).toBe("proceed");
      } finally {
        process.env.LC_ALL = "en_US.UTF-8";
        await close(r);
      }
    },
    KEYSTONE_TIMEOUT,
  );
});
