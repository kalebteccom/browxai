import { describe, expect, it } from "vitest";
import {
  MAX_DESKTOP_ID_CHARS,
  MAX_DESKTOP_LIST_ENTRIES,
  checkDesktopListsFrame,
  checkDesktopOpenNoticeFrame,
  desktopOpenNoticeFrame,
  handleInboundDesktopLists,
} from "./operator-desktop-frames.js";

describe("operator-desktop-frames: desktop-lists wire validation", () => {
  it("accepts valid empty, populated, and overlapping lists", () => {
    expect(
      checkDesktopListsFrame({ v: 1, type: "desktop-lists", alwaysAllow: [], permaban: [] }),
    ).toEqual({ ok: true, lists: { alwaysAllow: [], permaban: [] } });
    expect(
      checkDesktopListsFrame({
        v: 1,
        type: "desktop-lists",
        alwaysAllow: ["com.example.notes", "com.example.bank"],
        permaban: ["com.example.bank"],
      }),
    ).toEqual({
      ok: true,
      lists: {
        alwaysAllow: ["com.example.notes", "com.example.bank"],
        permaban: ["com.example.bank"],
      },
    });
  });

  it("enforces exact 256-entry and 1024-char ceilings", () => {
    const atCap = Array.from({ length: MAX_DESKTOP_LIST_ENTRIES }, (_, i) => `com.example.a${i}`);
    expect(
      checkDesktopListsFrame({ v: 1, type: "desktop-lists", alwaysAllow: atCap, permaban: [] }).ok,
    ).toBe(true);
    expect(
      checkDesktopListsFrame({
        v: 1,
        type: "desktop-lists",
        alwaysAllow: [...atCap, "com.example.extra"],
        permaban: [],
      }),
    ).toEqual({ ok: false, code: "invalid-desktop-lists" });

    const maxId = "com." + "a".repeat(MAX_DESKTOP_ID_CHARS - 4);
    expect(
      checkDesktopListsFrame({ v: 1, type: "desktop-lists", alwaysAllow: [maxId], permaban: [] })
        .ok,
    ).toBe(true);
    expect(
      checkDesktopListsFrame({
        v: 1,
        type: "desktop-lists",
        alwaysAllow: [`${maxId}a`],
        permaban: [],
      }),
    ).toEqual({ ok: false, code: "invalid-desktop-lists" });
  });

  it("rejects unknown fields, control chars, padding, bad types, and exact duplicates", () => {
    const badFrames: Array<Record<string, unknown>> = [
      { v: 1, type: "desktop-lists", alwaysAllow: [], permaban: [], unexpected: 1 },
      { v: 2, type: "desktop-lists", alwaysAllow: [], permaban: [] },
      { v: 1, type: "other", alwaysAllow: [], permaban: [] },
      { v: 1, type: "desktop-lists", alwaysAllow: [] },
      { v: 1, type: "desktop-lists", permaban: [] },
      { v: 1, type: "desktop-lists", alwaysAllow: "com.example.a", permaban: [] },
      { v: 1, type: "desktop-lists", alwaysAllow: [], permaban: [null] },
      { v: 1, type: "desktop-lists", alwaysAllow: [""], permaban: [] },
      { v: 1, type: "desktop-lists", alwaysAllow: [" com.example.a"], permaban: [] },
      { v: 1, type: "desktop-lists", alwaysAllow: ["com.example.a\t"], permaban: [] },
      { v: 1, type: "desktop-lists", alwaysAllow: ["com.example.a\u0000"], permaban: [] },
      { v: 1, type: "desktop-lists", alwaysAllow: ["com.example.a\u001f"], permaban: [] },
      { v: 1, type: "desktop-lists", alwaysAllow: ["com.example.a\u007f"], permaban: [] },
      {
        v: 1,
        type: "desktop-lists",
        alwaysAllow: ["com.example.a", "com.example.a"],
        permaban: [],
      },
      {
        v: 1,
        type: "desktop-lists",
        alwaysAllow: [],
        permaban: ["com.example.b", "com.example.b"],
      },
    ];
    for (const frame of badFrames) {
      expect(checkDesktopListsFrame(frame)).toEqual({
        ok: false,
        code: "invalid-desktop-lists",
      });
    }
  });
});

