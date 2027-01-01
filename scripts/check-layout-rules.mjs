/* global document, window, getComputedStyle, requestAnimationFrame, NodeFilter, CSS -- these run inside page.evaluate, in the browser. */
// Page-side layout audit rules for scripts/check-layout.mjs.
// Serialised directly into the browser via page.evaluate, so audit() must not
// close over outer module scope.

export async function audit({ theme, phone, scenario, tapMin, linkMin, tol }) {
  const de = document.documentElement;
  de.dataset.theme = theme;
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const out = [];
  const cw = de.clientWidth;
  const ch = de.clientHeight;
  const n1 = (x) => Math.round(x * 10) / 10;

  const sel = (el) => {
    const parts = [];
    let n = el;
    for (let i = 0; n && n.nodeType === 1 && i < 4 && n !== document.body; i++) {
      let s = n.localName;
      if (n.id) {
        parts.unshift(`${s}#${CSS.escape(n.id)}`);
        break;
      }
      const cls = [...n.classList].filter((c) => !/^astro-|^sl-/.test(c)).slice(0, 2);
      if (cls.length) s += "." + cls.join(".");
      parts.unshift(s);
      n = n.parentElement;
    }
    return parts.join(" > ");
  };
  // The component an element lives in (the selector is cut to four levels, which hides it).
  const ctxOf = (el) => {
    const c = el.closest(
      "starlight-toc,mobile-starlight-toc,#starlight__sidebar,#starlight__search,site-search,header.header,footer,main",
    );
    return c ? `${c.localName}${c.id ? "#" + c.id : ""}` : "";
  };
  const snip = (el) => el.textContent.trim().replace(/\s+/g, " ").slice(0, 30);
  const add = (check, el, detail, extra) =>
    out.push({ check, sel: sel(el), ctx: ctxOf(el), detail, ...extra });
  const cs = (el) => getComputedStyle(el);
  const rect = (el) => el.getBoundingClientRect();
  const skipTag = /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT|LINK|META|OPTION|HEAD|TITLE)$/;

  const root = scenario === "search" ? document.querySelector("dialog[open]") : document.body;
  if (!root) {
    add("state", de, "search dialog did not open", { lv: "blocker" });
    return out;
  }
  const visible = (el) => {
    if (skipTag.test(el.tagName)) return false;
    const r = rect(el);
    if (r.width <= 1 || r.height <= 1) return false;
    return el.checkVisibility({ checkVisibilityCSS: true });
  };
  const all = [...root.querySelectorAll("*")].filter(
    (el) => visible(el) && (el.localName === "svg" || !el.closest("svg")),
  );
  const hasText = (el) =>
    [...el.childNodes].some((c) => c.nodeType === 3 && c.textContent.trim().length > 0);
  const labelText = (el) => {
    const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let t = "";
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const p = n.parentElement;
      if (!n.textContent.trim() || !p || p.closest("svg,.sr-only")) continue;
      if (rect(p).width > 1 && p.checkVisibility({ checkVisibilityCSS: true })) t += n.textContent;
    }
    return t.trim();
  };
  const clippedByAncestor = (el) => {
    for (let a = el.parentElement; a && a !== document.body && a !== de; a = a.parentElement) {
      if (cs(a).overflowX !== "visible" && cs(el).position !== "fixed") return true;
    }
    return false;
  };

  // ---- overflow: document scroll and elements past the viewport ----
  if (scenario === "page" || scenario === "nav") {
    if (de.scrollWidth > cw + tol)
      add("doc-scroll", de, `scrollWidth=${de.scrollWidth} clientWidth=${cw}`, { lv: "blocker" });
  }
  const off = new Set();
  for (const el of all) {
    if (el.closest(".sr-only,.sl-skip-link")) continue;
    if (clippedByAncestor(el)) continue;
    const r = rect(el);
    if (r.right > cw + tol || r.left < -tol) {
      if (off.has(el.parentElement)) {
        off.add(el);
        continue;
      }
      off.add(el);
      add("offscreen", el, `left=${n1(r.left)} right=${n1(r.right)} viewport=${cw}`, {
        lv: "blocker",
      });
    }
  }

  // ---- overflow: text spilling out of, or clipped by, its own box ----
  for (const el of all) {
    const s = cs(el);
    if (s.display === "inline") continue;
    const ox = el.scrollWidth - el.clientWidth;
    if (ox > tol && s.overflowX === "visible" && hasText(el)) {
      // Name the widest descendant that crosses the right edge, so the hit points at the content.
      const edge = rect(el).right;
      let wide = null;
      for (const k of el.querySelectorAll("*"))
        if (rect(k).right > edge + tol && (!wide || rect(k).right > rect(wide).right)) wide = k;
      const who = wide ? ` widest=${sel(wide)} "${snip(wide)}" right=${n1(rect(wide).right)}` : "";
      add(
        "text-overflow",
        el,
        `scrollWidth=${el.scrollWidth} clientWidth=${el.clientWidth} box.right=${n1(edge)}${who} text="${snip(el)}"`,
        { lv: "should" },
      );
    } else if (ox > tol && (s.overflowX === "hidden" || s.overflowX === "clip"))
      add(
        "clipped",
        el,
        `scrollWidth=${el.scrollWidth} clientWidth=${el.clientWidth} text="${snip(el)}"`,
        { lv: "should" },
      );
    const oy = el.scrollHeight - el.clientHeight;
    if (oy > tol && (s.overflowY === "hidden" || s.overflowY === "clip"))
      add("clipped", el, `scrollHeight=${el.scrollHeight} clientHeight=${el.clientHeight}`, {
        lv: "should",
      });
  }

  // ---- overflow: key elements covered at their corners ----
  const keySel =
    "header.header,.browx-btn,.browx-copy,h1,site-search button,starlight-menu-button button," +
    "starlight-theme-select select,.browx-card,.browx-snap,dialog[open] input,dialog[open] .dialog-frame";
  for (const el of root.querySelectorAll(keySel)) {
    if (!visible(el)) continue;
    const r = rect(el);
    if (r.left < 0 || r.top < 0 || r.right > cw || r.bottom > ch) continue;
    const rad = Math.min(parseFloat(cs(el).borderTopLeftRadius) || 0, r.width / 2, r.height / 2);
    const i = rad * 0.3 + 2;
    for (const [x, y] of [
      [r.left + i, r.top + i],
      [r.right - i, r.top + i],
      [r.left + i, r.bottom - i],
      [r.right - i, r.bottom - i],
    ]) {
      const top = document.elementFromPoint(x, y);
      // A control inside the same component (clear button in a search field) or the open nav overlay is not a defect.
      if (scenario === "nav" && el.matches("h1")) break;
      if (
        top &&
        !el.contains(top) &&
        !top.contains(el) &&
        top.closest("form") !== el.closest("form")
      ) {
        add("covered", el, `point=${n1(x)},${n1(y)} covered by ${sel(top)}`, { lv: "blocker" });
        break;
      }
    }
  }

  // ---- tap targets ----
  if (phone) {
    const interactive =
      'a[href],button,input:not([type="hidden"]),select,textarea,summary,[role="button"],[role="link"],[tabindex]:not([tabindex="-1"])';
    for (const el of all) {
      if (!el.matches(interactive) || el.closest(".sr-only,.sl-skip-link,.sl-anchor-link"))
        continue;
      const s = cs(el);
      let inlineInProse = false;
      if (s.display === "inline") {
        const own = el.textContent.trim().length;
        const par = el.parentElement ? el.parentElement.textContent.trim().length : 0;
        inlineInProse = par > own + 2;
        if (inlineInProse && el.localName === "a") continue; // link inside a sentence
      }
      const r = rect(el);
      // A text link (footer, facts row, table cell) is as wide as its words: 44 px tall, 24 px wide.
      const textLink = el.localName === "a" && !el.matches(".browx-btn") && labelText(el) !== "";
      const minW = textLink ? linkMin : tapMin;
      if (r.height < tapMin - tol || r.width < minW - tol)
        add(
          "tap-target",
          el,
          `w=${n1(r.width)} h=${n1(r.height)} min=${tapMin}x${minW} text="${snip(el)}"`,
          { lv: r.height < tapMin - tol && !inlineInProse ? "should" : "nit" },
        );
    }
  }

  // ---- decoration and motion on the site's own components ----
  // Vendor chrome (Starlight, Pagefind, code blocks) is out of scope; the logo
  // keeps its own colours, so anything named logo is skipped.
  const ownSel = '[class*="browx-"],.bx-step,.bx-hub,#starlight__sidebar a';
  const ownEls = [de, document.body, ...all.filter((el) => el.matches(ownSel))].filter(
    (el) => !el.closest('[class*="logo"],.site-title img'),
  );
  for (const el of ownEls) {
    for (const pseudo of [null, "::before", "::after"]) {
      const s = pseudo ? getComputedStyle(el, pseudo) : cs(el);
      if (pseudo && s.content === "none") continue;
      const where = pseudo ? `${sel(el)}${pseudo}` : sel(el);
      const bad = [];
      if (/gradient\(/.test(s.backgroundImage) || /gradient\(/.test(s.maskImage || ""))
        bad.push("gradient");
      if (s.backdropFilter && s.backdropFilter !== "none")
        bad.push(`backdrop-filter ${s.backdropFilter}`);
      if (/blur\(/.test(s.filter)) bad.push(`filter ${s.filter}`);
      // A 1px inset ring with no offset or blur is a flat edge, the same as a border.
      // Four lengths means one shadow, so a drop shadow listed beside it still counts.
      const flatEdge =
        s.boxShadow.endsWith(" 0px 0px 0px 1px inset") && s.boxShadow.match(/\dpx/g).length === 4;
      if (el.matches(ownSel) && s.boxShadow !== "none" && !flatEdge)
        bad.push(`box-shadow ${s.boxShadow}`);
      if (bad.length)
        out.push({ check: "decoration", sel: where, detail: bad.join("; "), lv: "should" });
      const props = s.transitionProperty.split(",").map((x) => x.trim());
      const durs = s.transitionDuration.split(",").map((x) => parseFloat(x));
      const layout = props.filter(
        (p, i) => durs[i % durs.length] > 0 && !["transform", "opacity", "none"].includes(p),
      );
      if (layout.length)
        out.push({
          check: "transition",
          sel: where,
          detail: `transition on ${layout.join(", ")}`,
          lv: "should",
        });
    }
  }
  // The hand-built controls reach 44 px at every viewport, not only on phones.
  if (!phone) {
    const controls =
      ".browx-btn,.browx-copy,.browx-sidebar-llms,.browx-credit a,.browx-facts a,.browx-topnav a,#starlight__sidebar .top-level a";
    for (const el of all) {
      if (!el.matches(controls)) continue;
      const r = rect(el);
      if (r.height < tapMin - tol)
        add("tap-target", el, `w=${n1(r.width)} h=${n1(r.height)} min=${tapMin}`, { lv: "should" });
    }
  }

  // ---- centering: icon in button ----
  const iconHosts =
    'button,[role="button"],a.browx-btn,.social-icons a,starlight-theme-select label,summary';
  for (const el of all) {
    if (!el.matches(iconHosts)) continue;
    const icons = [...el.querySelectorAll("svg,img")].filter(visible);
    if (!icons.length) continue;
    const pr = rect(el);
    const iconOnly = labelText(el) === "";
    for (const ic of icons) {
      const r = rect(ic);
      const dy = r.top + r.height / 2 - (pr.top + pr.height / 2);
      const dx = r.left + r.width / 2 - (pr.left + pr.width / 2);
      // The theme select pairs a start icon with an end caret, so only the vertical axis applies.
      const horizontal = iconOnly && !el.matches("starlight-theme-select label");
      if (Math.abs(dy) > tol || (horizontal && Math.abs(dx) > tol))
        add("center-icon", el, `icon=${sel(ic)} dy=${n1(dy)} dx=${n1(dx)} iconOnly=${iconOnly}`, {
          lv: "should",
        });
    }
  }

  // ---- centering: single-line flex rows with align-items:center ----
  for (const el of all) {
    const s = cs(el);
    if (!/flex/.test(s.display) || s.alignItems !== "center" || !s.flexDirection.startsWith("row"))
      continue;
    const kids = [...el.children].filter(
      (k) => visible(k) && cs(k).position !== "absolute" && cs(k).position !== "fixed",
    );
    if (kids.length < 2) continue;
    const rects = kids.map(rect);
    const tallest = Math.max(...rects.map((r) => r.height));
    const pr = rect(el);
    const bt = parseFloat(s.borderTopWidth);
    const pt = parseFloat(s.paddingTop);
    const ph = pr.height - pt - parseFloat(s.paddingBottom) - bt - parseFloat(s.borderBottomWidth);
    if (s.flexWrap !== "nowrap" && ph > tallest * 1.6) continue; // wrapped onto several lines
    // An item that sits wholly below another is on a second line: the row is not a single line.
    if (rects.some((a) => rects.some((b) => a.top >= b.bottom - tol))) continue;
    const pcy = pr.top + bt + pt + ph / 2;
    kids.forEach((k, idx) => {
      const as = cs(k).alignSelf;
      if (as !== "auto" && as !== "center") return;
      const dy = rects[idx].top + rects[idx].height / 2 - pcy;
      if (Math.abs(dy) > tol)
        add("center-row", k, `parent=${sel(el)} dy=${n1(dy)}`, { lv: "should" });
    });
  }

  // ---- centering: text-align:center blocks ----
  for (const el of all) {
    const s = cs(el);
    if (s.textAlign !== "center" || s.display === "inline" || !hasText(el)) continue;
    if ([...el.children].some((c) => !/^inline/.test(cs(c).display))) continue;
    const rg = document.createRange();
    rg.selectNodeContents(el);
    const rs = [...rg.getClientRects()].filter((q) => q.width > 0);
    if (!rs.length) continue;
    const ul = Math.min(...rs.map((q) => q.left));
    const ur = Math.max(...rs.map((q) => q.right));
    const r = rect(el);
    const cl = r.left + parseFloat(s.borderLeftWidth) + parseFloat(s.paddingLeft);
    const cr = r.right - parseFloat(s.borderRightWidth) - parseFloat(s.paddingRight);
    if (cr - cl < 5) continue;
    const d = (ul + ur) / 2 - (cl + cr) / 2;
    if (Math.abs(d) > tol)
      add("center-text", el, `dx=${n1(d)} text=${n1(ul)}..${n1(ur)} box=${n1(cl)}..${n1(cr)}`, {
        lv: "should",
      });
  }

  // ---- centering on the landing page (no sidebar) ----
  if (document.querySelector(".browx-hero") && scenario !== "search") {
    const boxes =
      ".browx-hero,.browx-diagram,.browx-section,.browx-shots,.browx-shot,.browx-facts,.browx-posture";
    for (const el of document.querySelectorAll(boxes)) {
      if (!visible(el)) continue;
      const r = rect(el);
      const l = r.left;
      const rt = cw - r.right;
      if (Math.abs(l - rt) > tol)
        add("center-box", el, `left=${n1(l)} right=${n1(rt)}`, { lv: "should" });
    }
  }

  // ---- equal insets: left and right padding of containers ----
  const padSel =
    ".header,.browx-credit,footer,.browx-card,.browx-snap,.content-panel,.sl-container,.pagination-links a,.browx-btn,.browx-copy,.browx-install,dialog .dialog-frame,.browx-posture-zone";
  for (const el of root.querySelectorAll(padSel)) {
    if (!visible(el)) continue;
    const s = cs(el);
    const pl = parseFloat(s.paddingLeft);
    const pr2 = parseFloat(s.paddingRight);
    if (Math.abs(pl - pr2) > tol)
      add("inset-pad", el, `padLeft=${n1(pl)} padRight=${n1(pr2)}`, { lv: "should" });
  }
  const header = document.querySelector("header.header");
  if (header && scenario !== "search") {
    const kids = [...header.children].filter(visible);
    if (kids.length) {
      const l = Math.min(...kids.map((k) => rect(k).left));
      const rt = cw - Math.max(...kids.map((k) => rect(k).right));
      if (Math.abs(l - rt) > tol)
        add("inset-gap", header, `left=${n1(l)} right=${n1(rt)}`, { lv: "should" });
    }
  }

  // ---- page-level: anchors under the sticky header, safe-area ----
  if (scenario === "page") {
    let topInset = 0;
    const edge = [];
    for (const el of document.body.querySelectorAll("*")) {
      const p = cs(el).position;
      if (p !== "fixed" && p !== "sticky") continue;
      if (!visible(el)) continue;
      const r = rect(el);
      if (r.width < cw * 0.5 || r.height > ch * 0.4) continue;
      if (r.top <= 1 && r.bottom > 0) topInset = Math.max(topInset, r.bottom);
      if (r.top <= 1 || r.bottom >= ch - 1) edge.push(el);
    }
    const heads = [...document.querySelectorAll("main h2[id],main h3[id]")];
    const pick = [heads[0], heads[Math.floor(heads.length / 2)], heads[heads.length - 1]].filter(
      (h, i, a) => h && a.indexOf(h) === i,
    );
    const prevBehavior = de.style.scrollBehavior;
    de.style.scrollBehavior = "auto";
    for (const h of pick) {
      h.scrollIntoView({ block: "start" });
      const t = rect(h).top;
      if (t < topInset - tol && window.scrollY + ch < de.scrollHeight - 2)
        add("anchor-covered", h, `headingTop=${n1(t)} stickyBottom=${n1(topInset)}`, {
          lv: "should",
        });
    }
    window.scrollTo(0, 0);
    de.style.scrollBehavior = prevBehavior;

    let usesEnv = false;
    for (const sh of document.styleSheets) {
      try {
        for (const rule of sh.cssRules)
          if (rule.cssText.includes("safe-area-inset")) usesEnv = true;
      } catch {
        // cross-origin sheet
      }
    }
    const cover = /viewport-fit=cover/.test(
      document.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "",
    );
    // Without viewport-fit=cover the browser insets the page itself, so env() is only needed with it.
    if (edge.length && cover && !usesEnv)
      add(
        "safe-area",
        edge[0],
        `${edge.length} fixed or sticky edge element(s), viewport-fit=cover, no env(safe-area-inset-*) in any stylesheet`,
        { lv: "should" },
      );
  }
  return out;
}
