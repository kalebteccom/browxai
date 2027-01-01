// Progressive enhancement for docs pages. Without JS the page reads the same.
// 1. Inline code marked by rehype-copyable-code copies on click, and on Enter or
//    Space when it is a tab stop (see FOCUS_LIMIT). The result shows in a ::after
//    over the chip (see brand-docs-parts.css), so nothing reflows.
// 2. A table that scrolls sideways becomes focusable, so a keyboard can scroll it.
//    A table of short cells wraps on phone widths instead: rehype-table-wrap
//    marks it at build time (see brand-docs.css), so nothing shifts after load.
// The work runs when the main thread is idle. The tool reference holds 15k nodes,
// and doing it before first input blocked the page for over a second.
const text =
  document.documentElement.lang === "es"
    ? {
        hint: "Haz clic para copiar",
        copyAria: "Copiar",
        copied: "Copiado",
        failed: "Error al copiar",
        failedHint: "Seleccionado. Pulsa Ctrl+C / Cmd+C",
        failedStatus: "No se pudo copiar. El texto quedó seleccionado. Pulsa Ctrl+C o Cmd+C.",
        table: "Tabla",
        of: "de",
      }
    : {
        hint: "Click to copy",
        copyAria: "Copy",
        copied: "Copied",
        failed: "Copy failed",
        failedHint: "Selected. Press Ctrl+C / Cmd+C",
        failedStatus: "Copy failed. The text is selected. Press Ctrl+C or Cmd+C.",
        table: "Table",
        of: "of",
      };

const live = document.createElement("div");
live.className = "sr-only";
live.setAttribute("role", "status");
document.body.append(live);

let active: HTMLElement | undefined;
let hintEl: HTMLElement | undefined;
let timer = 0;
let liveRaf = 0;
let detachFailed: (() => void) | undefined;

const clearActive = (clearLive = true) => {
  window.clearTimeout(timer);
  window.cancelAnimationFrame(liveRaf);
  liveRaf = 0;
  detachFailed?.();
  detachFailed = undefined;
  hintEl?.remove();
  hintEl = undefined;
  if (active) delete active.dataset.copyState;
  active = undefined;
  if (clearLive) live.textContent = "";
};

const flash = (el: HTMLElement, state: "copied" | "failed") => {
  clearActive(false);
  active = el;
  if (state === "copied") el.scrollLeft = 0;
  el.dataset.copyLabel = text[state];
  el.dataset.copyState = state;
  const nextLive =
    state === "copied" ? `${text.copied}: ${el.textContent?.trim()}` : text.failedStatus;
  if (live.textContent === nextLive) {
    live.textContent = "";
    liveRaf = window.requestAnimationFrame(() => {
      liveRaf = 0;
      if (active === el) live.textContent = nextLive;
    });
  } else {
    live.textContent = nextLive;
  }
  if (state === "copied") {
    timer = window.setTimeout(() => clearActive(true), 1600);
    return;
  }
  const hint = document.createElement("span");
  hint.className = "browx-copy-hint";
  hint.setAttribute("aria-hidden", "true");
  hint.textContent = text.failedHint;
  el.after(hint);
  hintEl = hint;
  const onCopy = () => clearActive(true);
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") clearActive(true);
  };
  const onBlur = () => clearActive(true);
  const onPointerDown = (e: PointerEvent) => {
    const target = e.target as Node;
    if (!el.contains(target) && !hint.contains(target)) clearActive(true);
  };
  document.addEventListener("copy", onCopy, true);
  document.addEventListener("keydown", onKey);
  el.addEventListener("blur", onBlur);
  document.addEventListener("pointerdown", onPointerDown, true);
  detachFailed = () => {
    document.removeEventListener("copy", onCopy, true);
    document.removeEventListener("keydown", onKey);
    el.removeEventListener("blur", onBlur);
    document.removeEventListener("pointerdown", onPointerDown, true);
  };
};

const copy = async (el: HTMLElement) => {
  try {
    await navigator.clipboard.writeText(el.textContent?.trim() ?? "");
    flash(el, "copied");
  } catch {
    const range = document.createRange();
    range.selectNodeContents(el);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    flash(el, "failed");
  }
};

