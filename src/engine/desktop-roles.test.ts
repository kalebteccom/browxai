// The role tables (RFC 0016 section 3.1) against a golden file: every row of
// the RFC's table, per OS, plus the contextual and secure cases. A change to a
// mapping is a change to the golden file, where a reviewer sees it.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { DesktopNode, DesktopPlatform } from "./desktop-types.js";
import { desktopRoleFor, desktopRoleTable, shownValue } from "./desktop-roles.js";

type Row = [DesktopPlatform, string, string | null, boolean, string | null, string, boolean];

const golden = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "__fixtures__/desktop-roles.golden.json"),
    "utf8",
  ),
) as { rows: Row[] };

function nodeOf(role: string, subrole: string | null, secure: boolean): DesktopNode {
  return {
    type: role,
    role,
    ...(subrole !== null ? { subrole } : {}),
    secure,
    enabled: true,
    visible: true,
    rect: { x: 0, y: 0, width: 1, height: 1 },
    windowId: "w",
    pid: 1,
    children: [],
  };
}

describe("desktopRoleFor matches the golden table", () => {
  it.each(golden.rows)(
    "%s %s (subrole %s, secure %s, parent %s) -> %s",
    (platform, role, subrole, secure, parent, want, wantSecure) => {
      expect(desktopRoleFor(platform, nodeOf(role, subrole, secure), parent ?? undefined)).toEqual({
        role: want,
        secure: wantSecure,
      });
    },
  );

  it("every raw role in each OS's table has a golden row", () => {
    for (const platform of ["macos", "windows", "linux"] as const) {
      const covered = new Set(golden.rows.filter((r) => r[0] === platform).map((r) => r[1]));
      for (const raw of Object.keys(desktopRoleTable(platform))) {
        expect(covered.has(raw), `${platform} ${raw}`).toBe(true);
      }
    }
  });
});

describe("shownValue (section 9)", () => {
  it("never shows a secure node's value, whatever the helper sent", () => {
    const leaked = { ...nodeOf("AXTextField", "AXSecureTextField", false), value: "hunter2" };
    expect(shownValue("macos", leaked)).toBe("<secure>");
    const linux = { ...nodeOf("password text", null, false), value: "hunter2" };
    expect(shownValue("linux", linux)).toBe("<secure>");
    const flagged = { ...nodeOf("Edit", null, true), value: "hunter2" };
    expect(shownValue("windows", flagged)).toBe("<secure>");
  });

  it("shows an ordinary value", () => {
    expect(shownValue("windows", { ...nodeOf("Edit", null, false), value: "Subject" })).toBe(
      "Subject",
    );
  });
});
