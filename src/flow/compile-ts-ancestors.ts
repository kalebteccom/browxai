// Emitters for the parts of an assert that describe an action: whether the
// owning control changed, and the text of the row the target sits in. The page
// walk matches the action probe `browxai run` reads them from.

import type { NormalizedFlowDocument } from "./schema.js";

/** True when any assert reads `ownerControl.changed` or `container`. */
export function flowReadsActionState(flow: NormalizedFlowDocument): boolean {
  return flow.steps.some((step) => {
    if (!("expect" in step) || step.expect === undefined) return false;
    const { controlChanged, containerTextIncludes, predicate } = step.expect;
    if (controlChanged !== undefined || containerTextIncludes !== undefined) return true;
    return /element\.(ownerControl\.changed|container)/.test(JSON.stringify(predicate ?? null));
  });
}

export function emitActionStateHelpers(): string[] {
  return [
    "interface FlowPriorAction {",
    "  selector: string;",
    "  locator: Locator;",
    "  ownerText: string | undefined;",
    "}",
    "",
    "async function readFlowAncestors(locator: Locator): Promise<{ ownerText?: string; rowText?: string }> {",
    "  if ((await locator.count().catch(() => 0)) === 0) return {};",
    "  return locator",
    "    .first()",
    "    .evaluate((el) => {",
    "      const out: { ownerText?: string; rowText?: string } = {};",
    "      let cur = el.parentElement;",
    '      for (let i = 0; i < 6 && cur && cur.tagName !== "BODY" && cur.tagName !== "HTML"; i += 1) {',
    '        const role = cur.getAttribute("role") ?? "";',
    "        const data = cur.dataset;",
    '        const labelled = role !== "" || cur.getAttribute("aria-label") !== null;',
    '        const owner = ["combobox", "listbox", "radiogroup", "group", "menu", "tablist"].includes(role) ||',
    "          (labelled && !!(data.testid || data.test || data.cy || data.qa));",
    '        const text = (cur.innerText || "").trim();',
    "        if (owner && out.ownerText === undefined && text) out.ownerText = text.slice(0, 200);",
    '        const row = ["row", "listitem", "article"].includes(role) || ["TR", "LI"].includes(cur.tagName);',
    '        if (row && out.rowText === undefined) out.rowText = text.replace(/\\s+/g, " ").slice(0, 200);',
    "        cur = cur.parentElement;",
    "      }",
    "      return out;",
    "    }, undefined, { timeout: 1500 })",
    "    .catch(() => ({}));",
    "}",
    "",
  ];
}
