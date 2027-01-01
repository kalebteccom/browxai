import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import {
  FindingsRegistryError,
  loadFindingsRegistry,
  parseFindingsRegistry,
  validateFindingsRegistry,
  type FindingsRegistry,
} from "./findings-registry.js";

const TEXT = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "findings.json"), "utf8");

/** RFC 0024 section 5.2: code, severity and surfaces of every initial finding. */
const RFC_TABLE: ReadonlyArray<readonly [string, string, string]> = [
  ["install.node-too-old", "blocking", "cli"],
  ["install.incomplete", "blocking", "app,cli"],
  ["install.app-signature-invalid", "blocking", "app,cli"],
  ["install.app-not-in-applications", "attention", "app"],
  ["command.not-on-path", "attention", "app,cli"],
  ["command.shadowed", "attention", "app,cli"],
  ["service.not-registered", "blocking", "app,cli"],
  ["service.needs-approval", "blocking", "app,cli"],
  ["service.not-running", "blocking", "app,cli"],
  ["service.not-answering", "blocking", "app,cli"],
  ["helper.not-running", "attention", "app,cli"],
  ["permission.accessibility-missing", "blocking", "app,cli"],
  ["permission.screen-recording-missing", "blocking", "app,cli"],
  ["permission.screen-recording-relaunch", "attention", "app,cli"],
  ["approvals.channel-failed", "attention", "app"],
  ["approvals.another-copy", "attention", "app"],
  ["approvals.unsigned-build", "info", "app"],
  ["approvals.token-unreadable", "attention", "app"],
  ["owner-auth.unavailable", "attention", "app"],
  ["client.none-connected", "info", "app,cli"],
  ["client.entry-stale", "blocking", "app,cli"],
  ["client.entry-own-server", "info", "app,cli"],
  ["consent.pending", "info", "app,cli"],
  ["settings.file-invalid", "blocking", "app"],
  ["settings.saved-list-narrows", "attention", "app,cli"],
  ["browser.unavailable", "blocking", "app,cli"],
  ["workspace.not-writable", "blocking", "app,cli"],
  ["desktop.no-apps-listed", "info", "app,cli"],
  ["desktop.linux-atspi-off", "attention", "cli"],
  ["credentials.provider-missing", "attention", "app,cli"],
  // Windows host checks, CLI only (RFC 0028).
  ["windows.long-paths-disabled", "attention", "cli"],
  ["windows.powershell-policy", "attention", "cli"],
  ["windows.path-shim-missing", "attention", "cli"],
  ["windows.not-interactive-session", "attention", "cli"],
  ["windows.onedrive-workspace", "attention", "cli"],
  ["windows.defender-quarantine-hint", "attention", "cli"],
];

/** A fresh, valid copy of the checked-in registry to break one field at a time. */
const fresh = (): FindingsRegistry => JSON.parse(TEXT) as FindingsRegistry;

function problemsAfter(edit: (r: FindingsRegistry) => void): string[] {
  const r = fresh();
  edit(r);
  return validateFindingsRegistry(r);
}

