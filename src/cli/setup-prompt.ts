// Terminal prompts for `browxai setup` built on `node:readline/promises`
// (RFC 0024 section 4, Q5: zero external prompt dependencies).
//
// Every prompt honours Enter for the default, `b` to go back (when allowed),
// and `q` or Ctrl+C / EOF to leave cleanly without crashing.

import { createInterface } from "node:readline/promises";
import type { Translator } from "../i18n/translate.js";

export type PromptAction<T> =
  | { readonly kind: "value"; readonly value: T }
  | { readonly kind: "back" }
  | { readonly kind: "leave" };

export interface SetupPrompter {
  yesNo(question: string, defaultYes: boolean, canBack: boolean): Promise<PromptAction<boolean>>;
  choose(
    question: string,
    options: readonly string[],
    defaultIndex: number,
    canBack: boolean,
  ): Promise<PromptAction<number>>;
  multiSelect(
    question: string,
    labels: readonly string[],
    defaultIndices: readonly number[],
    canBack: boolean,
  ): Promise<PromptAction<number[]>>;
  retryOrSkip(question: string, canBack: boolean): Promise<PromptAction<"retry" | "skip">>;
}

/** Pure line parser for yes/no prompts (English and Spanish). */
export function parseYesNoInput(
  raw: string,
  defaultYes: boolean,
  canBack: boolean,
  yesLetter: string,
  noLetter: string,
): PromptAction<boolean> | null {
  const s = raw.trim().toLowerCase();
  if (s === "") return { kind: "value", value: defaultYes };
  if (s === "q" || s === "quit") return { kind: "leave" };
  if (canBack && (s === "b" || s === "back")) return { kind: "back" };
  const yes = yesLetter.toLowerCase();
  const no = noLetter.toLowerCase();
  if (s === "y" || s === "yes" || s === yes || s === "si" || s === "sí") {
    return { kind: "value", value: true };
  }
  if (s === "n" || s === "no" || s === no) {
    return { kind: "value", value: false };
  }
  return null;
}

/** Pure line parser for numbered single-choice prompts (1-based). */
export function parseChoiceInput(
  raw: string,
  count: number,
  defaultIndex: number,
  canBack: boolean,
): PromptAction<number> | null {
  const s = raw.trim().toLowerCase();
  if (s === "") return { kind: "value", value: defaultIndex };
  if (s === "q" || s === "quit") return { kind: "leave" };
  if (canBack && (s === "b" || s === "back")) return { kind: "back" };
  if (/^\d+$/.test(s)) {
    const idx = Number(s) - 1;
    if (idx >= 0 && idx < count) return { kind: "value", value: idx };
  }
  return null;
}

/** Pure line parser for numbered multi-select prompts (`1 2`, `1,2`, `0`/`none`, or Enter). */
export function parseMultiSelectInput(
  raw: string,
  count: number,
  defaultIndices: readonly number[],
  canBack: boolean,
): PromptAction<number[]> | null {
  const s = raw.trim().toLowerCase();
  if (s === "") return { kind: "value", value: [...defaultIndices] };
  if (s === "q" || s === "quit") return { kind: "leave" };
  if (canBack && (s === "b" || s === "back")) return { kind: "back" };
  if (s === "0" || s === "none") return { kind: "value", value: [] };
  const tokens = s.split(/[\s,]+/).filter(Boolean);
  const out: number[] = [];
  for (const tok of tokens) {
    if (!/^\d+$/.test(tok)) return null;
    const idx = Number(tok) - 1;
    if (idx < 0 || idx >= count) return null;
    if (!out.includes(idx)) out.push(idx);
  }
  return { kind: "value", value: out };
}

/** Pure line parser for retry-or-skip prompts (Enter = retry, `s` = skip, `b` = back, `q` = leave). */
export function parseRetryOrSkipInput(
  raw: string,
  canBack: boolean,
): PromptAction<"retry" | "skip"> | null {
  const s = raw.trim().toLowerCase();
  if (s === "") return { kind: "value", value: "retry" };
  if (s === "q" || s === "quit") return { kind: "leave" };
  if (canBack && (s === "b" || s === "back")) return { kind: "back" };
  if (s === "s" || s === "skip") return { kind: "value", value: "skip" };
  return null;
}

export interface ReadlinePrompterOptions {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
  readonly i18n: Translator;
}

/** Read one line via `node:readline/promises`, treating Ctrl+C and EOF as `null` (leave). */
async function askLine(
  input: NodeJS.ReadableStream,
  output: NodeJS.WritableStream,
  prompt: string,
): Promise<string | null> {
  const rl = createInterface({ input, output });
  const ac = new AbortController();
  const onSigInt = (): void => {
    output.write("\n");
    ac.abort();
  };
  const onClose = (): void => {
    ac.abort();
  };
  rl.once("SIGINT", onSigInt);
  rl.once("close", onClose);
  try {
    return await rl.question(prompt, { signal: ac.signal });
  } catch {
    return null;
  } finally {
    rl.removeListener("SIGINT", onSigInt);
    rl.removeListener("close", onClose);
    rl.close();
  }
}

/** Create a terminal prompter backed by `node:readline/promises`. */
export function createReadlinePrompter(opts: ReadlinePrompterOptions): SetupPrompter {
  const { input, output, i18n } = opts;
  const yesLetter = i18n.t("prompt.yes-letter");
  const noLetter = i18n.t("prompt.no-letter");

  return {
    async yesNo(question, defaultYes, canBack) {
      const hint = i18n.t(defaultYes ? "prompt.yes-no.default-yes" : "prompt.yes-no.default-no");
      for (;;) {
        const line = await askLine(input, output, `      ${question} ${hint} `);
        if (line === null) return { kind: "leave" };
        const parsed = parseYesNoInput(line, defaultYes, canBack, yesLetter, noLetter);
        if (parsed !== null) return parsed;
      }
    },

    async choose(question, options, defaultIndex, canBack) {
      output.write(`      ${question}\n`);
      options.forEach((label, idx) => {
        const mark = idx === defaultIndex ? "*" : " ";
        output.write(`      ${mark} ${idx + 1}. ${label}\n`);
      });
      for (;;) {
        const line = await askLine(input, output, `      [${defaultIndex + 1}] `);
        if (line === null) return { kind: "leave" };
        const parsed = parseChoiceInput(line, options.length, defaultIndex, canBack);
        if (parsed !== null) return parsed;
      }
    },

    async multiSelect(question, labels, defaultIndices, canBack) {
      labels.forEach((label, idx) => {
        const mark = defaultIndices.includes(idx) ? "*" : " ";
        output.write(`      ${mark} ${idx + 1}. ${label}\n`);
      });
      const defLabel = defaultIndices.map((i) => i + 1).join(" ") || "0";
      for (;;) {
        const line = await askLine(input, output, `      ${question} [${defLabel}] `);
        if (line === null) return { kind: "leave" };
        const parsed = parseMultiSelectInput(line, labels.length, defaultIndices, canBack);
        if (parsed !== null) return parsed;
      }
    },

    async retryOrSkip(question, canBack) {
      for (;;) {
        const line = await askLine(input, output, `      ${question} `);
        if (line === null) return { kind: "leave" };
        const parsed = parseRetryOrSkipInput(line, canBack);
        if (parsed !== null) return parsed;
      }
    },
  };
}
