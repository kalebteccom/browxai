import { describe, expect, it } from "vitest";
import { BANNER_ART, BANNER_MAX_WIDTH, renderBanner, TAGLINE } from "./banner.js";

describe("banner art", () => {
  it("is at most six lines and 50 columns", () => {
    expect(BANNER_ART.length).toBeGreaterThan(0);
    expect(BANNER_ART.length).toBeLessThanOrEqual(6);
    for (const line of BANNER_ART) expect(line.length).toBeLessThanOrEqual(BANNER_MAX_WIDTH);
    expect(BANNER_MAX_WIDTH).toBe(50);
  });

  it("is printable ASCII with no trailing space", () => {
    for (const line of BANNER_ART) {
      expect(line).toMatch(/^[\x20-\x7e]*$/);
      expect(line).not.toMatch(/ $/);
    }
  });

  it("keeps the tagline within the banner width", () => {
    expect(TAGLINE.length).toBeLessThanOrEqual(BANNER_MAX_WIDTH);
  });
});

describe("renderBanner", () => {
  it("prints the art, the version and the tagline", () => {
    expect(renderBanner("1.2.3", 80, false)).toEqual([...BANNER_ART, "browxai 1.2.3", TAGLINE]);
  });

  it("prints the art at exactly 50 columns", () => {
    expect(renderBanner("1.2.3", 50, false)).toHaveLength(BANNER_ART.length + 2);
  });

  it("is one version line on a terminal narrower than 50 columns", () => {
    expect(renderBanner("1.2.3", 49, false)).toEqual(["browxai 1.2.3"]);
  });

  it("paints only when colour is on", () => {
    expect(renderBanner("1.2.3", 80, false).join("")).not.toContain("\u001b");
    const painted = renderBanner("1.2.3", 80, true);
    expect(painted[0]).toBe(`\u001b[36m${BANNER_ART[0]}\u001b[0m`);
    expect(painted).toContain("\u001b[1mbrowxai 1.2.3\u001b[0m");
  });
});
