import { describe, expect, it } from "vitest";
import { AuthAutoRules, redactUrl, siteOf, type SurfaceSnapshot } from "./auth-surface-rules.js";

const snap = (
  currentUrl: string,
  pages: [string, boolean | null][] = [[currentUrl, false]],
): SurfaceSnapshot => ({ currentUrl, pages: pages.map(([url, surface]) => ({ url, surface })) });

describe("siteOf", () => {
  it.each([
    ["https://login.example.com/a", "https://example.com"],
    ["https://example.com/", "https://example.com"],
    ["https://a.b.example.co.uk/x", "https://example.co.uk"],
    ["https://shop.example.com.au/", "https://example.com.au"],
    ["http://127.0.0.1:8080/x", "http://127.0.0.1"],
    ["http://localhost:3000/", "http://localhost"],
    ["http://app.test:9000/", "http://app.test"],
    ["about:blank", "about:"],
  ])("%s -> %s", (url, site) => expect(siteOf(url)).toBe(site));

  it("tells http and https apart", () => {
    expect(siteOf("http://example.com")).not.toBe(siteOf("https://example.com"));
  });
});

describe("redactUrl", () => {
  it("keeps origin and path, drops query and fragment", () => {
    expect(redactUrl("https://app.example.com/cb?code=SECRET#state=x")).toBe(
      "https://app.example.com/cb",
    );
  });
  it("keeps only the scheme of a non-web URL", () => {
    expect(redactUrl("data:text/html,<input type=password value=hunter2>")).toBe("data:");
  });
  it("never echoes an unparsable URL", () => {
    expect(redactUrl("not a url with a secret")).toBe("invalid-url");
  });
});

describe("AuthAutoRules arming", () => {
  it("arms when any session page shows a surface at ask time", () => {
    const rules = new AuthAutoRules(
      "https://app.com/",
      snap("https://app.com/", [
        ["https://app.com/", false],
        ["https://idp.com/login", true],
      ]),
    );
    expect(rules.armed).toBe(true);
  });

  it("does not arm on a page with no surface", () => {
    expect(new AuthAutoRules("https://app.com/", snap("https://app.com/")).armed).toBe(false);
  });

  it("does not arm when the ask-time probe failed", () => {
    const rules = new AuthAutoRules(
      "https://app.com/login",
      snap("https://app.com/login", [["https://app.com/login", null]]),
    );
    expect(rules.armed).toBe(false);
  });
});

describe("AuthAutoRules completion", () => {
  const start = "https://app.com/login";
  const armed = (): AuthAutoRules => new AuthAutoRules(start, snap(start, [[start, true]]));

  it("holds once the surface is gone on a new path of the start site", () => {
    expect(armed().observe(snap("https://app.com/home"))).toEqual({ holds: true });
  });

  it("rule 1: any page with a surface holds the wait, popups included", () => {
    const verdict = armed().observe(
      snap("https://app.com/home", [
        ["https://app.com/home", false],
        ["https://idp.com/login", true],
      ]),
    );
    expect(verdict).toEqual({ holds: false, reason: "surface-present" });
  });

  it("rule 2: the path that showed the surface never completes, query ignored", () => {
    const rules = armed();
    expect(rules.observe(snap(`${start}?step=done`))).toEqual({
      holds: false,
      reason: "url-seen-with-surface",
    });
  });

  it("rule 2: an MFA page seen mid-wait blocks its own path after it clears", () => {
    const rules = armed();
    rules.observe(snap("https://app.com/mfa", [["https://app.com/mfa", true]]));
    expect(rules.observe(snap("https://app.com/mfa"))).toMatchObject({ holds: false });
    expect(rules.observe(snap("https://app.com/home"))).toEqual({ holds: true });
  });

  it("rule 3: the identity provider's consent page stays pending", () => {
    const rules = armed();
    rules.observe(snap("https://idp.com/login", [["https://idp.com/login", true]]));
    expect(rules.observe(snap("https://consent.idp.com/allow"))).toEqual({
      holds: false,
      reason: "site-saw-surface",
    });
    expect(rules.observe(snap("https://app.com/home"))).toEqual({ holds: true });
  });

  it("rule 3: a third site with no surface seen counts", () => {
    expect(armed().observe(snap("https://dashboard.other.com/"))).toEqual({ holds: true });
  });

  it("an unreadable page is never signed in", () => {
    const verdict = armed().observe(snap("https://app.com/home", [["https://app.com/home", null]]));
    expect(verdict).toEqual({ holds: false, reason: "probe-failed" });
  });
});
