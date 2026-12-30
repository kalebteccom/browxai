// The keystone shards run in a prebuilt image, browxai-ci:node26-pw<version>, built from
// deploy/ci/keystone.Dockerfile on the CI box. This file fails when the three places that
// name the Playwright version disagree: the playwright-core pin in package.json, the default of
// the Dockerfile's PLAYWRIGHT_VERSION build argument, and the image tag in browser.yml. A bump of
// the pin then cannot reach CI without a rebuilt image and a new tag in the same commit. The
// Dockerfile's PNPM_VERSION default must equal packageManager in package.json. It also
// keeps the per-shard install-deps out of the shard anchor.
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

  it("uses that image tag, and only that tag, for the shard and website-layout steps", () => {
    const tags = [...workflow.matchAll(/^\s*image: browxai-ci:node26-pw(\S+)$/gm)].map((m) => m[1]);
    expect(tags).toEqual([pin, pin]);
    expect(shardAnchor()).toContain(`image: browxai-ci:node26-pw${pin}`);
  });

  it("installs no OS libraries in the shard or website-layout steps", () => {
    const commands = shardAnchor()
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(commands).not.toContain("install-deps");
    expect(commands).not.toContain("apt-get");
    const layoutStart = workflow.indexOf("name: website-layout");
    expect(layoutStart).toBeGreaterThan(-1);
    const layoutCommands = workflow
      .slice(layoutStart)
      .split("\n")
      .filter((line) => !line.trim().startsWith("#"))
      .join("\n");
    expect(layoutCommands).not.toContain("install-deps");
    expect(layoutCommands).not.toContain("apt-get");
  });

  it("builds the image from a node 26 base with the three browsers' libraries", () => {
    expect(dockerfile).toMatch(/^FROM node:26-bookworm$/m);
    expect(dockerfile).toContain("install-deps chromium firefox webkit");
  });
});
