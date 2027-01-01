#!/usr/bin/env node
/* global document, window, requestAnimationFrame, scrollY -- these run inside page.evaluate, in the browser. */
// Layout check for the built browxai.com site. Loads each page at a matrix of
// viewport sizes, themes and states in headless Chromium and prints every
// failing selector with the measured numbers. Exits 1 on any failure that is
// not covered by the allowlist file.
//
//   node scripts/check-layout.mjs http://127.0.0.1:4411
//   node scripts/check-layout.mjs http://127.0.0.1:4411 --json /tmp/out.json
//   node scripts/check-layout.mjs http://127.0.0.1:4411 --pages /,/getting-started/
//
// Serve website/dist first (any static server). Checks, per page and viewport:
//   centering   icon in button, flex rows, centred text, centred landing boxes (1 px)
//   insets      equal left and right padding, equal left and right header gap (1 px)
//   overflow    document scroll, elements past the viewport, text overflowing its
//               box, clipped boxes, key elements covered at their corners,
//               headings hidden under the sticky header after an anchor jump
//   tap-target  interactive elements at least 44 px on phone-sized viewports; a text link
//               needs 44 px of height but only 24 px of width (WCAG 2.5.8 minimum)
//   stability   top and height of the theme control and status lines across themes
//               and after a copy click (1 px)
//   safe-area   env(safe-area-inset-*) used by fixed or sticky edge elements
//   decoration  gradient, backdrop-filter, blur filter or box-shadow on the site's
//               own components and on html and body (and their pseudo-elements)
//   transition  a running transition on anything but transform and opacity
//   tap-target  also at every viewport, 44 px on the hand-built controls
// States: the page, the mobile nav open, the search dialog open, 150% root font
// size, and a 60-character unbroken string injected into a heading, a table
// cell and a button label.

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "playwright-core";
import { audit } from "./check-layout-rules.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ALLOW = resolve(HERE, "check-layout-allow.json");

const PAGES = [
  "/",
  "/getting-started/",
  "/reference/tool-reference/",
  "/reference/faq/",
  "/guides/configuration/",
  "/guides/recipes/",
  "/guides/sites-behind-bot-protection/",
  "/security/threat-model/",
  "/security/best-practices/",
  "/concepts/capabilities-and-safety/",
  "/plugins/overview/",
  "/404.html",
];
// Pages that also get the mobile-nav-open and search-dialog-open states.
const STATE_PAGES = new Set(["/", "/getting-started/", "/reference/tool-reference/"]);

const vp = (w, h) => ({ w, h, o: w >= h ? "landscape" : "portrait" });
// Phone and tablet viewports run in a touch context (isMobile, hasTouch), so
// the pointer: coarse rules apply. Desktop viewports run in a plain context.
const TOUCH = [
  vp(320, 640),
  vp(360, 800),
  vp(390, 844),
  vp(430, 932),
  vp(768, 1024),
  vp(844, 390),
  vp(800, 360),
];
const DESKTOP = [vp(1024, 768), vp(1280, 800), vp(1920, 1080)];
// Narrower matrix for the more expensive states.
const SUBSET = new Set(["320x640", "390x844", "768x1024", "844x390", "1280x800"]);
const key = (v) => `${v.w}x${v.h}`;
const THEMES = ["light", "dark"];
const STRESS = "Wi".repeat(30);
const TAP_MIN = 44;
const TOL = 1;
// A text link is as wide as its words, so its width floor is the WCAG 2.5.8 minimum.
const LINK_MIN = 24;

export const DEFAULT_MAX_WORKERS = 2;
export const IDLE_TIMEOUT_MS = 2_000;
const DIAG_TIMEOUT_MS = 2_000;