// Only short codes inside running text are tab stops, and only on a page with
// few of them. A page past FOCUS_LIMIT (the tool reference) keeps click-to-copy
// without the tab stops, and keyboard users copy from the block buttons.
const FOCUS_LIMIT = 60;
const FOCUS_MAX_CHARS = 80;
const focusable = (el: HTMLElement) =>
  (el.textContent?.trim().length ?? 0) < FOCUS_MAX_CHARS && Boolean(el.closest("p, li, td, th"));

// Keep the active sidebar link visible without scrolling the page or fighting
// a user who has already scrolled the sidebar.
const revealActiveNav = () => {
  const sidebar = document.querySelector<HTMLElement>("#starlight__sidebar");
  const currentNav = sidebar?.querySelector<HTMLElement>('a[aria-current="page"]');
  if (!sidebar || !currentNav) return;
  if (window.getComputedStyle(sidebar).visibility === "hidden" || sidebar.scrollTop > 0) return;
  const sbRect = sidebar.getBoundingClientRect();
  const navRect = currentNav.getBoundingClientRect();
  if (navRect.top < sbRect.top) {
    sidebar.scrollTop += navRect.top - sbRect.top;
  } else if (navRect.bottom > sbRect.bottom) {
    sidebar.scrollTop += navRect.bottom - sbRect.bottom;
  }
};

const enhance = () => {
  // A page-outline entry is cut to one line in CSS; the title keeps the full text.
  document.querySelectorAll<HTMLAnchorElement>(".right-sidebar starlight-toc a").forEach((a) => {
    a.title = a.textContent?.trim() ?? "";
  });

  const copyable = [...document.querySelectorAll<HTMLElement>("code.browx-copyable")];
  const tabStops = copyable.filter(focusable).length <= FOCUS_LIMIT;

  copyable.forEach((el) => {
    el.title = text.hint;
    if (tabStops && focusable(el)) {
      el.tabIndex = 0;
      el.setAttribute("role", "button");
      el.setAttribute("aria-label", `${text.copyAria}: ${el.textContent?.trim() ?? ""}`);
      el.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        void copy(el);
      });
    }
    el.addEventListener("click", () => {
      const picked = window.getSelection()?.toString().trim();
      if (!picked || picked === el.textContent?.trim()) void copy(el);
    });
  });

  // The accessible name of a scrollable table is its nearest preceding heading, so
  // a screen reader lists "Table: Environment variables" and not N identical stops.
  // A second table under the same heading gets "(2 of 2)" style numbering.
  // One pass in document order pairs each table with its nearest preceding heading.
  const tables: HTMLElement[] = [];
  const headingOf = new Map<HTMLElement, HTMLElement | undefined>();
  let lastHeading: HTMLElement | undefined;
  document
    .querySelectorAll<HTMLElement>(".sl-markdown-content :is(h1, h2, h3, h4, h5, h6, table)")
    .forEach((el) => {
      if (el.tagName === "TABLE") {
        tables.push(el);
        headingOf.set(el, lastHeading);
      } else lastHeading = el;
    });
  const labels = new Map<HTMLElement, string>();
  const byHeading = new Map<HTMLElement | undefined, HTMLElement[]>();
  for (const table of tables) {
    const h = headingOf.get(table);
    byHeading.set(h, [...(byHeading.get(h) ?? []), table]);
  }
  byHeading.forEach((group, h) => {
    const base = h?.textContent?.trim();
    group.forEach((table, i) => {
      if (!base) return labels.set(table, text.table);
      const n = group.length > 1 ? ` (${i + 1} ${text.of} ${group.length})` : "";
      labels.set(table, `${text.table}: ${base}${n}`);
    });
  });

  tables.forEach((table) => {
    new ResizeObserver(() => {
      const scrolls = table.scrollWidth > table.clientWidth + 1;
      // No role override: the table keeps its table semantics.
      for (const [name, value] of [
        ["tabindex", "0"],
        ["aria-label", labels.get(table) ?? text.table],
      ]) {
        if (scrolls) table.setAttribute(name, value);
        else table.removeAttribute(name);
      }
    }).observe(table);
  });
};

revealActiveNav();

// Idle, with a timeout so a busy page still gets the enhancements. Safari has no
// requestIdleCallback.
if ("requestIdleCallback" in window) window.requestIdleCallback(enhance, { timeout: 2000 });
else window.setTimeout(enhance, 200);
