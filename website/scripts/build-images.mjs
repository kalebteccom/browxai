#!/usr/bin/env node
// Build-time image ladder for the blurrable-image pattern.
//
//   node scripts/build-images.mjs --in <dir> --out <dir> [--widths 480,960,1440,1920]
//                                 [--base /images/] [--manifest <file>]
//
// Per source image it writes a content-hashed AVIF, WebP and original-format
// file at every configured width the source can fill, and one manifest entry
// carrying the intrinsic size, a ~10 px LQIP data URL and a srcset string per
// format, plus the source's average colour for images that get no LQIP. A
// second run with unchanged sources and settings writes nothing.

import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import sharp from "sharp";

export const MANIFEST_VERSION = 1;

export const DEFAULT_OPTIONS = Object.freeze({
  widths: [480, 960, 1440, 1920],
  base: "",
  lqipWidth: 10,
  lqipMaxBytes: 400,
  quality: Object.freeze({ avif: 50, webp: 72, jpeg: 78, png: 80, lqip: 30 }),
});

export class LqipBudgetError extends Error {
  code = "lqip_over_budget";

  constructor(key, bytes, budget) {
    super(
      `${key}: LQIP data URL is ${bytes} bytes at the lowest quality, over the ${budget}-byte budget`,
    );
    this.name = "LqipBudgetError";
  }
}

const SOURCE_EXTENSIONS = new Set([".jpg", ".jpeg", ".png", ".webp", ".avif", ".tif", ".tiff"]);

// A PNG source keeps a PNG fallback, so transparency survives in browsers
// that take neither AVIF nor WebP. Everything else falls back to JPEG.
const fallbackFormatOf = (ext) => (ext === ".png" ? "png" : "jpeg");

const EXTENSION_OF = { avif: "avif", webp: "webp", jpeg: "jpg", png: "png" };

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const toPosix = (p) => p.split(path.sep).join("/");

const walk = async (dir, root = dir) => {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(full, root)));
    else if (SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      files.push(toPosix(path.relative(root, full)));
    }
  }
  return files;
};

const exists = async (file) => {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
};

// Widths the source can fill without upscaling. The source's own width joins
// the ladder when it sits above the largest configured width that fits, so the
// widest file is always full resolution.
export const ladderFor = (sourceWidth, widths) => {
  const fitting = [...new Set(widths)].filter((w) => w <= sourceWidth).sort((a, b) => a - b);
  const largest = fitting.at(-1);
  if (largest === undefined || largest < sourceWidth) fitting.push(sourceWidth);
  return fitting;
};

// EXIF orientations 5 to 8 rotate by a quarter turn, which swaps the axes.
const orientedSize = (meta) => {
  const swap = (meta.orientation ?? 1) >= 5;
  return swap
    ? { width: meta.height, height: meta.width }
    : { width: meta.width, height: meta.height };
};

const encode = (pipeline, format, quality) => {
  switch (format) {
    case "avif":
      return pipeline.avif({ quality, effort: 4 });
    case "webp":
      return pipeline.webp({ quality, effort: 4 });
    case "png":
      return pipeline.png({ compressionLevel: 9, palette: false });
    default:
      return pipeline.jpeg({ quality, mozjpeg: true });
  }
};

// The preview is blurred here, at build time, so the page needs no CSS
// filter: the browser's smooth upscaling of a softened 10 px image reads as a
// blur. A blurred thumbnail also reads greyer than its photo, so saturation
// gets a small lift. Quality steps down until the data URL fits the budget.
const makeLqip = async (key, input, options) => {
  const steps = [options.quality.lqip, 20, 10].filter((q, i, all) => i === 0 || q < all[0]);
  for (const [i, quality] of steps.entries()) {
    const { data, info } = await sharp(input)
      .rotate()
      .resize({ width: options.lqipWidth, height: options.lqipWidth, fit: "inside" })
      .blur(0.6)
      .modulate({ saturation: 1.2 })
      .webp({ quality, effort: 6 })
      .toBuffer({ resolveWithObject: true });
    const dataUrl = `data:image/webp;base64,${data.toString("base64")}`;
    if (dataUrl.length <= options.lqipMaxBytes)
      return { dataUrl, width: info.width, height: info.height };
    if (i === steps.length - 1)
      throw new LqipBudgetError(key, dataUrl.length, options.lqipMaxBytes);
  }
  throw new Error("unreachable");
};