export function parseArgs(argv) {
  const o = {
    base: null,
    json: null,
    allow: DEFAULT_ALLOW,
    pages: PAGES,
    workers: Math.min(DEFAULT_MAX_WORKERS, availableParallelism()),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") o.json = argv[++i];
    else if (a === "--allow") o.allow = argv[++i];
    else if (a === "--no-allow") o.allow = null;
    else if (a === "--pages") o.pages = argv[++i].split(",");
    else if (a === "--workers") o.workers = Number(argv[++i]);
    else if (!a.startsWith("--") && !o.base) o.base = a.replace(/\/$/, "");
    else {
      console.error(`unknown argument: ${a}`);
      process.exit(2);
    }
  }
  if (!Number.isInteger(o.workers) || o.workers < 1) {
    console.error(`invalid --workers value: ${o.workers}`);
    process.exit(2);
  }
  if (!o.base) {
    console.error(
      "usage: check-layout.mjs <baseUrl> [--pages a,b] [--json file] [--allow file|--no-allow]",
    );
    process.exit(2);
  }
  return o;
}

// ---- States ----------------------------------------------------------------

// Upper bound on each state wait. Only a state that never arrives spends it.
const STATE_WAIT = { timeout: 30_000 };

async function openNav(page) {
  await page.click("nav.sidebar > button", STATE_WAIT);
  const pane = await page.waitForSelector("#starlight__sidebar:popover-open", STATE_WAIT);
  await pane.evaluate((el) =>
    Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)),
  );
}

// Starlight's Search.astro schedules PagefindUI import and mount inside
// requestIdleCallback(cb) without a timeout option. Under CI CPU contention,
// Chromium can starve an untimed idle callback past STATE_WAIT. Bound only
// untimed calls (matching docs-enhance.ts's 2 s ceiling) and preserve explicit
// timeouts untouched.
export function boundUntimedIdleCallback(timeoutMs) {
  if (typeof window.requestIdleCallback !== "function") return;
  const orig = window.requestIdleCallback;
  window.requestIdleCallback = function requestIdleCallback(cb, options) {
    const bounded =
      options == null
        ? { timeout: timeoutMs }
        : typeof options === "object" && options.timeout == null
          ? { ...options, timeout: timeoutMs }
          : options;
    return orig.call(window, cb, bounded);
  };
}

