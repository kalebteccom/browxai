#!/usr/bin/env node
// Lint-style gate for the blurrable-image pattern. Three checks, each opt-in
// by flag, exit 1 on any finding:
//
//   --src <dir>         every <img> and <BlurrableImage> in .html/.jsx/.tsx/.astro/.vue/.svelte/.md/.mdx
//                       states width and height (a spread counts, since the
//                       manifest entry carries both; markdown fences and inline
//                       code spans are skipped so examples do not trip the check)
//   --manifest <file>   the manifest matches the sources in --in <dir>: no
//   --in <dir>          missing, extra or changed source, no missing output file
//   --html <dir>        each built .html page keeps its inline placeholders
//   --route-budget <n>  under n bytes in total (default 1600) and each one
//                       under 400
//
//   node scripts/check-images.mjs --src src --manifest public/shots/manifest.json \
//     --in src/assets/shots --html dist

import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { stripCodeSpans } from "./lib/strip-code.mjs";

export const DEFAULT_ROUTE_BUDGET = 1600;
export const LQIP_MAX_BYTES = 400;

const MARKUP_EXTENSIONS = new Set([
  ".html",
  ".jsx",
  ".tsx",
  ".astro",
  ".vue",
  ".svelte",
  ".md",
  ".mdx",
]);
const MARKDOWN_EXTENSIONS = new Set([".md", ".mdx"]);
const SOURCE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".avif", ".tif", ".tiff"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".next", "dist", "build", "coverage"]);
const FENCE = /^\s*(```+|~~~+)/;

const walk = async (dir, accept, root = dir) => {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) files.push(...(await walk(full, accept, root)));
    } else if (accept(entry.name)) {
      files.push(path.relative(root, full).split(path.sep).join("/"));
    }
  }
  return files;
};

const lineOf = (text, index) => text.slice(0, index).split("\n").length;

// Strip fenced code blocks and inline code spans from markdown while keeping
// line count intact, so code examples such as `<img src>` are ignored without
// shifting reported line numbers.
const stripMarkdownCode = (text) => {
  let inFence = false;
  return text
    .split("\n")
    .map((line) => {
      if (FENCE.test(line)) {
        inFence = !inFence;
        return "";
      }
      if (inFence) return "";
      return stripCodeSpans(line, "");
    })
    .join("\n");
};

// Finds the end of a tag, skipping over quoted strings and JSX braces so a
// `>` inside an attribute value does not end it early.
const tagEnd = (text, start) => {
  let depth = 0;
  let quote = null;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else if (ch === ">" && depth === 0) return i;
  }
  return text.length;
};

const hasAttr = (tag, name) => new RegExp(`(^|[\\s{])${name}\\s*=`).test(tag);

/**
 * @param {string} text
 * @param {string} file
 * @returns {{ file: string, line: number, tag: string, missing: string[] }[]}
 */
export const findUnsizedImages = (text, file) => {
  const source = MARKDOWN_EXTENSIONS.has(path.extname(file)) ? stripMarkdownCode(text) : text;
  const findings = [];
  for (const match of source.matchAll(/<(img|BlurrableImage)(?=[\s/>])/g)) {
    const start = match.index ?? 0;
    const tag = source.slice(start, tagEnd(source, start) + 1);
    if (/\{\s*\.\.\./.test(tag)) continue;
    const missing = ["width", "height"].filter((name) => !hasAttr(tag, name));
    if (missing.length > 0)
      findings.push({ file, line: lineOf(source, start), tag: match[1] ?? "img", missing });
  }
  return findings;
};

/**
 * Bytes of inline placeholder in one HTML page: every data:image URL on an
 * element whose class names the placeholder.
 * @param {string} html
 * @returns {{ total: number, each: number[] }}
 */
export const measurePlaceholderWeight = (html) => {
  const each = [];
  for (const match of html.matchAll(/<img\b[^>]*>/g)) {
    const tag = match[0];
    if (!/class="[^"]*blurrable-image__placeholder/.test(tag)) continue;
    const src = /src="(data:image\/[^"]+)"/.exec(tag)?.[1];
    if (src) each.push(Buffer.byteLength(src));
  }
  return { total: each.reduce((a, b) => a + b, 0), each };
};

/**
 * @param {{ manifestPath: string, inDir: string, outDir?: string }} params
 * @returns {Promise<string[]>} one line per stale entry
 */
export const findStaleManifestEntries = async ({
  manifestPath,
  inDir,
  outDir = path.dirname(manifestPath),
}) => {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const images = manifest.images ?? {};
  const sources = await walk(inDir, (name) =>
    SOURCE_EXTENSIONS.has(path.extname(name).toLowerCase()),
  );
  const problems = [];
  for (const key of sources) {
    const entry = images[key];
    if (!entry) {
      problems.push(`${key}: source has no manifest entry`);
      continue;
    }
    const hash = createHash("sha256")
      .update(await readFile(path.join(inDir, key)))
      .digest("hex");
    if (hash !== entry.hash) problems.push(`${key}: source changed since the manifest was built`);
    for (const rel of entry.files ?? []) {
      try {
        await stat(path.join(outDir, rel));
      } catch {
        problems.push(`${key}: output ${rel} is missing`);
      }
    }
  }
  for (const key of Object.keys(images)) {
    if (!sources.includes(key)) problems.push(`${key}: manifest entry has no source`);
  }
  return problems;
};

const parseArgs = (argv) => {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag?.startsWith("--") || value === undefined)
      throw new TypeError(`unexpected argument: ${flag}`);
    args[flag.slice(2)] = value;
  }
  return args;
};

export const runChecks = async (args) => {
  const failures = [];
  if (args.src) {
    for (const rel of await walk(args.src, (name) => MARKUP_EXTENSIONS.has(path.extname(name)))) {
      const text = await readFile(path.join(args.src, rel), "utf8");
      for (const f of findUnsizedImages(text, rel)) {
        failures.push(`${f.file}:${f.line} <${f.tag}> has no ${f.missing.join(" or ")}`);
      }
    }
  }
  if (args.manifest) {
    if (!args.in) throw new TypeError("--manifest needs --in <source dir>");
    failures.push(
      ...(await findStaleManifestEntries({ manifestPath: args.manifest, inDir: args.in })),
    );
  }
  if (args.html) {
    const budget = Number(args["route-budget"] ?? DEFAULT_ROUTE_BUDGET);
    for (const rel of await walk(args.html, (name) => name.endsWith(".html"))) {
      const { total, each } = measurePlaceholderWeight(
        await readFile(path.join(args.html, rel), "utf8"),
      );
      if (total > budget)
        failures.push(
          `${rel}: ${total} bytes of inline placeholder, over the ${budget}-byte route budget`,
        );
      each
        .filter((b) => b > LQIP_MAX_BYTES)
        .forEach((b) => failures.push(`${rel}: one LQIP is ${b} bytes, over ${LQIP_MAX_BYTES}`));
    }
  }
  return failures;
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    const failures = await runChecks(parseArgs(process.argv.slice(2)));
    for (const line of failures) process.stderr.write(`${line}\n`);
    process.stdout.write(
      `check-images: ${failures.length} finding${failures.length === 1 ? "" : "s"}\n`,
    );
    process.exit(failures.length > 0 ? 1 : 0);
  } catch (error) {
    process.stderr.write(
      `check-images: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(2);
  }
}
