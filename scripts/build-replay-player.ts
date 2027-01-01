// Builds the replay player (RFC 0007 P2): one self-contained HTML file with
// everything inlined. Wired to `pnpm build:player`, and into `pnpm build`.
//
// The player is a BUILD ARTIFACT, not shipped source. `tsconfig.build.json`
// excludes `src/replay/player/` so `pnpm build` never emits it into `dist/` as
// loose modules; this script is what turns it into the single file, and the
// output lands under `dist/player/` (already gitignored).
//
// It lives in `scripts/` rather than beside the player source because it writes
// into the repo's `dist/`, not into `$BROWX_WORKSPACE`. The no-trace contract
// guard (`src/util/no-trace.test.ts`) reads every `src/**` filesystem mutation
// as a server write that must be workspace-rooted, and it is right to.
//
// Self-contained is the requirement, not a nicety: a reviewer double-clicks the
// file out of a CI artifact bundle, on a machine that may have no network and
// certainly has no browxai install. So the CSS, the rrweb bundle, the player
// bundle and optionally the artifact itself are all inlined, and nothing is
// fetched at runtime.

import { readdir, readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

import { rrwebBundleSource } from "../src/replay/dom-capture.js";
import {
  embedPanels,
  panelFingerprint,
  PanelRefusedError,
  serializePanels,
} from "../src/replay/panel-loader.js";
import { parsePanelManifest, type PanelManifest } from "../src/replay/panel-manifest.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLAYER_SRC = join(REPO_ROOT, "src", "replay", "player");

export const PLAYER_OUTPUT = join(REPO_ROOT, "dist", "player", "browxai-replay-player.html");

/** Panel sources: one directory per panel, holding `panel.json` (the manifest
 *  without `entry`), `panel.js` and optionally `panel.css`. */
export const PANELS_DIR = join(REPO_ROOT, "examples", "replay-panels");
/** Panels every player carries. The rest of `PANELS_DIR` are examples, written
 *  next to the player as droppable `.json` files. */
export const DEFAULT_PANEL_IDS: readonly string[] = ["element-targets"];
export const PANELS_OUTPUT = join(REPO_ROOT, "dist", "player", "panels");

const STYLE_SLOT = "/*__BROWX_STYLE__*/";
const RRWEB_SLOT = "/*__BROWX_RRWEB__*/";
const PLAYER_SLOT = "/*__BROWX_PLAYER__*/";
const ARTIFACT_SLOT = "/*__BROWX_ARTIFACT__*/";
const PANELS_SLOT = "/*__PLAYER_PANELS__*/";

/** `</script>` inside an inlined script ends the tag, whatever the JS parser
 *  thinks. Every inlined blob goes through this. */
function escapeForScript(source: string): string {
  return source.replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
}

/** `pinned` is the fingerprint list of the panels browxai ships. It is compiled
 *  into the bundle as `__FIRST_PARTY_FINGERPRINTS__`, so a panel added to a built file
 *  afterwards cannot put itself on it and skips the reviewer's confirmation.
 *
 *  One bundle per list is kept for the life of the process: a caller that builds
 *  many players from the same source runs esbuild once. */
const bundles = new Map<string, Promise<string>>();
function bundlePlayer(pinned: readonly string[]): Promise<string> {
  const key = JSON.stringify(pinned);
  const cached = bundles.get(key);
  if (cached) return cached;
  const made = buildBundle(key);
  bundles.set(key, made);
  // A failed build is not kept: the next caller runs it again.
  made.catch(() => bundles.delete(key));
  return made;
}

async function buildBundle(fingerprints: string): Promise<string> {
  const result = await build({
    define: { __FIRST_PARTY_FINGERPRINTS__: fingerprints },
    entryPoints: [join(PLAYER_SRC, "main.ts")],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    write: false,
    legalComments: "none",
  });
  const out = result.outputFiles[0];
  if (!out) throw new Error("replay player: esbuild produced no output");
  return out.text;
}

/** Assemble one panel from its source directory and validate it. A refused
 *  panel stops the build with the field-by-field reasons. */
export async function loadPanelDirectory(dir: string): Promise<PanelManifest> {
  const read = (name: string): Promise<string | undefined> =>
    readFile(join(dir, name), "utf8").catch(() => undefined);
  const [json, script, style] = await Promise.all([
    read("panel.json"),
    read("panel.js"),
    read("panel.css"),
  ]);
  if (json === undefined || script === undefined) {
    throw new Error(`replay player: ${dir} needs a panel.json and a panel.js`);
  }
  const result = parsePanelManifest({
    ...(JSON.parse(json) as Record<string, unknown>),
    entry: { script, ...(style !== undefined ? { style } : {}) },
  });
  if (!result.ok) throw new PanelRefusedError([{ name: dir, errors: result.errors }]);
  return result.manifest;
}

/** Every panel under `PANELS_DIR`, in id order. */
export async function loadExamplePanels(root = PANELS_DIR): Promise<PanelManifest[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  return Promise.all(dirs.map((name) => loadPanelDirectory(join(root, name))));
}

/** The empty shell: opens, then waits for an artifact to be dropped on it. It
 *  carries the default panels, plus any `extraPanels` the caller adds. */
export async function buildPlayerHtml(
  options: { extraPanels?: readonly PanelManifest[] } = {},
): Promise<string> {
  const examples = await loadExamplePanels();
  const defaults = examples.filter((p) => DEFAULT_PANEL_IDS.includes(p.id));
  const [shell, css, player] = await Promise.all([
    readFile(join(PLAYER_SRC, "shell.html"), "utf8"),
    readFile(join(PLAYER_SRC, "player.css"), "utf8"),
    bundlePlayer(defaults.map(panelFingerprint)),
  ]);
  const html = shell
    .replace(STYLE_SLOT, () => css)
    .replace(RRWEB_SLOT, () => escapeForScript(rrwebBundleSource()))
    .replace(PLAYER_SLOT, () => escapeForScript(player))
    .replace(ARTIFACT_SLOT, () => "")
    .replace(PANELS_SLOT, () => serializePanels([]));
  return embedPanels(html, [...defaults, ...(options.extraPanels ?? [])]);
}

/**
 * Embed a `.browx` artifact into a built shell. This is what makes the CI story
 * work: one file in the artifact bundle that a reviewer opens with no picker,
 * no server and no browxai install.
 */
export function packPlayerHtml(shellHtml: string, artifact: Uint8Array): string {
  const base64 = Buffer.from(artifact).toString("base64");
  const marker = `<script type="application/octet-stream;base64" id="browx-embedded-artifact">`;
  const at = shellHtml.indexOf(marker);
  if (at < 0) throw new Error("replay player: the shell has no embedded-artifact slot");
  const close = shellHtml.indexOf("</script>", at);
  return shellHtml.slice(0, at + marker.length) + base64 + shellHtml.slice(close);
}

/** Each example panel as a single manifest file, which is what a reviewer drops
 *  onto the player to add the tab. */
export async function writeExamplePanels(target = PANELS_OUTPUT): Promise<string[]> {
  await mkdir(target, { recursive: true });
  const written: string[] = [];
  for (const manifest of await loadExamplePanels()) {
    const file = join(target, `${manifest.id}.json`);
    await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    written.push(file);
  }
  return written;
}

export async function writePlayer(target = PLAYER_OUTPUT): Promise<string> {
  const html = await buildPlayerHtml();
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, html, "utf8");
  await writeExamplePanels(join(dirname(target), "panels"));
  return target;
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  const path = await writePlayer();
  const { size } = await readFile(path).then((b) => ({ size: b.byteLength }));
  process.stdout.write(`replay player: ${path} (${Math.round(size / 1024)} KB)\n`);
}