describe("operator-desktop-frames: desktop-open-notice wire validation", () => {
  it("validates and builds R4 and R5 notice frames", () => {
    const r4 = desktopOpenNoticeFrame({ app: "com.example.notes", via: "always-allow" });
    expect(r4).toEqual({
      v: 1,
      type: "desktop-open-notice",
      app: "com.example.notes",
      via: "always-allow",
    });
    expect(checkDesktopOpenNoticeFrame(r4!)).toEqual({
      ok: true,
      notice: { app: "com.example.notes", via: "always-allow" },
    });

    const r5 = desktopOpenNoticeFrame({
      app: "company.thebrowser.Browser",
      via: "always-allow-high-reach",
    });
    expect(r5).toEqual({
      v: 1,
      type: "desktop-open-notice",
      app: "company.thebrowser.Browser",
      via: "always-allow-high-reach",
    });
    expect(checkDesktopOpenNoticeFrame(r5!)).toEqual({
      ok: true,
      notice: { app: "company.thebrowser.Browser", via: "always-allow-high-reach" },
    });
  });

  it("rejects malformed notice frames and refuses to build unsafe notices", () => {
    expect(desktopOpenNoticeFrame({ app: "", via: "always-allow" })).toBeNull();
    expect(desktopOpenNoticeFrame({ app: "com.example.notes\n", via: "always-allow" })).toBeNull();
    expect(
      desktopOpenNoticeFrame({
        app: "com.example.notes",
        via: "prompt" as "always-allow",
      }),
    ).toBeNull();

    const badFrames: Array<Record<string, unknown>> = [
      { v: 1, type: "desktop-open-notice", app: "com.example.notes", via: "always-allow", x: 1 },
      { v: 2, type: "desktop-open-notice", app: "com.example.notes", via: "always-allow" },
      { v: 1, type: "other", app: "com.example.notes", via: "always-allow" },
      { v: 1, type: "desktop-open-notice", app: "", via: "always-allow" },
      { v: 1, type: "desktop-open-notice", app: " com.example.notes", via: "always-allow" },
      { v: 1, type: "desktop-open-notice", app: "com.example.notes\u0007", via: "always-allow" },
      { v: 1, type: "desktop-open-notice", app: "com.example.notes", via: "env" },
      { v: 1, type: "desktop-open-notice", app: 123, via: "always-allow" },
    ];
    for (const frame of badFrames) {
      expect(checkDesktopOpenNoticeFrame(frame)).toEqual({
        ok: false,
        code: "invalid-desktop-open-notice",
      });
    }
  });
});

describe("operator-desktop-frames: hardening regressions", () => {
  it("uses null-prototype alwaysAllowTeams and rejects prototype-pollution keys", () => {
    const valid = checkDesktopListsFrame({
      v: 1,
      type: "desktop-lists",
      alwaysAllow: ["com.example.app"],
      permaban: [],
      alwaysAllowTeams: { "com.example.app": "ABCDE12345" },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(Object.getPrototypeOf(valid.lists.alwaysAllowTeams)).toBeNull();
    }

    for (const key of ["__proto__", "constructor", "prototype"]) {
      const teams = JSON.parse(`{"${key}":"ABCDE12345"}`) as Record<string, unknown>;
      expect(
        checkDesktopListsFrame({
          v: 1,
          type: "desktop-lists",
          alwaysAllow: [],
          permaban: [],
          alwaysAllowTeams: teams,
        }),
      ).toEqual({ ok: false, code: "invalid-desktop-lists" });
    }
  });

  it("rejects C1 controls, line separators, bidi controls, and lone surrogates", () => {
    const badIds = [
      "com.example.\u0080app",
      "com.example.\u0085app",
      "com.example.\u009fapp",
      "com.example.\u2028app",
      "com.example.\u2029app",
      "com.example.\u202eapp",
      "com.example.\u2066app",
      "com.example.\u2069app",
      "com.example.\ud83dapp",
      "com.example.\ude00app",
    ];
    for (const id of badIds) {
      expect(
        checkDesktopListsFrame({
          v: 1,
          type: "desktop-lists",
          alwaysAllow: [id],
          permaban: [],
        }),
      ).toEqual({ ok: false, code: "invalid-desktop-lists" });
      expect(
        checkDesktopOpenNoticeFrame({
          v: 1,
          type: "desktop-open-notice",
          app: id,
          via: "always-allow",
        }),
      ).toEqual({ ok: false, code: "invalid-desktop-open-notice" });
    }
  });

  it("catches synchronous handler throws without leaking raw exception text", () => {
    const sent: Array<Record<string, unknown>> = [];
    const warnings: Array<{ message: string; meta: Record<string, unknown> }> = [];
    handleInboundDesktopLists(
      { v: 1, type: "desktop-lists", alwaysAllow: ["com.example.app"], permaban: [] },
      () => {
        throw new Error("secret internal stack trace");
      },
      (frame) => sent.push(frame),
      (message, meta) => warnings.push({ message, meta }),
    );
    expect(sent).toEqual([{ type: "error", code: "internal-error" }]);
    expect(JSON.stringify(sent)).not.toContain("secret");
    expect(JSON.stringify(warnings)).not.toContain("secret");
  });
});
