// Guards every .woodpecker/*.yml workflow so every step `commands` entry parses
// as a YAML string rather than an accidental mapping, sequence, boolean, number
// or null (for example an unquoted shell command containing ": ").

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const WOODPECKER_DIR = join(ROOT, ".woodpecker");

const YAML_NON_STRING_PLAIN =
  /^(?:null|~|true|false|\.nan|[+-]?\.inf|[+-]?(?:0|[1-9][0-9_]*)|0x[0-9a-f_]+|0o[0-7_]+|[+-]?(?:[0-9][0-9_]*\.[0-9_]*|\.[0-9][0-9_]*)(?:e[+-]?[0-9_]+)?|[+-]?[0-9][0-9_]*e[+-]?[0-9_]+)$/i;

const BLOCK_SCALAR_HEAD = /^[|>][1-9]?[+-]?(?:\s+#.*)?$/;
const ANCHOR_PREFIX = /^&([A-Za-z0-9_-]+)(?:\s+(.*))?$/;
const ALIAS_TOKEN = /^\*([A-Za-z0-9_-]+)(?:\s+#.*)?$/;

export interface CommandIssue {
  file: string;
  step: string;
  index: number;
  line: number;
  reason: string;
}

function leadingSpaces(line: string): number {
  let i = 0;
  while (i < line.length && line[i] === " ") i += 1;
  return i;
}

function stripInlineComment(text: string): string {
  const idx = text.search(/\s+#/);
  return (idx >= 0 ? text.slice(0, idx) : text).trimEnd();
}

function hasPlainMappingColon(text: string): boolean {
  const code = stripInlineComment(text);
  return /:(?:\s|$)/.test(code);
}

/** Consume a single- or double-quoted YAML scalar starting at `lines[start]`. */
function consumeQuotedScalar(
  lines: readonly string[],
  start: number,
  initial: string,
  quote: "'" | '"',
): { ok: true; nextIndex: number } | { ok: false; nextIndex: number; reason: string } {
  let idx = start;
  let rest = initial.slice(1);
  while (idx < lines.length) {
    let i = 0;
    while (i < rest.length) {
      const ch = rest[i];
      if (quote === "'" && ch === "'") {
        if (rest[i + 1] === "'") {
          i += 2;
          continue;
        }
        const tail = rest.slice(i + 1).trim();
        if (tail === "" || tail.startsWith("#")) return { ok: true, nextIndex: idx + 1 };
        return {
          ok: false,
          nextIndex: idx + 1,
          reason: `unexpected trailing tokens after closing quote ("${tail}")`,
        };
      }
      if (quote === '"') {
        if (ch === "\\") {
          i += 2;
          continue;
        }
        if (ch === '"') {
          const tail = rest.slice(i + 1).trim();
          if (tail === "" || tail.startsWith("#")) return { ok: true, nextIndex: idx + 1 };
          return {
            ok: false,
            nextIndex: idx + 1,
            reason: `unexpected trailing tokens after closing quote ("${tail}")`,
          };
        }
      }
      i += 1;
    }
    idx += 1;
    if (idx < lines.length) rest = lines[idx]!;
  }
  return { ok: false, nextIndex: idx, reason: `unterminated ${quote} quoted scalar` };
}

function skipIndentedBlock(lines: readonly string[], start: number, minIndent: number): number {
  let i = start;
  while (i < lines.length) {
    const raw = lines[i]!;
    if (raw.trim() === "") {
      i += 1;
      continue;
    }
    if (leadingSpaces(raw) <= minIndent) break;
    i += 1;
  }
  return i;
}

function validatePlainItem(
  lines: readonly string[],
  start: number,
  itemIndent: number,
  value: string,
): { ok: true; nextIndex: number } | { ok: false; nextIndex: number; reason: string } {
  const first = stripInlineComment(value);
  if (first.startsWith("{") || first.startsWith("[")) {
    return {
      ok: false,
      nextIndex: start + 1,
      reason: "flow collection ({...} or [...]) is not a string",
    };
  }
  if (/^[-?]\s/.test(first) || first === "-" || first === "?") {
    return {
      ok: false,
      nextIndex: skipIndentedBlock(lines, start + 1, itemIndent),
      reason: "nested sequence or complex key is not a string",
    };
  }
  if (first.startsWith("!") || first.startsWith("@") || first.startsWith("`")) {
    return {
      ok: false,
      nextIndex: start + 1,
      reason: `invalid plain scalar indicator ("${first.slice(0, 12)}")`,
    };
  }
  if (hasPlainMappingColon(value)) {
    return {
      ok: false,
      nextIndex: skipIndentedBlock(lines, start + 1, itemIndent),
      reason: 'unquoted ": " or trailing ":" parses as a YAML mapping instead of a string',
    };
  }

  let next = start + 1;
  let joined = first;
  while (next < lines.length) {
    const raw = lines[next]!;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      next += 1;
      continue;
    }
    if (leadingSpaces(raw) <= itemIndent) break;
    if (hasPlainMappingColon(trimmed) || /^-\s/.test(trimmed)) {
      return {
        ok: false,
        nextIndex: skipIndentedBlock(lines, next + 1, itemIndent),
        reason:
          "indented continuation line parses as a YAML mapping or sequence instead of a string",
      };
    }
    joined = `${joined} ${stripInlineComment(trimmed)}`;
    next += 1;
  }

  if (YAML_NON_STRING_PLAIN.test(joined)) {
    return {
      ok: false,
      nextIndex: next,
      reason: `unquoted scalar "${joined}" parses as a non-string YAML literal`,
    };
  }
  return { ok: true, nextIndex: next };
}

/**
 * Inspect all `steps:` blocks in a Woodpecker YAML file and report any
 * `commands:` entry that would not parse as a YAML string.
 */
export function findNonStringCommands(
  file: string,
  source: string,
): { stepCount: number; commandCount: number; issues: CommandIssue[] } {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const issues: CommandIssue[] = [];
  const stringAnchors = new Set<string>();
  let stepCount = 0;
  let commandCount = 0;

  let inSteps = false;
  let stepIndent = -1;
  let currentStep = "";

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i]!;
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed.startsWith("#")) {
      i += 1;
      continue;
    }
    const indent = leadingSpaces(raw);

    if (indent === 0) {
      inSteps = trimmed === "steps:";
      stepIndent = -1;
      currentStep = "";
      i += 1;
      continue;
    }

    if (!inSteps) {
      i += 1;
      continue;
    }

    if (stepIndent === -1 && /^-(?:\s|$)/.test(trimmed)) {
      stepIndent = indent;
    }

    if (indent === stepIndent && /^-(?:\s|$)/.test(trimmed)) {
      stepCount += 1;
      const inlineName = /^-\s+name:\s*(.+)$/.exec(trimmed);
      currentStep = inlineName
        ? stripInlineComment(inlineName[1]!).replace(/^['"]|['"]$/g, "")
        : `step #${stepCount}`;
      i += 1;
      continue;
    }

    if (stepIndent >= 0 && indent > stepIndent) {
      const nameMatch = /^name:\s*(.+)$/.exec(trimmed);
      if (nameMatch && indent === stepIndent + 2) {
        currentStep = stripInlineComment(nameMatch[1]!).replace(/^['"]|['"]$/g, "");
        i += 1;
        continue;
      }

      if (/^commands:/.test(trimmed) && indent === stepIndent + 2) {
        const afterKey = stripInlineComment(trimmed.slice("commands:".length).trim());
        const cmdIndent = indent;
        if (afterKey !== "") {
          issues.push({
            file,
            step: currentStep,
            index: 0,
            line: i + 1,
            reason: `expected a block sequence under commands:, found "${afterKey}"`,
          });
          i += 1;
          continue;
        }
        i += 1;
        let cmdIdx = 0;
        let listIndent = -1;

        while (i < lines.length) {
          const cRaw = lines[i]!;
          const cTrimmed = cRaw.trim();
          if (cTrimmed === "" || cTrimmed.startsWith("#")) {
            i += 1;
            continue;
          }
          const cIndent = leadingSpaces(cRaw);
          if (cIndent < cmdIndent || (cIndent === cmdIndent && !/^-(?:\s|$)/.test(cTrimmed))) {
            break;
          }
          if (listIndent === -1) {
            if (!/^-(?:\s|$)/.test(cTrimmed)) {
              issues.push({
                file,
                step: currentStep,
                index: cmdIdx,
                line: i + 1,
                reason: "commands: must be a YAML sequence of strings",
              });
              i = skipIndentedBlock(lines, i + 1, cmdIndent);
              break;
            }
            listIndent = cIndent;
          }
          if (cIndent !== listIndent || !/^-(?:\s|$)/.test(cTrimmed)) {
            break;
          }

          const lineNo = i + 1;
          commandCount += 1;
          let value = cTrimmed.slice(1).trimStart();
          let anchor: string | undefined;
          const anchorMatch = ANCHOR_PREFIX.exec(value);
          if (anchorMatch) {
            anchor = anchorMatch[1];
            value = (anchorMatch[2] ?? "").trimStart();
          }

          const aliasMatch = ALIAS_TOKEN.exec(value);
          if (aliasMatch) {
            const target = aliasMatch[1]!;
            if (!stringAnchors.has(target)) {
              issues.push({
                file,
                step: currentStep,
                index: cmdIdx,
                line: lineNo,
                reason: `alias "*${target}" does not reference a string anchor`,
              });
            }
            i += 1;
          } else if (BLOCK_SCALAR_HEAD.test(value)) {
            if (anchor) stringAnchors.add(anchor);
            i = skipIndentedBlock(lines, i + 1, listIndent);
          } else if (value.startsWith("'") || value.startsWith('"')) {
            const res = consumeQuotedScalar(lines, i, value, value[0] as "'" | '"');
            if (!res.ok) {
              issues.push({
                file,
                step: currentStep,
                index: cmdIdx,
                line: lineNo,
                reason: res.reason,
              });
            } else if (anchor) {
              stringAnchors.add(anchor);
            }
            i = res.nextIndex;
          } else if (value === "" || value.startsWith("#")) {
            issues.push({
              file,
              step: currentStep,
              index: cmdIdx,
              line: lineNo,
              reason: "empty or nested block sequence item is not a string",
            });
            i = skipIndentedBlock(lines, i + 1, listIndent);
          } else {
            const res = validatePlainItem(lines, i, listIndent, value);
            if (!res.ok) {
              issues.push({
                file,
                step: currentStep,
                index: cmdIdx,
                line: lineNo,
                reason: res.reason,
              });
            } else if (anchor) {
              stringAnchors.add(anchor);
            }
            i = res.nextIndex;
          }
          cmdIdx += 1;
        }
        continue;
      }
    }

    i += 1;
  }

  return { stepCount, commandCount, issues };
}

describe(".woodpecker/*.yml command entries", () => {
  it("parses every step commands entry as a YAML string across all workflows", () => {
    const files = readdirSync(WOODPECKER_DIR)
      .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
      .sort();
    expect(files.length).toBeGreaterThan(0);

    const allIssues: string[] = [];
    for (const name of files) {
      const rel = `.woodpecker/${name}`;
      const content = readFileSync(join(WOODPECKER_DIR, name), "utf8");
      const result = findNonStringCommands(rel, content);
      expect(result.stepCount, `${rel} must define at least one step`).toBeGreaterThan(0);
      expect(result.commandCount, `${rel} must define at least one command`).toBeGreaterThan(0);
      for (const issue of result.issues) {
        allIssues.push(
          `${issue.file} step "${issue.step}" command #${issue.index} (line ${issue.line}): ${issue.reason}`,
        );
      }
    }
    expect(allIssues).toEqual([]);
  });

  it("flags unquoted ': ' mappings, booleans, numbers, flow collections, and bad aliases", () => {
    const bad = [
      "steps:",
      "  - name: helper-build",
      "    commands:",
      '      - if [ -f .ci-skip-desktop ]; then echo "ci-affected: skip desktop"; exit 0; fi',
      "      - key: value",
      '      - "quoted-key": value',
      "      - true",
      "      - 42",
      "      - { a: 1 }",
      "      - [echo, hi]",
      "      -",
      "      - *missing-anchor",
    ].join("\n");

    const { issues } = findNonStringCommands(".woodpecker/sample.yml", bad);
    expect(issues).toHaveLength(9);
    expect(issues.every((i) => i.file === ".woodpecker/sample.yml")).toBe(true);
    expect(issues.every((i) => i.step === "helper-build")).toBe(true);
    expect(issues[0]?.reason).toContain('": "');
  });

  it("accepts quoted strings with ': ', URLs, block scalars, and string anchors", () => {
    const good = [
      "steps:",
      "  - name: ok-step",
      "    commands:",
      `      - 'if [ -f .ci-skip-desktop ]; then echo "ci-affected: skip desktop"; exit 0; fi'`,
      '      - "echo \\"a: b\\""',
      "      - curl --silent http://127.0.0.1:4411/ # note: trailing comment",
      "      - &shared |",
      "        echo 'multi: line'",
      "      - >-",
      "        bash scripts/gate-slot.sh",
      '        "echo ok"',
      "      - *shared",
    ].join("\n");

    const { stepCount, commandCount, issues } = findNonStringCommands(".woodpecker/good.yml", good);
    expect(stepCount).toBe(1);
    expect(commandCount).toBe(6);
    expect(issues).toEqual([]);
  });
});