async function searchDiagnostic(page, diag) {
  let state = {};
  let timer;
  try {
    const evalState = page.evaluate(() => ({
      readyState: document.readyState,
      dialogOpen: Boolean(document.querySelector("dialog[open]")),
      inputCount: document.querySelectorAll("site-search input").length,
    }));
    // Prevent an unhandled rejection if the timeout wins before evaluate settles.
    evalState.catch(() => {});
    state = await Promise.race([
      evalState,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error("diagnostic timeout")), DIAG_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Preserve the original failure if the page cannot be evaluated.
  } finally {
    clearTimeout(timer);
  }
  const parts = [];
  if (state.readyState) parts.push(`readyState=${state.readyState}`);
  if (typeof state.dialogOpen === "boolean") parts.push(`dialogOpen=${state.dialogOpen}`);
  if (typeof state.inputCount === "number") parts.push(`inputCount=${state.inputCount}`);
  if (diag?.pageErrors?.length) parts.push(`pageErrors=[${diag.pageErrors.join("; ")}]`);
  if (diag?.failedRequests?.length)
    parts.push(`failedRequests=[${diag.failedRequests.join("; ")}]`);
  return parts.join(" ");
}

export async function openSearch(page, diag) {
  let stage = "enable";
  try {
    // Starlight enables the button synchronously before Pagefind mounts its input.
    const openBtn = page.locator("site-search button[data-open-modal]:enabled");
    await openBtn.waitFor(STATE_WAIT);
    stage = "mount";
    // Wait for Pagefind to mount inside the closed dialog before clicking so the
    // modal's backdrop blur does not compete with initialization and openModal()
    // focuses the mounted input cleanly.
    await page.locator("site-search input").waitFor({ ...STATE_WAIT, state: "attached" });
    stage = "click";
    await openBtn.click(STATE_WAIT);
    stage = "dialog";
    const dialog = page.locator("dialog[open]");
    await dialog.waitFor({ ...STATE_WAIT, state: "visible" });
    stage = "fill";
    await dialog.locator("input").fill("agent", STATE_WAIT);
    stage = "results";
    // Locator waits retry from the driver, so a loaded host that delays the page's own
    // timers cannot hide a list that has already arrived.
    const results = dialog.locator(".pagefind-ui__results");
    await results.locator(".pagefind-ui__result-link").first().waitFor(STATE_WAIT);
    stage = "loading";
    await results
      .locator(".pagefind-ui__loading")
      .first()
      .waitFor({ ...STATE_WAIT, state: "detached" });
  } catch (e) {
    const first = String(e?.message ?? e).split("\n")[0];
    const info = await searchDiagnostic(page, diag);
    throw new Error(info ? `[${stage}] ${first} (${info})` : `[${stage}] ${first}`, {
      cause: e,
    });
  }
}

// ---- Runner ----------------------------------------------------------------

async function runJob(browser, base, path, kind) {
  const touch = kind === "touch";
  const ctx = await browser.newContext(
    touch
      ? {
          viewport: { width: 390, height: 844 },
          isMobile: true,
          hasTouch: true,
          deviceScaleFactor: 2,
        }
      : { viewport: { width: 1280, height: 800 } },
  );
  const page = await ctx.newPage();
  const hits = [];
  const vps = touch ? TOUCH : DESKTOP;
  const load = async (target = page) => {
    await target.goto(base + path, { waitUntil: "load" });
    await target.evaluate(() => document.fonts.ready);
  };
  const measure = async (v, theme, variant, scenario, target = page) => {
    await target.setViewportSize({ width: v.w, height: v.h });
    await target.emulateMedia({ colorScheme: theme });
    const res = await target.evaluate(audit, {
      theme,
      phone: Math.min(v.w, v.h) <= 430,
      scenario,
      tapMin: TAP_MIN,
      linkMin: LINK_MIN,
      tol: TOL,
    });
    for (const h of res) {
      let lv = h.lv ?? "should";
      if (variant === "stress") lv = h.check === "doc-scroll" ? "should" : "nit";
      hits.push({ ...h, lv, page: path, vp: key(v), orient: v.o, theme, variant, scenario });
    }
  };

  // A state the page never reaches is a finding of its own, and nothing is measured for it.
  const reach = async (v, scenario, open) => {
    try {
      await open();
      return true;
    } catch (e) {
      hits.push({
        check: "state",
        sel: scenario,
        detail: e.message.split("\n")[0],
        lv: "blocker",
        page: path,
        vp: key(v),
        orient: v.o,
        theme: "-",
        variant: "base",
        scenario,
      });
      return false;
    }
  };

  // Bounding box (top and height) of the theme control and of every status line.
  const boxes = (state) =>
    page.evaluate((st) => {
      const out = [];
      const q = [
        ["theme-control", "starlight-theme-select"],
        ["status-line", "[role='status']"],
      ];
      for (const [name, css] of q)
        document.querySelectorAll(css).forEach((el, i) => {
          const r = el.getBoundingClientRect();
          if (name === "theme-control" && (r.width <= 1 || !el.checkVisibility())) return;
          out.push({
            id: `${name}#${i}`,
            top: Math.round((name === "status-line" ? r.top + scrollY : r.top) * 10) / 10,
            height: Math.round(r.height * 10) / 10,
            st,
          });
        });
      return out;
    }, state);
  const stable = async (v, states) => {
    const base = new Map();
    // content-visibility:auto blocks swap their placeholder height for the real one the first time they
    // render, which moves everything below them (the status lines sit at the end of the body). Scroll the
    // page once so every block has a remembered size, then measure.
    await page.evaluate(async () => {
      const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      for (let y = 0; y < document.documentElement.scrollHeight; y += window.innerHeight) {
        window.scrollTo(0, y);
        await frame();
      }
      window.scrollTo(0, 0);
      await frame();
    });
    for (const [label, fn] of states) {
      await fn();
      for (const b of await boxes(label)) {
        const first = base.get(b.id);
        if (!first) base.set(b.id, b);
        else if (Math.abs(first.top - b.top) > TOL || Math.abs(first.height - b.height) > TOL)
          hits.push({
            check: "stability",
            sel: b.id,
            detail: `${first.st}: top=${first.top} height=${first.height}; ${b.st}: top=${b.top} height=${b.height}`,
            lv: "should",
            page: path,
            vp: key(v),
            orient: v.o,
            theme: "-",
            variant: "base",
            scenario: "page",
          });
      }
    }
  };

  await load();
  for (const v of vps) {
    for (const t of THEMES) await measure(v, t, "base", "page");
    await page.setViewportSize({ width: v.w, height: v.h });
    const setTheme = (t) => async () => {
      await page.emulateMedia({ colorScheme: t });
      await page.evaluate((x) => {
        document.documentElement.dataset.theme = x;
      }, t);
      await page.waitForTimeout(60);
    };
    const states = [
      ["light", setTheme("light")],
      ["dark", setTheme("dark")],
      ["light again", setTheme("light")],
    ];
    if (await page.$(".browx-copy button, button.browx-copy")) {
      states.push([
        "after copy click",
        async () => {
          await page
            .click(".browx-copy button, button.browx-copy", { timeout: 2000 })
            .catch(() => {});
          await page.waitForTimeout(150);
        },
      ]);
    }
    if (SUBSET.has(key(v))) await stable(v, states);
  }

  if (STATE_PAGES.has(path)) {
    for (const v of vps.filter((q) => q.w < 800)) {
      await page.setViewportSize({ width: v.w, height: v.h });
      await load();
      if (!(await page.$("nav.sidebar > button"))) continue;
      if (!(await reach(v, "nav", () => openNav(page)))) continue;
      for (const t of THEMES) await measure(v, t, "base", "nav");
    }
    let searchPage = null;
    try {
      searchPage = await ctx.newPage();
      await searchPage.addInitScript(boundUntimedIdleCallback, IDLE_TIMEOUT_MS);
      const searchDiag = { pageErrors: [], failedRequests: [] };
      const pushDiag = (list, entry) => {
        if (list.length < 3)
          list.push(
            String(entry ?? "")
              .replace(/\s+/g, " ")
              .trim()
              .slice(0, 160),
          );
      };
      let navSeq = 0;
      const reqNav = new WeakMap();
      searchPage.on("request", (req) => reqNav.set(req, navSeq));
      searchPage.on("pageerror", (err) => pushDiag(searchDiag.pageErrors, err?.message ?? err));
      searchPage.on("requestfailed", (req) => {
        if (reqNav.get(req) !== navSeq) return;
        pushDiag(
          searchDiag.failedRequests,
          `${req.method()} ${req.url()} (${req.failure()?.errorText ?? "failed"})`,
        );
      });
      searchPage.on("response", (res) => {
        if (res.status() >= 400 && reqNav.get(res.request()) === navSeq)
          pushDiag(searchDiag.failedRequests, `${res.status()} ${res.url()}`);
      });
      for (const v of vps) {
        await searchPage.setViewportSize({ width: v.w, height: v.h });
        navSeq++;
        searchDiag.pageErrors.length = 0;
        searchDiag.failedRequests.length = 0;
        await load(searchPage);
        if (!(await reach(v, "search", () => openSearch(searchPage, searchDiag)))) continue;
        for (const t of THEMES) await measure(v, t, "base", "search", searchPage);
      }
    } finally {
      await searchPage?.close().catch(() => {});
    }
  }

  await load();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "150%";
  });
  for (const v of vps.filter((q) => SUBSET.has(key(q)))) await measure(v, "dark", "large", "page");

  await load();
  await page.evaluate((s) => {
    const heading = document.querySelector("main h2, main h1, .sl-markdown-content h2");
    if (heading) heading.append(` ${s}`);
    const cell = document.querySelector("main td");
    if (cell) cell.append(` ${s}`);
    for (const b of document.querySelectorAll(
      "a.browx-btn, .browx-copy .lbl-idle, site-search button[data-open-modal] > span:not(.sr-only)",
    ))
      b.append(` ${s}`);
  }, STRESS);
  for (const v of vps.filter((q) => SUBSET.has(key(q)))) await measure(v, "dark", "stress", "page");

  await ctx.close();
  return hits;
}

