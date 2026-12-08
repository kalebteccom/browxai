import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DoctorFacts } from "../doctor/findings-from.js";
import { runDoctor, type Check } from "./doctor.js";

let out = "";
let err = "";

beforeEach(() => {
  out = "";
  err = "";
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
});

afterEach(() => vi.restoreAllMocks());

const HEALTHY_CHECKS: Check[] = [
  { name: "node", ok: true, detail: "v22.5.0" },
  { name: "workspace", ok: true, detail: "/tmp/ws (writable)" },
  { name: "chrome", ok: true, detail: "/Applications/Google Chrome.app" },
];

const HEALTHY_FACTS: DoctorFacts = {
  platform: "macos",
  "install.kind": "npm",
  "node.major": 22,
  "install.cliBuilt": true,
  "command.onPath": true,
  "command.shadowed": false,
  "clients.connected": ["cursor"],
  "clients.stale": [],
  "clients.ownServer": [],
  "consent.recordedVersion": 1,
  "consent.currentVersion": 1,
  "browser.available": true,
  "workspace.writable": true,
};

describe("RFC 0024 S7: browxai doctor pre-setup lead line, finding codes, --json, --fix, and en/es", () => {
  it("prints pre-setup lead line, first-run neutral rows, finding codes, and exits 0 before completedOnce (en + es)", async () => {
    const checks: Check[] = [
      { name: "node", ok: true, detail: "v22.5.0" },
      { name: "workspace", ok: true, detail: "/tmp/ws (writable)" },
      { name: "chrome", ok: false, detail: "Google Chrome not found", fix: "install Chrome" },
    ];
    const facts: DoctorFacts = {
      ...HEALTHY_FACTS,
      "command.onPath": false,
      "clients.connected": [],
      "consent.recordedVersion": null,
      "browser.available": false,
    };

    const codeEn = await runDoctor([], {
      lang: "en",
      colour: false,
      snapshot: { checks, facts, completedOnce: false, command: "npx -y browxai" },
    });
    expect(codeEn).toBe(0);
    expect(out.split("\n")[0]).toBe("browxai isn't set up yet. Run browxai setup.");
    expect(out).toContain("Not set up yet: No browser found");
    expect(out).toContain("Not set up yet: browxai isn't on your PATH");
    expect(out).toContain("command.not-on-path");
    expect(out).toContain("browser.unavailable");
    expect(out).toContain("client.none-connected");
    expect(out).toContain("consent.pending");
    expect(out).not.toContain("✗ browser");
    expect(out).not.toContain("/tmp/ws");

    out = "";
    const codeEs = await runDoctor(["--lang", "es"], {
      colour: false,
      snapshot: { checks, facts, completedOnce: false, command: "npx -y browxai" },
    });
    expect(codeEs).toBe(0);
    expect(out.split("\n")[0]).toBe("browxai aún no está configurado. Ejecuta browxai setup.");
    expect(out).toContain("Aún sin configurar: No se encontró ningún navegador");
    expect(out).toContain("luego:");
    expect(out).toContain("browser.unavailable");
  });

  it("never hides non-step real failures before completedOnce and exits 1", async () => {
    const checks: Check[] = [
      { name: "node", ok: true, detail: "v22.5.0" },
      {
        name: "workspace",
        ok: false,
        detail: "cannot write /secret/internal/ws",
        fix: "fix perms",
      },
      { name: "chrome", ok: false, detail: "Google Chrome not found", fix: "install Chrome" },
    ];
    const facts: DoctorFacts = {
      ...HEALTHY_FACTS,
      "browser.available": false,
      "workspace.writable": false,
      "consent.recordedVersion": null,
    };

    const exitCode = await runDoctor([], {
      lang: "en",
      colour: false,
      snapshot: { checks, facts, completedOnce: false },
    });
    expect(exitCode).toBe(1);
    expect(out.split("\n")[0]).toBe("browxai isn't set up yet. Run browxai setup.");
    expect(out).toContain("✗ workspace");
    expect(out).toContain("workspace.not-writable");
    expect(out).not.toContain("/secret/internal/ws");
  });

  it("renders post-setup blocking findings as errors with dim finding codes and exits 1", async () => {
    const checks: Check[] = [
      { name: "node", ok: true, detail: "v22.5.0" },
      { name: "workspace", ok: true, detail: "/tmp/ws (writable)" },
      { name: "chrome", ok: false, detail: "Google Chrome not found", fix: "install Chrome" },
    ];
    const facts: DoctorFacts = {
      ...HEALTHY_FACTS,
      "browser.available": false,
    };

    const exitCode = await runDoctor([], {
      lang: "en",
      colour: true,
      snapshot: { checks, facts, completedOnce: true },
    });
    expect(exitCode).toBe(1);
    expect(out).not.toContain("browxai isn't set up yet.");
    expect(out).toContain("✗ browser");
    expect(out).toContain("\u001b[2mbrowser.unavailable\u001b[0m");
    expect(out).toContain("1 thing needs attention");
  });

  it("hides internal paths by default and reveals them under --verbose", async () => {
    const facts: DoctorFacts = {
      ...HEALTHY_FACTS,
      "command.onPath": false,
      "command.shadowed": true,
    };
    const detailsByCode = {
      "command.shadowed": ["/opt/other-tool/bin/browxai"],
    };

    await runDoctor([], {
      lang: "en",
      colour: false,
      snapshot: { checks: HEALTHY_CHECKS, facts, completedOnce: true, detailsByCode },
    });
    expect(out).toContain("command.shadowed");
    expect(out).not.toContain("/opt/other-tool/bin/browxai");

    out = "";
    await runDoctor(["--verbose"], {
      lang: "en",
      colour: false,
      snapshot: { checks: HEALTHY_CHECKS, facts, completedOnce: true, detailsByCode },
    });
    expect(out).toContain("/opt/other-tool/bin/browxai");
    expect(out).toContain("command.shadowed");
  });

  it("prints localized All good line on a healthy post-setup machine (en and es)", async () => {
    const codeEn = await runDoctor([], {
      lang: "en",
      colour: false,
      snapshot: {
        checks: HEALTHY_CHECKS,
        facts: HEALTHY_FACTS,
        completedOnce: true,
        command: "browxai",
      },
    });
    expect(codeEn).toBe(0);
    expect(out).toContain("All good.");
    expect(out).toContain("claude mcp add browxai -- browxai");

    out = "";
    const codeEs = await runDoctor(["--lang=es"], {
      colour: false,
      snapshot: {
        checks: HEALTHY_CHECKS,
        facts: HEALTHY_FACTS,
        completedOnce: true,
        command: "browxai bridge",
      },
    });
    expect(codeEs).toBe(0);
    expect(out).toContain("Todo en orden.");
    expect(out).toContain("claude mcp add browxai -- browxai bridge");
  });

  it("includes structured localized findings in --json without breaking version, ok, and checks", async () => {
    const facts: DoctorFacts = {
      ...HEALTHY_FACTS,
      "command.onPath": false,
      "browser.available": false,
    };
    const checks: Check[] = [
      ...HEALTHY_CHECKS.slice(0, 2),
      { name: "chrome", ok: false, detail: "Google Chrome not found", fix: "install Chrome" },
    ];

    const exitEn = await runDoctor(["--json"], {
      lang: "en",
      snapshot: { checks, facts, completedOnce: true },
    });
    expect(exitEn).toBe(1);
    const parsedEn = JSON.parse(out) as {
      version: string;
      ok: boolean;
      checks: Array<{ name: string; ok: boolean }>;
      findings: Array<{ code: string; severity: string; area: string; title: string; fix: string }>;
    };
    expect(typeof parsedEn.version).toBe("string");
    expect(parsedEn.ok).toBe(false);
    expect(parsedEn.checks).toHaveLength(3);
    expect(parsedEn.findings).toEqual([
      {
        code: "command.not-on-path",
        severity: "attention",
        area: "command",
        title: "browxai isn't on your PATH",
        fix: "browxai doctor --fix command.not-on-path",
      },
      {
        code: "browser.unavailable",
        severity: "blocking",
        area: "browser",
        title: "No browser found",
        fix: "Install Google Chrome from google.com/chrome, then run browxai doctor again.",
      },
    ]);

    out = "";
    const exitEs = await runDoctor(["--json", "--lang", "es"], {
      snapshot: { checks, facts, completedOnce: true },
    });
    expect(exitEs).toBe(1);
    const parsedEs = JSON.parse(out) as typeof parsedEn;
    expect(parsedEs.findings[0]!.title).toBe("browxai no está en tu PATH");
    expect(parsedEs.findings[1]!.title).toBe("No se encontró ningún navegador");
    expect(parsedEs.findings[1]!.fix).toContain("Google Chrome");
  });

  it("wires --fix through runDoctor for fixable, unknown, and non-TTY interactive invocations", async () => {
    const facts: DoctorFacts = { ...HEALTHY_FACTS, "command.onPath": false };

    const fixed = await runDoctor(["--fix", "command.not-on-path"], {
      lang: "en",
      snapshot: { checks: HEALTHY_CHECKS, facts, completedOnce: true },
      fixDeps: {
        evaluateLink: () => ({
          decision: { result: "link", reason: "link-home-directory", dir: "/safe/bin" },
          entries: [],
        }),
        writeLink: () => ({ ok: true, outcome: "created", path: "/safe/bin/browxai" }),
      },
    });
    expect(fixed).toBe(0);
    expect(out).toContain("Fixed (command.not-on-path)");

    out = "";
    err = "";
    const unknown = await runDoctor(["--fix", "invalid.code"], {
      lang: "en",
      snapshot: { checks: HEALTHY_CHECKS, facts, completedOnce: true },
    });
    expect(unknown).toBe(2);
    expect(err).toContain("Unknown finding code: invalid.code.");

    out = "";
    err = "";
    const noTty = await runDoctor(["--fix"], {
      lang: "en",
      stdinIsTTY: false,
      snapshot: { checks: HEALTHY_CHECKS, facts, completedOnce: true },
    });
    expect(noTty).toBe(1);
    expect(err).toContain("Run browxai doctor --fix in a terminal");
  });
});
