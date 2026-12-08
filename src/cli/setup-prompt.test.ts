import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { createTranslator } from "../i18n/translate.js";
import {
  createReadlinePrompter,
  parseChoiceInput,
  parseMultiSelectInput,
  parseRetryOrSkipInput,
  parseYesNoInput,
} from "./setup-prompt.js";

describe("prompt parsers", () => {
  it("parses yes/no in English and Spanish with defaults, back, and leave", () => {
    expect(parseYesNoInput("", true, true, "y", "n")).toEqual({ kind: "value", value: true });
    expect(parseYesNoInput("", false, true, "y", "n")).toEqual({ kind: "value", value: false });
    expect(parseYesNoInput("s", false, true, "s", "n")).toEqual({ kind: "value", value: true });
    expect(parseYesNoInput("sí", false, true, "s", "n")).toEqual({ kind: "value", value: true });
    expect(parseYesNoInput("n", true, true, "y", "n")).toEqual({ kind: "value", value: false });
    expect(parseYesNoInput("b", true, true, "y", "n")).toEqual({ kind: "back" });
    expect(parseYesNoInput("b", true, false, "y", "n")).toBeNull();
    expect(parseYesNoInput("q", true, false, "y", "n")).toEqual({ kind: "leave" });
    expect(parseYesNoInput("maybe", true, true, "y", "n")).toBeNull();
  });

  it("parses single choices", () => {
    expect(parseChoiceInput("", 2, 1, false)).toEqual({ kind: "value", value: 1 });
    expect(parseChoiceInput("1", 2, 1, false)).toEqual({ kind: "value", value: 0 });
    expect(parseChoiceInput("2", 2, 0, true)).toEqual({ kind: "value", value: 1 });
    expect(parseChoiceInput("3", 2, 0, true)).toBeNull();
    expect(parseChoiceInput("b", 2, 0, true)).toEqual({ kind: "back" });
    expect(parseChoiceInput("q", 2, 0, false)).toEqual({ kind: "leave" });
  });

  it("parses multi-select indices, none/0, defaults, back, and leave", () => {
    expect(parseMultiSelectInput("", 3, [0, 2], true)).toEqual({ kind: "value", value: [0, 2] });
    expect(parseMultiSelectInput("1 3 1", 3, [], true)).toEqual({ kind: "value", value: [0, 2] });
    expect(parseMultiSelectInput("2,3", 3, [], true)).toEqual({ kind: "value", value: [1, 2] });
    expect(parseMultiSelectInput("0", 3, [0], true)).toEqual({ kind: "value", value: [] });
    expect(parseMultiSelectInput("none", 3, [0], true)).toEqual({ kind: "value", value: [] });
    expect(parseMultiSelectInput("4", 3, [], true)).toBeNull();
    expect(parseMultiSelectInput("b", 3, [], true)).toEqual({ kind: "back" });
    expect(parseMultiSelectInput("q", 3, [], false)).toEqual({ kind: "leave" });
  });

  it("parses retry-or-skip inputs", () => {
    expect(parseRetryOrSkipInput("", true)).toEqual({ kind: "value", value: "retry" });
    expect(parseRetryOrSkipInput("s", true)).toEqual({ kind: "value", value: "skip" });
    expect(parseRetryOrSkipInput("b", true)).toEqual({ kind: "back" });
    expect(parseRetryOrSkipInput("b", false)).toBeNull();
    expect(parseRetryOrSkipInput("q", false)).toEqual({ kind: "leave" });
    expect(parseRetryOrSkipInput("x", true)).toBeNull();
  });
});

describe("createReadlinePrompter", () => {
  it("reads answers from a stream and treats EOF as leave", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const prompter = createReadlinePrompter({
      input,
      output,
      i18n: createTranslator("es"),
    });

    const p1 = prompter.yesNo("Confirmar?", false, true);
    input.write("s\n");
    await expect(p1).resolves.toEqual({ kind: "value", value: true });

    const p2 = prompter.choose("Elige", ["A", "B"], 0, true);
    input.end();
    await expect(p2).resolves.toEqual({ kind: "leave" });
  });
});