// Average colour of the whole frame, as a background for every image that
// gets no LQIP. One pixel is the mean of all of them.
const averageColour = async (input) => {
  const { data } = await sharp(input)
    .rotate()
    .removeAlpha()
    .resize(1, 1, { fit: "fill" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return `#${[...data.subarray(0, 3)].map((c) => c.toString(16).padStart(2, "0")).join("")}`;
};

const joinUrl = (base, rel) => {
  if (base === "") return rel;
  return base.endsWith("/") ? `${base}${rel}` : `${base}/${rel}`;
};

const buildOne = async (key, input, hash, options, outDir) => {
  const meta = await sharp(input).metadata();
  const { width, height } = orientedSize(meta);
  const ext = path.extname(key).toLowerCase();
  const fallback = fallbackFormatOf(ext);
  const formats = ["avif", "webp", fallback];
  const ladder = ladderFor(width, options.widths);
  const stem = key.slice(0, key.length - path.extname(key).length);
  const shortHash = hash.slice(0, 8);

  const files = [];
  const srcSet = {};
  for (const format of formats) {
    const parts = [];
    for (const w of ladder) {
      const rel = `${stem}.${shortHash}-${w}.${EXTENSION_OF[format]}`;
      const target = path.join(outDir, ...rel.split("/"));
      await mkdir(path.dirname(target), { recursive: true });
      const pipeline = sharp(input).rotate().resize({ width: w, withoutEnlargement: true });
      await writeFile(target, await encode(pipeline, format, options.quality[format]).toBuffer());
      files.push(rel);
      parts.push(`${joinUrl(options.base, rel)} ${w}w`);
    }
    srcSet[format] = parts.join(", ");
  }

  const lqip = await makeLqip(key, input, options);
  const color = await averageColour(input);
  const largest = ladder.at(-1);
  return {
    hash,
    width,
    height,
    lqip: lqip.dataUrl,
    lqipWidth: lqip.width,
    lqipHeight: lqip.height,
    color,
    fallbackFormat: fallback,
    src: joinUrl(options.base, `${stem}.${shortHash}-${largest}.${EXTENSION_OF[fallback]}`),
    srcSet,
    files,
  };
};

const removeFiles = async (outDir, files) => {
  for (const rel of files ?? []) await rm(path.join(outDir, ...rel.split("/")), { force: true });
};

const normaliseOptions = (raw = {}) => {
  const widths = raw.widths ?? DEFAULT_OPTIONS.widths;
  if (
    !Array.isArray(widths) ||
    widths.length === 0 ||
    widths.some((w) => !Number.isInteger(w) || w <= 0)
  ) {
    throw new TypeError("widths must be a non-empty list of positive integers");
  }
  return {
    widths: [...new Set(widths)].sort((a, b) => a - b),
    base: raw.base ?? DEFAULT_OPTIONS.base,
    lqipWidth: raw.lqipWidth ?? DEFAULT_OPTIONS.lqipWidth,
    lqipMaxBytes: raw.lqipMaxBytes ?? DEFAULT_OPTIONS.lqipMaxBytes,
    quality: { ...DEFAULT_OPTIONS.quality, ...raw.quality },
  };
};

// Any change to a setting that shapes the output invalidates every entry.
const settingsHashOf = (options) =>
  sha256(JSON.stringify({ v: MANIFEST_VERSION, sharp: sharp.versions.sharp, ...options })).slice(
    0,
    16,
  );

/**
 * @param {{ inDir: string, outDir: string, manifestPath?: string, widths?: number[],
 *           base?: string, lqipWidth?: number, lqipMaxBytes?: number, quality?: Record<string, number>,
 *           log?: (line: string) => void }} params
 * @returns {Promise<{ manifest: object, built: string[], skipped: string[], removed: string[] }>}
 */
export const buildImages = async (params) => {
  const { inDir, outDir } = params;
  if (!inDir || !outDir) throw new TypeError("inDir and outDir are required");
  const options = normaliseOptions(params);
  const manifestPath = params.manifestPath ?? path.join(outDir, "manifest.json");
  const log = params.log ?? (() => {});
  const settingsHash = settingsHashOf(options);

  let previous = { images: {} };
  if (await exists(manifestPath)) {
    previous = JSON.parse(await readFile(manifestPath, "utf8"));
  }
  const sameSettings = previous.settingsHash === settingsHash;

  await mkdir(outDir, { recursive: true });
  const keys = await walk(inDir);
  const images = {};
  const built = [];
  const skipped = [];

  for (const key of keys) {
    const input = await readFile(path.join(inDir, ...key.split("/")));
    const hash = sha256(input);
    const old = previous.images?.[key];
    const reusable =
      sameSettings &&
      old?.hash === hash &&
      (await Promise.all(old.files.map((f) => exists(path.join(outDir, ...f.split("/")))))).every(
        Boolean,
      );

    if (reusable) {
      images[key] = old;
      skipped.push(key);
      continue;
    }
    if (old) await removeFiles(outDir, old.files);
    images[key] = await buildOne(key, input, hash, options, outDir);
    built.push(key);
    log(`built ${key} (${images[key].files.length} files)`);
  }

  const removed = [];
  for (const [key, old] of Object.entries(previous.images ?? {})) {
    if (key in images) continue;
    await removeFiles(outDir, old.files);
    removed.push(key);
    log(`removed ${key}`);
  }

  const manifest = { version: MANIFEST_VERSION, settingsHash, widths: options.widths, images };
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  const current = (await exists(manifestPath)) ? await readFile(manifestPath, "utf8") : null;
  if (text !== current) {
    await mkdir(path.dirname(manifestPath), { recursive: true });
    await writeFile(manifestPath, text);
  }
  log(`${built.length} built, ${skipped.length} unchanged, ${removed.length} removed`);
  return { manifest, built, skipped, removed };
};

const parseArgs = (argv) => {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag.startsWith("--") || value === undefined)
      throw new TypeError(`unexpected argument: ${flag}`);
    args[flag.slice(2)] = value;
    i += 1;
  }
  return {
    inDir: args.in,
    outDir: args.out,
    manifestPath: args.manifest,
    base: args.base,
    widths: args.widths?.split(",").map((w) => Number.parseInt(w.trim(), 10)),
    log: (line) => process.stdout.write(`${line}\n`),
  };
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await buildImages(parseArgs(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(
      `build-images: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}
