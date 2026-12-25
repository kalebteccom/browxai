import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

type Rules = Record<string, Record<string, string>>;

/** `[[headers]]` blocks of netlify.toml: for = "...", then `Key = "value"` lines. */
function fromToml(text: string): Rules {
  const rules: Rules = {};
  let current: string | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const path = /^for\s*=\s*"([^"]+)"/.exec(line);
    if (path) {
      current = path[1]!;
      rules[current] = {};
      continue;
    }
    const kv = /^([A-Za-z][A-Za-z-]*)\s*=\s*"([^"]*)"$/.exec(line);
    if (kv && current && !line.startsWith("for")) rules[current]![kv[1]!] = kv[2]!;
  }
  return rules;
}

/** Netlify `_headers`: a path line, then indented `Key: value` lines. */
function fromHeadersFile(text: string): Rules {
  const rules: Rules = {};
  let current: string | null = null;
  for (const raw of text.split("\n")) {
    if (!raw.trim() || raw.trim().startsWith("#")) continue;
    if (!/^\s/.test(raw)) {
      current = raw.trim();
      rules[current] = {};
      continue;
    }
    const kv = /^([A-Za-z][A-Za-z-]*):\s*(.+)$/.exec(raw.trim());
    if (kv && current) rules[current]![kv[1]!] = kv[2]!.trim();
  }
  return rules;
}

/** Parse a Content-Security-Policy header into directive -> token list. */
function parseCsp(value: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const raw of value.split(";")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const [name, ...tokens] = trimmed.split(/\s+/);
    if (name) directives.set(name.toLowerCase(), tokens);
  }
  return directives;
}

describe("docs site headers", () => {
  const toml = fromToml(readFileSync(join(root, "netlify.toml"), "utf8"));
  const file = fromHeadersFile(readFileSync(join(root, "website/public/_headers"), "utf8"));

  it("website/public/_headers carries the same rules as netlify.toml", () => {
    expect(Object.keys(toml).length).toBeGreaterThan(0);
    expect(file).toEqual(toml);
  });

  it("enforces Content-Security-Policy on /* in both files", () => {
    const tomlCsp = toml["/*"]?.["Content-Security-Policy"]?.trim() ?? "";
    const fileCsp = file["/*"]?.["Content-Security-Policy"]?.trim() ?? "";
    expect(tomlCsp.length).toBeGreaterThan(0);
    expect(fileCsp).toBe(tomlCsp);

    const csp = parseCsp(tomlCsp);
    expect(csp.get("default-src")).toEqual(["'self'"]);
    expect(csp.get("frame-ancestors")).toEqual(["'none'"]);
    expect(csp.get("object-src")).toEqual(["'none'"]);
    expect(csp.get("frame-src")).toEqual(["'none'"]);
    expect(csp.get("base-uri")).toEqual(["'self'"]);
    expect(csp.get("form-action")).toEqual(["'self'"]);
    expect(csp.get("connect-src")).toEqual(["'self'"]);
    expect(csp.get("worker-src")).toEqual(["'self'"]);
    expect(csp.has("upgrade-insecure-requests")).toBe(true);

    const scriptSrc = csp.get("script-src") ?? [];
    expect(scriptSrc).toContain("'self'");
    expect(scriptSrc).toContain("'wasm-unsafe-eval'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(scriptSrc).not.toContain("*");
  });

  it("enforces Strict-Transport-Security on /* in both files without preload", () => {
    const tomlHsts = toml["/*"]?.["Strict-Transport-Security"]?.trim() ?? "";
    const fileHsts = file["/*"]?.["Strict-Transport-Security"]?.trim() ?? "";
    expect(tomlHsts.length).toBeGreaterThan(0);
    expect(fileHsts).toBe(tomlHsts);

    const parts = tomlHsts.split(";").map((part) => part.trim());
    const maxAgePart = parts.find((part) => /^max-age=\d+$/i.test(part));
    expect(maxAgePart).toBeDefined();
    const maxAge = Number(maxAgePart?.split("=")[1]);
    expect(maxAge).toBeGreaterThanOrEqual(31536000);
    expect(parts.some((part) => part.toLowerCase() === "includesubdomains")).toBe(true);
    expect(parts.some((part) => part.toLowerCase() === "preload")).toBe(false);
  });
});
