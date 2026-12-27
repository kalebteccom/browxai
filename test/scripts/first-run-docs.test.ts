// Guards RFC 0024 Slices S0 and S17 across README, roadmap, RELEASING, and
// the docs site (Step 1 split, stable release download links, Spanish hero
// and getting-started scope per Q14, and RFC 0022 S10 download link).
// File-content checks only: no network, no Astro build.

import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readFileSync(join(ROOT, rel), "utf8");

const LATEST_RELEASE_URL = "https://github.com/kalebteccom/browxai/releases/latest";
const CASK_CMD = "brew install --cask kalebteccom/tap/browxai";

describe("RFC 0024 S0 release prerequisites and tap notes", () => {
  it("documents the published Homebrew tap and per-arch zips in docs/roadmap.md", () => {
    const roadmap = read("docs/roadmap.md");
    expect(roadmap).toContain(CASK_CMD);
    expect(roadmap).toContain("browxai-<version>-macos-arm64.zip");
    expect(roadmap).toContain("browxai-<version>-macos-x64.zip");
    expect(roadmap).not.toContain("proposed name, the owner creates it once");
  });

  it("does not describe the published Homebrew tap as uncreated in RELEASING.md", () => {
    const releasing = read("RELEASING.md");
    expect(releasing).toContain("kalebteccom/homebrew-tap");
    expect(releasing).not.toContain("proposed name, the owner creates it once");
  });
});

describe("RFC 0024 S17 first-run docs and site", () => {
  it("keeps the Step 1 Mac app vs CLI split and download links in README.md", () => {
    const readme = read("README.md");
    expect(readme).toContain("### Personal Mac: download the app");
    expect(readme).toContain("### Server, VM, Linux or Windows: the command line");
    expect(readme).toContain(CASK_CMD);
    expect(readme).toContain(LATEST_RELEASE_URL);
    expect(readme).toContain("https://browxai.com/getting-started/#personal-mac-download-the-app");
    expect(readme).toContain(
      "https://browxai.com/es/getting-started/#mac-personal-descarga-la-app",
    );
    expect(readme).toContain("`browxai setup`");
  });

  it("configures en (root) and es locales in astro.config.mjs with matching i18n keys", () => {
    const config = read("website/astro.config.mjs");
    expect(config).toContain('defaultLocale: "root"');
    expect(config).toMatch(/locales:\s*\{[\s\S]*?root:\s*\{[\s\S]*?lang:\s*"en"/);
    expect(config).toMatch(/locales:\s*\{[\s\S]*?es:\s*\{[\s\S]*?lang:\s*"es"/);

    const enKeys = Object.keys(
      JSON.parse(read("website/src/content/i18n/en.json")) as Record<string, string>,
    ).sort();
    const esKeys = Object.keys(
      JSON.parse(read("website/src/content/i18n/es.json")) as Record<string, string>,
    ).sort();
    expect(esKeys).toEqual(enKeys);
  });

  it("scopes website/src/content/docs/es to the hero and getting-started pages (Q14)", () => {
    const entries = readdirSync(join(ROOT, "website/src/content/docs/es")).sort();
    expect(entries).toEqual(["getting-started.md", "index.mdx"]);
  });

  it("keeps Step 1 split CTAs, cask command, and locale switcher on en and es hero pages", () => {
    const enHero = read("website/src/content/docs/index.mdx");
    expect(enHero).toContain('href="/getting-started/#personal-mac-download-the-app"');
    expect(enHero).toContain(
      'href="/getting-started/#server-vm-linux-or-windows-the-command-line"',
    );
    expect(enHero).toContain(`command="${CASK_CMD}"`);
    expect(enHero).toContain('href="/es/"');

    const esHero = read("website/src/content/docs/es/index.mdx");
    expect(esHero).toContain('href="/es/getting-started/#mac-personal-descarga-la-app"');
    expect(esHero).toContain(
      'href="/es/getting-started/#servidor-vm-linux-o-windows-línea-de-comandos"',
    );
    expect(esHero).toContain(`command="${CASK_CMD}"`);
    expect(esHero).toContain('href="/"');
  });

  it("keeps download, CLI wizard, and checksum steps on en and es getting-started pages", () => {
    const enPage = read("website/src/content/docs/getting-started.md");
    expect(enPage).toContain("## Step 1: choose how to install");
    expect(enPage).toContain("### Personal Mac: download the app");
    expect(enPage).toContain("### Server, VM, Linux or Windows: the command line");
    expect(enPage).toContain("### Install on Linux and servers");
    expect(enPage).toContain(CASK_CMD);
    expect(enPage).toContain(LATEST_RELEASE_URL);
    expect(enPage).toContain("shasum -a 256 -c browxai-<version>-macos-<arch>.zip.sha256");
    expect(enPage).toContain("`browxai setup`");
    expect(enPage).not.toContain("Run by hand in a terminal it just waits for a client");

    const esPage = read("website/src/content/docs/es/getting-started.md");
    expect(esPage).toContain("## Paso 1: elige cómo instalarlo");
    expect(esPage).toContain("### Mac personal: descarga la app");
    expect(esPage).toContain("### Servidor, VM, Linux o Windows: línea de comandos");
    expect(esPage).toContain("### Instalar en Linux y servidores");
    expect(esPage).toContain(CASK_CMD);
    expect(esPage).toContain(LATEST_RELEASE_URL);
    expect(esPage).toContain("shasum -a 256 -c browxai-<version>-macos-<arch>.zip.sha256");
    expect(esPage).toContain("`browxai setup`");
    expect(esPage).not.toContain("espera a que se conecte un cliente");
  });

  it("links the download section from the macOS app updates guide (RFC 0022 S10)", () => {
    const updates = read("website/src/content/docs/guides/runtime-updates.md");
    expect(updates).toContain("## The macOS app");
    expect(updates).toContain("/getting-started/#personal-mac-download-the-app");
  });
});
