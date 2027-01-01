// The keystone shards, website-layout, and manual browser-runner audits run in a prebuilt
// image, browxai-ci:node26-pw<version>, built from deploy/ci/keystone.Dockerfile on the CI box.
// This file fails when the playwright-core pin in package.json, the default of the Dockerfile's
// PLAYWRIGHT_VERSION build argument, and the image tags in browser.yml, design-audit.yml,
// lighthouse.yml, and shots.yml disagree. A bump of the pin then cannot reach CI without a
// rebuilt image and updated tags in the same commit. The Dockerfile's PNPM_VERSION default
// must equal packageManager in package.json. It also keeps per-run install-deps/apt-get out
// of those steps.
//
// Image docs: docs/ai-context/testing/keystone-ci-image.md

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readCachedFile } from "./_source-cache.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (rel: string): string => readCachedFile(join(root, rel));

const pin = (JSON.parse(read("package.json")) as { dependencies: Record<string, string> })
  .dependencies["playwright-core"];
const dockerfile = read("deploy/ci/keystone.Dockerfile");
const workflow = read(".woodpecker/browser.yml");
const auditWorkflows = [
  ".woodpecker/design-audit.yml",
  ".woodpecker/lighthouse.yml",
  ".woodpecker/shots.yml",
];

function stripComments(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
}

/** The text of the shared shard step: from `- &shard` to the next step that reuses it. */
function shardAnchor(): string {
  const start = workflow.indexOf("- &shard");
  const end = workflow.indexOf("- <<: *shard", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return workflow.slice(start, end);
}

describe("keystone CI image", () => {
  it("pins the Playwright version to the playwright-core in package.json", () => {
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
    const arg = /^ARG PLAYWRIGHT_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
    expect(arg).toBe(pin);
  });

  it("prepares the pnpm that package.json pins", () => {
    const { packageManager } = JSON.parse(read("package.json")) as { packageManager: string };
    const arg = /^ARG PNPM_VERSION=(\S+)$/m.exec(dockerfile)?.[1];
    expect(packageManager).toBe(`pnpm@${arg}`);
  });

  it("uses that image tag, and only that tag, across browser.yml and manual audit workflows", () => {
    const tags = [...workflow.matchAll(/^\s*image: browxai-ci:node26-pw(\S+)$/gm)].map((m) => m[1]);
    expect(tags).toEqual([pin, pin]);
    expect(shardAnchor()).toContain(`image: browxai-ci:node26-pw${pin}`);
    for (const rel of auditWorkflows) {
      const auditTags = [...read(rel).matchAll(/^\s*image: browxai-ci:node26-pw(\S+)$/gm)].map(
        (m) => m[1],
      );
      expect(auditTags).toEqual([pin]);
    }
  });

  it("installs no OS libraries in browser.yml shard/website-layout or manual audit workflows", () => {
    const commands = stripComments(shardAnchor());
    expect(commands).not.toContain("install-deps");
    expect(commands).not.toContain("apt-get");
    const layoutStart = workflow.indexOf("name: website-layout");
    expect(layoutStart).toBeGreaterThan(-1);
    const layoutCommands = stripComments(workflow.slice(layoutStart));
    expect(layoutCommands).not.toContain("install-deps");
    expect(layoutCommands).not.toContain("apt-get");
    for (const rel of auditWorkflows) {
      const body = stripComments(read(rel));
      expect(body).not.toContain("install-deps");
      expect(body).not.toContain("apt-get");
    }
  });

  it("builds the image from a digest-pinned node 26 base with the three browsers' libraries", () => {
    const base = /^FROM (node:26-bookworm@sha256:[0-9a-f]{64})$/m.exec(dockerfile)?.[1];
    expect(base).toBeDefined();
    // The Node 26 steps of gate.yml run on the same base, so the digests move together.
    expect(read(".woodpecker/gate.yml")).toContain(`image: ${base}\n`);
    expect(dockerfile).toContain("install-deps chromium firefox webkit");
  });
});