describe("doctor findings registry", () => {
  it("the checked-in registry is valid", () => {
    expect(validateFindingsRegistry(JSON.parse(TEXT))).toEqual([]);
    expect(parseFindingsRegistry(TEXT).findings).toHaveLength(36);
  });

  it("holds the RFC table: 36 codes, their severity and surfaces, in order", () => {
    const rows = parseFindingsRegistry(TEXT).findings.map(
      (f) => [f.code, f.severity, f.surfaces.join(",")] as const,
    );
    expect(rows).toEqual(RFC_TABLE);
  });

  it("the RFC's two step-less real failures have no step", () => {
    const byCode = new Map(parseFindingsRegistry(TEXT).findings.map((f) => [f.code, f]));
    expect(byCode.get("install.app-signature-invalid")?.step).toBeNull();
    expect(byCode.get("settings.file-invalid")?.step).toBeNull();
  });

  it("no CLI fix carries a shell string", () => {
    for (const f of parseFindingsRegistry(TEXT).findings) {
      const cli = f.fix.cli;
      if (cli && "command" in cli) for (const a of cli.command) expect(a).toMatch(/^[a-z0-9._-]+$/);
    }
  });

  const refused: ReadonlyArray<readonly [string, (r: FindingsRegistry) => void, RegExp]> = [
    ["an unknown top-level field", (r) => Object.assign(r, { extra: 1 }), /unknown field "extra"/],
    ["a version other than 1", (r) => Object.assign(r, { version: 2 }), /version: must be 1/],
    [
      "an unknown finding field",
      (r) => Object.assign(r.findings[0]!, { why: "x" }),
      /unknown field "why"/,
    ],
    [
      "a duplicate code",
      (r) => (r.findings[1]!.code = r.findings[0]!.code),
      /a code appears twice/,
    ],
    ["a code not in kebab case", (r) => (r.findings[0]!.code = "install.nodeTooOld"), /kebab case/],
    ["an area that is not the code prefix", (r) => (r.findings[0]!.area = "node"), /first part/],
    [
      "an unknown severity",
      (r) => Object.assign(r.findings[0]!, { severity: "fatal" }),
      /severity/,
    ],
    [
      "an unknown detector",
      (r) => Object.assign(r.findings[0]!, { detect: "nope" }),
      /names no detector/,
    ],
    [
      "a prototype-chain detector name",
      (r) => Object.assign(r.findings[0]!, { detect: "toString" }),
      /names no detector/,
    ],
    [
      "a prototype-chain constructor detector name",
      (r) => Object.assign(r.findings[0]!, { detect: "constructor" }),
      /names no detector/,
    ],
    ["a detector used twice", (r) => (r.findings[1]!.detect = r.findings[0]!.detect), /used twice/],
    ["an unknown step", (r) => Object.assign(r.findings[0]!, { step: "later" }), /wizard step/],
    [
      "surfaces out of order",
      (r) => Object.assign(r.findings[1]!, { surfaces: ["cli", "app"] }),
      /in that order/,
    ],
    ["no platform", (r) => (r.findings[0]!.platforms = []), /non-empty/],
    [
      "an unknown app action",
      (r) => (r.findings[1]!.fix.app = "format-disk"),
      /not in appFixActions/,
    ],
    [
      "an unused app action",
      (r) => r.appFixActions.push("spare-button"),
      /"spare-button" is unused/,
    ],
    [
      "an unknown CLI action",
      (r) => (r.findings[2]!.fix.cli = { action: "rm" }),
      /not in cliFixActions/,
    ],
    [
      "a command with shell characters",
      (r) => (r.findings[19]!.fix.cli = { command: ["setup;", "rm"] }),
      /plain words only/,
    ],
    [
      "a bad instruction key",
      (r) => (r.findings[0]!.fix.cli = { instruction: "x" }),
      /doctor\.fix/,
    ],
    ["an app finding with no app fix", (r) => (r.findings[1]!.fix.app = null), /no app fix/],
    ["a CLI finding with no CLI fix", (r) => (r.findings[0]!.fix.cli = null), /no CLI fix/],
    [
      "a title key for another code",
      (r) => (r.findings[0]!.text.title = "doctor.x.y.title"),
      /title/,
    ],
    [
      "a detail that is not a name",
      (r) => (r.findings[0]!.details = ["/etc/passwd"]),
      /not a valid id/,
    ],
    [
      "a retired code still in use",
      (r) => r.retired.push({ code: "install.incomplete", replacement: null }),
      /retired\[0\]/,
    ],
    [
      "a retired code whose replacement does not exist",
      (r) => r.retired.push({ code: "install.old", replacement: "install.gone" }),
      /retired\[0\]/,
    ],
    [
      "a duplicate retired code",
      (r) =>
        r.retired.push(
          { code: "install.old", replacement: null },
          { code: "install.old", replacement: null },
        ),
      /retired\[1\]/,
    ],
    [
      "a retired entry with an unknown field",
      (r) => r.retired.push({ code: "install.old", replacement: null, extra: 1 } as never),
      /retired\[0\]/,
    ],
    [
      "a non-string retired replacement even when a live finding has a matching non-string code",
      (r) => {
        Object.assign(r.findings[0]!, { code: 123 });
        r.retired.push({ code: "install.old", replacement: 123 as never });
      },
      /retired\[0\]/,
    ],
  ];

  it.each(refused)("refuses %s", (_name, edit, problem) => {
    expect(problemsAfter(edit).join("\n")).toMatch(problem);
  });

  it("accepts a retired code with a live replacement", () => {
    expect(
      problemsAfter((r) =>
        r.retired.push({ code: "install.old", replacement: "install.incomplete" }),
      ),
    ).toEqual([]);
  });

  it("parseFindingsRegistry throws every problem at once, and on text that is not JSON", () => {
    const broken = fresh();
    broken.findings[0]!.area = "node";
    broken.findings[1]!.detect = "nope";
    let caught: unknown;
    try {
      parseFindingsRegistry(JSON.stringify(broken));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FindingsRegistryError);
    expect((caught as FindingsRegistryError).problems).toEqual([
      "findings[0].area: must be the code's first part",
      'findings[1].detect: "nope" names no detector',
      'detectors: "cli-build-missing" is used by no finding',
    ]);
    expect(() => parseFindingsRegistry("{")).toThrow(/not JSON/);
  });

  it("rejects inherited properties on registry objects", () => {
    const inherited = Object.create(fresh()) as FindingsRegistry;
    const problems = validateFindingsRegistry(inherited);
    expect(problems.join("\n")).toMatch(/missing field "version"/);

    const inheritedFix = fresh();
    inheritedFix.findings[0]!.fix.cli = Object.assign(
      Object.create({ instruction: "doctor.fix.install-node" }),
      { extra: 1 },
    );
    expect(validateFindingsRegistry(inheritedFix).join("\n")).toMatch(/doctor\.fix\.\*/);
  });

  it("returns a frozen default registry from loadFindingsRegistry", () => {
    const loaded = loadFindingsRegistry();
    expect(Object.isFrozen(loaded)).toBe(true);
    expect(Object.isFrozen(loaded.findings)).toBe(true);
    expect(Object.isFrozen(loaded.findings[0])).toBe(true);
  });
});