export function loadAllow(file) {
  if (!file || !existsSync(file)) return [];
  return JSON.parse(readFileSync(file, "utf8"));
}
// An entry matches on check, and optionally page, selector (substring), context (the component, see ctxOf),
// variant and viewport. The other fields (groups, reason, evidence) document it.
export const matches = (a, h) =>
  (a.check === "*" || a.check === h.check) &&
  (!a.page || a.page === "*" || a.page === h.page) &&
  (!a.selector || h.sel.includes(a.selector)) &&
  (!a.context || a.context === h.ctx) &&
  (!a.variant || a.variant === h.variant) &&
  (!a.vp || a.vp === h.vp);
export const allowed = (allow, h) => allow.some((a) => matches(a, h));

export { audit };

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const t0 = Date.now();
  const browser = await chromium.launch().catch((e) => {
    console.error(
      `could not launch Chromium (${e.message.split("\n")[0]}). Run: pnpm install-browser`,
    );
    process.exit(2);
  });
  const jobs = opts.pages.flatMap((p) => [
    [p, "touch"],
    [p, "desktop"],
  ]);
  const all = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: opts.workers }, async () => {
      while (next < jobs.length) {
        const [p, kind] = jobs[next++];
        try {
          all.push(...(await runJob(browser, opts.base, p, kind)));
        } catch (e) {
          all.push({
            check: "runner",
            sel: `${p} (${kind})`,
            detail: e.message.split("\n")[0],
            lv: "blocker",
            page: p,
            vp: "-",
            orient: "-",
            theme: "-",
            variant: "-",
            scenario: "-",
          });
        }
      }
    }),
  );
  await browser.close();

  const allow = loadAllow(opts.allow);
  const failing = all.filter((h) => !allowed(allow, h));
  const groups = new Map();
  for (const h of failing) {
    const k = `${h.check}|${h.page}|${h.sel}`;
    if (!groups.has(k)) groups.set(k, { ...h, cfgs: [] });
    groups
      .get(k)
      .cfgs.push(`${h.vp} ${h.orient[0]} ${h.theme} ${h.variant}/${h.scenario}: ${h.detail}`);
  }
  const order = { blocker: 0, should: 1, nit: 2 };
  const list = [...groups.values()].sort(
    (a, b) =>
      order[a.lv] - order[b.lv] || a.check.localeCompare(b.check) || a.page.localeCompare(b.page),
  );
  for (const g of list) {
    console.log(`FAIL [${g.lv}] ${g.check} ${g.page} ${g.sel}${g.ctx ? ` (in ${g.ctx})` : ""}`);
    for (const c of g.cfgs.slice(0, 3)) console.log(`       ${c}`);
    if (g.cfgs.length > 3) console.log(`       (+${g.cfgs.length - 3} more)`);
  }
  if (opts.json)
    writeFileSync(
      opts.json,
      JSON.stringify({ hits: failing, allowedCount: all.length - failing.length }, null, 1),
    );
  // Hits per allowlist entry, so a stale or too wide entry shows up in the log.
  allow.forEach((a, i) => {
    const n = all.filter((h) => matches(a, h)).length;
    console.log(`allowlist #${i + 1} ${a.check} ${a.context ?? a.selector ?? ""}: ${n} hit(s)`);
  });
  const counts = { blocker: 0, should: 0, nit: 0 };
  for (const g of list) counts[g.lv]++;
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(
    `${list.length} failing selector group(s) (blocker ${counts.blocker}, should ${counts.should}, nit ${counts.nit}), ` +
      `${all.length - failing.length} allowlisted hit(s), ${jobs.length} page runs, ${secs}s`,
  );
  process.exit(list.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
