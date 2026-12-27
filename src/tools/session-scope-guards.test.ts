import { describe, expect, it } from "vitest";
import {
  attachedCookieListScopeRefusal,
  attachedCookieScopeRefusal,
  attachedInjectRefusal,
  attachedStorageRefusal,
  type AttachedEntryLike,
} from "./byob-storage-guard.js";
import { fileReadGate } from "./file-write-gate.js";
import { seedsOf } from "./session-lifecycle-format.js";
import { resolveOpenSessionPolicies } from "./open-session-policies.js";
import type { GateHost, ToolResponse } from "./host.js";

function makeEntry(mode: string, url = "https://app.example.test/page"): AttachedEntryLike {
  return {
    id: "sess-1",
    mode,
    session: {
      playwright: () => ({ page: { url: () => url } }),
    } as unknown as AttachedEntryLike["session"],
  };
}

function parseBody(res: ToolResponse | null): Record<string, unknown> {
  expect(res).not.toBeNull();
  const text = (res as { content: Array<{ text: string }> }).content[0]!.text;
  return JSON.parse(text) as Record<string, unknown>;
}

function makeGate(enabled: Set<string>): GateHost["gateCheck"] {
  return (tool, required = [], reason) => {
    const missing = required.filter((c) => !enabled.has(c));
    if (missing.length === 0) return null;
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: JSON.stringify({ ok: false, tool, missing, error: reason ?? "missing capability" }),
        },
      ],
    };
  };
}

describe("fileReadGate", () => {
  it("refuses when file-io is disabled and allows when enabled", () => {
    const denied = fileReadGate(makeGate(new Set()), "memory_diff", "heap snapshot files");
    const body = parseBody(denied);
    expect(body.ok).toBe(false);
    expect(body.missing).toEqual(["file-io"]);
    expect(String(body.error)).toContain("reads heap snapshot files from the workspace");

    const allowed = fileReadGate(
      makeGate(new Set(["file-io"])),
      "memory_diff",
      "heap snapshot files",
    );
    expect(allowed).toBeNull();
  });
});

describe("seedsOf and resolveOpenSessionPolicies", () => {
  it("tracks storageStatePath separately from inline storageState objects", () => {
    expect(seedsOf("./state.json", undefined, undefined)).toEqual({
      storageState: true,
      storageStatePath: true,
      authState: false,
      hars: false,
    });
    expect(seedsOf({ cookies: [], origins: [] }, undefined, undefined)).toEqual({
      storageState: true,
      storageStatePath: false,
      authState: false,
      hars: false,
    });
  });

  it("requires file-io for storageStatePath and hars while allowing inline storageState", () => {
    const actionOnly = makeGate(new Set(["action"]));
    const actionAndFile = makeGate(new Set(["action", "file-io"]));

    expect(
      resolveOpenSessionPolicies(actionOnly, "s1", undefined, {
        seeds: { storageState: true, storageStatePath: false, hars: false },
      }).ok,
    ).toBe(true);

    const pathRes = resolveOpenSessionPolicies(actionOnly, "s1", undefined, {
      seeds: { storageState: true, storageStatePath: true, hars: false },
    });
    expect(pathRes.ok).toBe(false);
    if (!pathRes.ok) expect(parseBody(pathRes.response).missing).toEqual(["file-io"]);

    const harsRes = resolveOpenSessionPolicies(actionOnly, "s1", undefined, {
      seeds: { storageState: false, storageStatePath: false, hars: true },
    });
    expect(harsRes.ok).toBe(false);
    if (!harsRes.ok) expect(parseBody(harsRes.response).missing).toEqual(["file-io"]);

    expect(
      resolveOpenSessionPolicies(actionAndFile, "s1", undefined, {
        seeds: { storageState: true, storageStatePath: true, hars: true },
      }).ok,
    ).toBe(true);
  });
});

describe("attached session storage and cookie guards", () => {
  it("refuses whole-context clears on attached sessions only", () => {
    expect(attachedStorageRefusal("cookies_clear", makeEntry("managed"), "detail")).toBeNull();
    const res = parseBody(
      attachedStorageRefusal("cookies_clear", makeEntry("attached"), "Clears shared jar."),
    );
    expect(res.ok).toBe(false);
    expect(res.code).toBe("byob-storage-clear-unsupported");
  });

  it("requires exact origin or hostname match for cookie mutations on attached sessions", () => {
    const entry = makeEntry("attached", "https://app.example.test/dashboard");
    expect(
      attachedCookieScopeRefusal("cookies_set", entry, { url: "https://app.example.test/a" }),
    ).toBeNull();
    expect(
      attachedCookieScopeRefusal("cookies_set", entry, { domain: "app.example.test" }),
    ).toBeNull();

    expect(parseBody(attachedCookieScopeRefusal("cookies_set", entry, {})).code).toBe(
      "byob-cookie-scope-required",
    );
    expect(
      parseBody(
        attachedCookieScopeRefusal("cookies_set", entry, { url: "https://other.example.test/a" }),
      ).code,
    ).toBe("byob-cookie-scope-mismatch");
    expect(
      parseBody(attachedCookieScopeRefusal("cookies_set", entry, { domain: ".example.test" })).code,
    ).toBe("byob-cookie-scope-mismatch");
    expect(
      parseBody(attachedCookieScopeRefusal("cookies_set", entry, { domain: "example.test" })).code,
    ).toBe("byob-cookie-scope-mismatch");
    expect(
      parseBody(
        attachedCookieScopeRefusal("cookies_set", makeEntry("attached", "about:blank"), {
          url: "https://app.example.test/",
        }),
      ).code,
    ).toBe("byob-cookie-scope-required");
  });

  it("validates cookie list entries and merge mode for inject_storage_state", () => {
    const entry = makeEntry("attached", "https://app.example.test/");
    expect(parseBody(attachedInjectRefusal("replace", entry)).code).toBe(
      "byob-storage-clear-unsupported",
    );
    expect(
      attachedInjectRefusal("merge", entry, {
        cookies: [{ name: "a", value: "1", url: "https://app.example.test/" }],
      }),
    ).toBeNull();
    expect(
      parseBody(
        attachedCookieListScopeRefusal("inject_storage_state", entry, [
          { name: "a", value: "1", domain: ".app.example.test" },
        ]),
      ).code,
    ).toBe("byob-cookie-scope-mismatch");
    expect(
      parseBody(
        attachedCookieListScopeRefusal("inject_storage_state", entry, [
          { name: "a", value: "1", url: 123 },
        ]),
      ).code,
    ).toBe("byob-cookie-scope-mismatch");
    expect(
      parseBody(attachedCookieListScopeRefusal("inject_storage_state", entry, ["bad"])).code,
    ).toBe("byob-cookie-scope-required");
  });
});
