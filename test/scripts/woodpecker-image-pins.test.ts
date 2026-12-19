// Every image a Woodpecker step pulls from a registry is pinned by digest, so a moved
// tag cannot change what CI runs. The tag stays in front of the digest for the reader.
// The one exception is the keystone image, which the CI box builds itself from
// deploy/ci/keystone.Dockerfile and which no registry serves
// (test/architecture/keystone-ci-image.test.ts holds its tag).

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./_linux-artifact-fixture.js";

const DIR = join(REPO, ".woodpecker");
const LOCAL_IMAGE = /^browxai-ci:node26-pw\d+\.\d+\.\d+$/;
const PINNED = /^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/;

function images(): Array<{ file: string; line: number; image: string }> {
  const out: Array<{ file: string; line: number; image: string }> = [];
  for (const file of readdirSync(DIR).filter((f) => f.endsWith(".yml"))) {
    readFileSync(join(DIR, file), "utf8")
      .split("\n")
      .forEach((text, i) => {
        const m = /^\s*image:\s*(\S+)\s*$/.exec(text);
        if (m) out.push({ file, line: i + 1, image: m[1]! });
      });
  }
  return out;
}

describe(".woodpecker image pins", () => {
  it("finds the step images", () => {
    expect(images().length).toBeGreaterThan(10);
  });

  it("pins every registry image by tag and digest", () => {
    const loose = images()
      .filter(({ image }) => !LOCAL_IMAGE.test(image) && !PINNED.test(image))
      .map(({ file, line, image }) => `${file}:${line} ${image}`);
    expect(loose).toEqual([]);
  });

  it("uses one digest per tag across the files", () => {
    const byTag = new Map<string, Set<string>>();
    for (const { image } of images()) {
      const [tag, digest] = image.split("@");
      if (!digest) continue;
      byTag.set(tag!, (byTag.get(tag!) ?? new Set()).add(digest));
    }
    for (const [tag, digests] of byTag) expect(digests.size, tag).toBe(1);
  });
});
