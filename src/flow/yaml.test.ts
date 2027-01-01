import { describe, expect, it } from "vitest";
import { parseFlowYaml } from "./yaml.js";

const body = (header: string, ...lines: string[]): unknown =>
  (parseFlowYaml([`expr: ${header}`, ...lines, "next: 1", ""].join("\n")) as { expr: unknown })
    .expr;

describe("block scalars", () => {
  it("keeps comment, blank and document-marker lines as content", () => {
    expect(body("|", "  # not a comment", "", "  ---", "  ...", "  x = 1")).toBe(
      "# not a comment\n\n---\n...\nx = 1\n",
    );
  });

  it("keeps a leading comment line and applies each chomping mode", () => {
    expect(body("|-", "  # a", "", "")).toBe("# a");
    expect(body("|", "  # a", "", "")).toBe("# a\n");
    expect(body("|+", "  # a", "", "")).toBe("# a\n\n\n");
  });

  it("folds as YAML does", () => {
    expect(body(">", "  a", "  # b", "", "  c", "    d", "  e")).toBe("a # b\nc\n  d\ne\n");
  });

  it("ends at a comment to the left of the content", () => {
    expect(body("|", "    a", "  # outside")).toBe("a\n");
  });

  it("reads a block scalar under a sequence item", () => {
    const doc = parseFlowYaml("steps:\n  - expr: |\n      # kept\n      go()\n    id: a\n");
    expect(doc).toEqual({ steps: [{ expr: "# kept\ngo()\n", id: "a" }] });
    expect(parseFlowYaml("list:\n  - |\n    # kept\n")).toEqual({ list: ["# kept\n"] });
  });
});

describe("quotes inside plain scalars", () => {
  it.each([
    ["value: Reply to the user's thread", "Reply to the user's thread"],
    ["value: Reply to the user's thread # note", "Reply to the user's thread"],
    ['value: a 5" screen # note', 'a 5" screen'],
    ["value: Yes, 'quoted' [and { open", "Yes, 'quoted' [and { open"],
    ["value: 'a # b' # note", "a # b"],
  ])("reads %s", (line, value) => {
    expect(parseFlowYaml(line)).toEqual({ value });
  });

  it("handles them in mappings, sequences and flow collections", () => {
    expect(parseFlowYaml("- it's: here\n- 'x: y'\n")).toEqual([{ "it's": "here" }, "x: y"]);
    expect(parseFlowYaml('a: {b: it\'s, "c":"d # e"}\n')).toEqual({
      a: { b: "it's", c: "d # e" },
    });
    expect(parseFlowYaml("a: [user's,\n  'f # g']\n")).toEqual({ a: ["user's", "f # g"] });
  });

  it("still refuses an unclosed quoted string", () => {
    expect(() => parseFlowYaml("a: 'open")).toThrow("unclosed");
  });
});

describe("YAML DoS bounds", () => {
  it("parses large multi-line flow collections in linear time and enforces MAX_YAML_NODES", () => {
    const items = Array.from({ length: 5000 }, (_, i) => `${i},`).join("\n");
    const doc = parseFlowYaml(`nums: [\n${items}\n]\n`) as { nums: number[] };
    expect(doc.nums).toHaveLength(5000);

    const manyKeys = Array.from({ length: 10_005 }, (_, i) => `k${i}: 1`).join("\n");
    expect(() => parseFlowYaml(manyKeys)).toThrow("maximum node count");
  });
});
