// @ts-check
import { defineConfig } from "astro/config";
import starlight from "@astrojs/starlight";
import { readFileSync } from "node:fs";
import { unified } from "@astrojs/markdown-remark";
import starlightLinksValidator from "starlight-links-validator";
import rehypeCopyableCode from "./plugins/rehype-copyable-code.mjs";
import rehypeStripAgentAsides from "./plugins/rehype-strip-agent-asides.mjs";
import rehypeTableWrap from "./plugins/rehype-table-wrap.mjs";
import { toolReferencePages } from "./scripts/tool-reference-pages.mjs";

// The published version comes from the repo root package.json, so the
// structured data never drifts from a release.
const pkgUrl = new URL("../package.json", import.meta.url);
const { version } = JSON.parse(readFileSync(pkgUrl, "utf8"));

// The browxai documentation site, served at browxai.com.
// Static Astro + Starlight. The published content lives in
// src/content/docs/; internal working docs stay in the repo's docs/ tree
// and never ship here.
export default defineConfig({
  site: "https://browxai.com",
  trailingSlash: "always",
  // Remove agent-facing "For agents" callouts from the rendered HTML. The same
  // guidance stays in the page source and is served from the plaintext .md
  // endpoint, so the human site stays end-user-focused while agents still get
  // it via llms.txt.
  //
  // Smartypants stays on for quotes, but not for dashes: it turns a `--` in
  // plain text, including the text inside the landing page's JSX `<code>`
  // elements, into a typographic dash, which breaks a copied CLI flag such as
  // `--remote-debugging-port`.
  markdown: {
    processor: unified({
      rehypePlugins: [rehypeStripAgentAsides, rehypeTableWrap, rehypeCopyableCode],
      smartypants: { dashes: false },
    }),
  },
  integrations: [
    starlight({
      title: "browxai",
      description:
        "browxai is an MCP server that lets an AI agent drive a web page or a native app with the same tools.",
      defaultLocale: "root",
      locales: {
        root: {
          label: "English",
          lang: "en",
        },
        es: {
          label: "Español",
          lang: "es",
        },
      },
      // Fail the build on broken internal links or heading anchors, so dead
      // links can never ship. This is the build-time "error boundary" for a
      // static docs site.
      plugins: [starlightLinksValidator()],
      logo: {
        src: "./src/assets/browxai-tile.svg",
      },
      components: {
        Footer: "./src/components/Footer.astro",
        Head: "./src/components/Head.astro",
        Header: "./src/components/Header.astro",
        Search: "./src/components/Search.astro",
        Sidebar: "./src/components/Sidebar.astro",
        ThemeProvider: "./src/components/ThemeProvider.astro",
      },
      routeMiddleware: "./src/route-data.ts",
      favicon: "/favicon.svg",
      head: [
        { tag: "meta", attrs: { property: "og:image", content: "https://browxai.com/og.png" } },
        { tag: "meta", attrs: { property: "og:image:type", content: "image/png" } },
        { tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
        { tag: "meta", attrs: { property: "og:image:height", content: "630" } },
        {
          tag: "meta",
          attrs: {
            property: "og:image:alt",
            content:
              "browxai is an MCP server that lets an AI agent drive a web page or a native app with the same tools.",
          },
        },
        { tag: "meta", attrs: { property: "og:site_name", content: "browxai" } },
        { tag: "meta", attrs: { name: "twitter:image", content: "https://browxai.com/og.png" } },
        {
          tag: "meta",
          attrs: {
            name: "twitter:image:alt",
            content:
              "browxai is an MCP server that lets an AI agent drive a web page or a native app with the same tools.",
          },
        },
        { tag: "meta", attrs: { name: "twitter:card", content: "summary_large_image" } },
        {
          tag: "meta",
          attrs: { name: "theme-color", content: "#0c0a14", media: "(prefers-color-scheme: dark)" },
        },
        {
          tag: "meta",
          attrs: {
            name: "theme-color",
            content: "#fbfaff",
            media: "(prefers-color-scheme: light)",
          },
        },
        {
          tag: "script",
          attrs: { type: "application/ld+json" },
          content: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "SoftwareApplication",
            name: "browxai",
            description:
              "browxai is an MCP server that lets an AI agent drive a web page or a native app with the same tools.",
            softwareVersion: version,
            applicationCategory: "DeveloperApplication",
            operatingSystem: "Node.js (>=22)",
            url: "https://browxai.com",
            license: "https://opensource.org/licenses/MIT",
            offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
            author: { "@type": "Organization", name: "Kalebtec", url: "https://kalebtec.com" },
            sameAs: [
              "https://github.com/kalebteccom/browxai",
              "https://www.npmjs.com/package/browxai",
            ],
          }),
        },
        { tag: "link", attrs: { rel: "icon", href: "/favicon.ico", sizes: "any" } },
        {
          tag: "link",
          attrs: { rel: "icon", type: "image/png", sizes: "32x32", href: "/favicon-32.png" },
        },
        {
          tag: "link",
          attrs: { rel: "icon", type: "image/png", sizes: "16x16", href: "/favicon-16.png" },
        },
        { tag: "link", attrs: { rel: "apple-touch-icon", href: "/apple-touch-icon.png" } },
      ],
      social: [
        {
          icon: "github",
          label: "GitHub",
          href: "https://github.com/kalebteccom/browxai",
        },
      ],
      editLink: {
        baseUrl: "https://github.com/kalebteccom/browxai/edit/main/website/",
      },
      customCss: [
        "@fontsource/poppins/600.css",
        "@fontsource/jetbrains-mono/400.css",
        "./src/styles/brand-tokens.css",
        "./src/styles/brand.css",
        "./src/styles/brand-install.css",
        "./src/styles/brand-diagrams.css",
        "./src/styles/brand-figures.css",
        "./src/styles/brand-cards.css",
        "./src/styles/brand-docs.css",
        "./src/styles/brand-docs-parts.css",
        "./src/styles/layout-fixes.css",
      ],
      expressiveCode: {
        themes: ["github-dark", "github-light"],
        styleOverrides: {
          borderRadius: "0.5rem",
          borderColor: "var(--browx-code-border)",
          codeFontFamily: "var(--browx-font-mono)",
        },
      },
      sidebar: [
        {
          label: "Start here",
          translations: { es: "Empieza aquí" },
          items: [
            {
              label: "Getting started",
              translations: { es: "Primeros pasos" },
              slug: "getting-started",
            },
            { label: "Troubleshooting", slug: "guides/troubleshooting" },
          ],
        },
        {
          label: "Security",
          translations: { es: "Seguridad" },
          items: [
            { label: "Threat model", slug: "security/threat-model" },
            { label: "Best practices", slug: "security/best-practices" },
          ],
        },
        {
          label: "Concepts",
          translations: { es: "Conceptos" },
          items: [
            { label: "What browxai is", slug: "concepts/overview" },
            { label: "The agent loop", slug: "concepts/the-agent-loop" },
            { label: "Sessions and lifecycle", slug: "concepts/sessions-and-lifecycle" },
            { label: "Capabilities and safety", slug: "concepts/capabilities-and-safety" },
          ],
        },
        {
          label: "Guides",
          translations: { es: "Guías" },
          items: [
            { label: "Configuration", slug: "guides/configuration" },
            { label: "Recipes", slug: "guides/recipes" },
            { label: "Drive browxai from a shell", slug: "guides/shell-route" },
            { label: "Connect MCP clients to one daemon", slug: "guides/bridge" },
            { label: "Keep browxai current with a runtime", slug: "guides/runtime-updates" },
            { label: "Containers and CI", slug: "guides/containers-and-ci" },
            { label: "Sites behind bot protection", slug: "guides/sites-behind-bot-protection" },
            { label: "Windows", slug: "guides/windows" },
          ],
        },
        {
          label: "Reference",
          translations: { es: "Referencia" },
          items: [
            {
              label: "Tool reference",
              translations: { es: "Referencia de herramientas" },
              items: [
                { label: "Overview", slug: "reference/tool-reference" },
                ...toolReferencePages.map((p) => ({
                  label: p.label,
                  slug: `reference/tool-reference/${p.slug}`,
                })),
              ],
            },
            { label: "FAQ", slug: "reference/faq" },
            { label: "Roadmap", slug: "reference/roadmap" },
          ],
        },
        {
          label: "Plugins",
          translations: { es: "Plugins" },
          items: [
            { label: "Overview", slug: "plugins/overview" },
            { label: "First-party plugins", slug: "plugins/first-party" },
            { label: "Authoring", slug: "plugins/authoring" },
            { label: "Governance", slug: "plugins/governance" },
            { label: "Community plugins", slug: "plugins/community" },
          ],
        },
      ],
      lastUpdated: true,
    }),
  ],
});
