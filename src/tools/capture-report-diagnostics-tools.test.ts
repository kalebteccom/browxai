import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import { z } from "zod";
import { registerCaptureReportDiagnosticsTools } from "./capture-report-diagnostics-tools.js";
import type { ToolHost, ToolResponse } from "./host.js";
import type { DiagnosticsRecord } from "../util/diagnostics.js";
import { SecretRegistry } from "../util/secrets.js";
import { EgressSanitiser } from "../util/egress-sanitiser.js";
import { Recorder } from "../page/recording.js";

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;

/** A session on a Safari-shaped engine (no network sub-interface), so the report
 *  needs no network ring: only the pieces the handler reads. */
function exportSessionReport(pageUrl: string): Handler {
  const handlers: Record<string, Handler> = {};
  const host = {
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
    gateCheck: () => undefined,
    entryFor: () =>
      Promise.resolve({
        id: "s1",
        mode: "incognito",
        openedAt: 0,
        session: { engine: "safari" },
        console: { recent: () => [] },
        regions: { list: () => [] },
      }),
    targetFor: () => ({ url: () => Promise.resolve(pageUrl) }),
    registry: { list: () => [] },
    workspace: { root: "/tmp/unused" },
    diagnostics: {},
  } as unknown as ToolHost;
  registerCaptureReportDiagnosticsTools(host);
  const handler = handlers.export_session_report;
  if (!handler) throw new Error("export_session_report was not registered");
  return handler;
}

async function reportUrl(pageUrl: string): Promise<string> {
  const res = await exportSessionReport(pageUrl)({});
  const body = JSON.parse((res.content[0] as { text: string }).text) as { url: string };
  return body.url;
}

describe("export_session_report url", () => {
  it("drops the query string and fragment", async () => {
    const url = await reportUrl("https://app.example.com/cb?token=abc123&state=x#access=zzz");
    expect(url).toBe("https://app.example.com/cb?…#…");
    expect(url).not.toContain("abc123");
    expect(url).not.toContain("zzz");
  });

  it("drops userinfo", async () => {
    const url = await reportUrl(["https://user", "hunter2"].join(":") + "@app.example.com/home");
    expect(url).toBe("https://app.example.com/home");
    expect(url).not.toContain("hunter2");
  });

  it("patternises an identifier-shaped path segment", async () => {
    const url = await reportUrl("https://app.example.com/reset/9f8e7d6c5b4a39281706");
    expect(url).toBe("https://app.example.com/reset/:id");
  });

  it("leaves a plain URL as it was", async () => {
    expect(await reportUrl("https://app.example.com/dashboard")).toBe(
      "https://app.example.com/dashboard",
    );
  });
});

/** The `diagnostics_note` handler with a session whose registry is `secrets`
 *  (no open session when null), and the records it hands the recorder. */
function diagnosticsNote(secrets: SecretRegistry | null): {
  note: Handler;
  written: DiagnosticsRecord[];
} {
  const handlers: Record<string, Handler> = {};
  const written: DiagnosticsRecord[] = [];
  const host = {
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
    gateCheck: () => undefined,
    entryFor: () => Promise.reject(new Error("a note must not open a session")),
    targetFor: () => undefined,
    registry: { list: () => [], peek: () => (secrets ? { secrets } : undefined) },
    workspace: { root: "/tmp/unused" },
    diagnostics: { write: (r: DiagnosticsRecord) => written.push(r) },
  } as unknown as ToolHost;
  registerCaptureReportDiagnosticsTools(host);
  const note = handlers.diagnostics_note;
  if (!note) throw new Error("diagnostics_note was not registered");
  return { note, written };
}

describe("diagnostics_note masking", () => {
  // Built from pieces so no credential-shaped literal sits in the source.
  const VALUE = ["note", "fixture", "7731"].join("-");

  it("replaces a registered value in the insight and ref with its alias", async () => {
    const secrets = new SecretRegistry();
    secrets.register({ name: "PW", value: VALUE });
    const { note, written } = diagnosticsNote(secrets);
    const res = await note({ insight: `login took ${VALUE} twice`, ref: `fill:${VALUE}` });
    const body = JSON.parse((res.content[0] as { text: string }).text) as { ok: boolean };
    expect(body.ok).toBe(true);
    expect(written).toHaveLength(1);
    expect(JSON.stringify(written[0])).not.toContain(VALUE);
    expect(written[0]).toMatchObject({ insight: "login took <PW> twice", ref: "fill:<PW>" });
  });

  it("writes the note as given when no session is open", async () => {
    const { note, written } = diagnosticsNote(null);
    await note({ insight: "plain text" });
    expect(written[0]).toMatchObject({ kind: "note", insight: "plain text" });
    expect(written[0]).not.toHaveProperty("ref");
  });

  it("refuses an escaping sessionId without writing", async () => {
    const { note, written } = diagnosticsNote(null);
    const res = await note({ insight: "bad session", session: "../../escape" });
    const body = JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      error?: string;
    };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/escape|workspace/i);
    expect(written).toHaveLength(0);
  });

  it.each([".", "a/b"])("refuses sessionId %s without writing", async (session) => {
    const { note, written } = diagnosticsNote(null);
    const res = await note({ insight: "bad session", session });
    const body = JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      error?: string;
    };
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/invalid sessionId/i);
    expect(written).toHaveLength(0);
  });

  it("sanitizes URLs and masks cross-session secrets when secrets capability is on", async () => {
    const otherSecrets = new SecretRegistry();
    const OTHER_VAL = ["other", "tok", "8842"].join("-");
    otherSecrets.register({ name: "OTHER_TOK", value: OTHER_VAL });
    const handlers: Record<string, Handler> = {};
    const written: DiagnosticsRecord[] = [];
    const host = {
      z,
      register: (name: string, _def: unknown, handler: Handler) => {
        handlers[name] = handler;
      },
      gateCheck: () => undefined,
      entryFor: () => Promise.reject(new Error("a note must not open a session")),
      targetFor: () => undefined,
      caps: { enabled: new Set(["secrets"]) },
      registry: {
        list: () => [{ id: "other-session", secrets: otherSecrets }],
        peek: () => undefined,
      },
      workspace: { root: "/tmp/unused" },
      diagnostics: { write: (r: DiagnosticsRecord) => written.push(r), serverStartIso: "s1" },
    } as unknown as ToolHost;
    registerCaptureReportDiagnosticsTools(host);
    const res = await handlers.diagnostics_note!({
      insight: `saw https://u:p@app.example.com/p?tok=123#frag and ${OTHER_VAL}`,
      ref: `https://app.example.com/cb?code=xyz ${OTHER_VAL}`,
    });
    const body = JSON.parse((res.content[0] as { text: string }).text) as { ok: boolean };
    expect(body.ok).toBe(true);
    expect(written).toHaveLength(1);
    const serialized = JSON.stringify(written[0]);
    expect(serialized).not.toContain(OTHER_VAL);
    expect(serialized).not.toContain("tok=123");
    expect(serialized).not.toContain("code=xyz");
    expect(serialized).not.toContain("u:p@");
    expect(written[0]).toMatchObject({
      insight: "saw https://app.example.com/p?…#… and <OTHER_TOK>",
      ref: "https://app.example.com/cb?… <OTHER_TOK>",
    });
  });
});

function diagnosticsReaders(records: DiagnosticsRecord[]): Record<string, Handler> {
  const handlers: Record<string, Handler> = {};
  const host = {
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      handlers[name] = handler;
    },
    gateCheck: () => undefined,
    entryFor: () => Promise.reject(new Error("must not open a session")),
    targetFor: () => undefined,
    registry: { list: () => [], peek: () => undefined },
    workspace: { root: "/tmp/unused" },
    diagnostics: { write: () => undefined, readAll: () => records },
  } as unknown as ToolHost;
  registerCaptureReportDiagnosticsTools(host);
  return handlers;
}

describe("diagnostics_search and diagnostics_report since validation", () => {
  const good: DiagnosticsRecord = {
    kind: "note",
    ts: "2026-06-08T12:00:00.000Z",
    sessionId: "s1",
    insight: "ok",
    category: "other",
    severity: "info",
  };
  const badTs: DiagnosticsRecord = {
    kind: "note",
    ts: "not-a-timestamp",
    sessionId: "s1",
    insight: "bad ts",
    category: "other",
    severity: "info",
  };

  it("refuses invalid since timestamps on both tools", async () => {
    const h = diagnosticsReaders([good]);
    for (const tool of ["diagnostics_search", "diagnostics_report"]) {
      const res = await h[tool]!({ since: "not-a-date" });
      const body = JSON.parse((res.content[0] as { text: string }).text) as {
        ok: boolean;
        error?: string;
      };
      expect(body.ok).toBe(false);
      expect(body.error).toMatch(/since/i);
    }
  });

  it("excludes records with invalid ts when since filter is set", async () => {
    const h = diagnosticsReaders([good, badTs]);
    const searchRes = await h.diagnostics_search!({ since: "2026-06-01T00:00:00.000Z" });
    const searchBody = JSON.parse((searchRes.content[0] as { text: string }).text) as {
      ok: boolean;
      records: DiagnosticsRecord[];
    };
    expect(searchBody.ok).toBe(true);
    expect(searchBody.records).toEqual([good]);

    const reportRes = await h.diagnostics_report!({
      format: "full",
      since: "2026-06-01T00:00:00.000Z",
    });
    const reportBody = JSON.parse((reportRes.content[0] as { text: string }).text) as {
      ok: boolean;
      summary: { notesByCategory: Record<string, number> };
      records: DiagnosticsRecord[];
    };
    expect(reportBody.ok).toBe(true);
    expect(reportBody.records).toEqual([good]);
    expect(reportBody.summary.notesByCategory).toEqual({ other: 1 });
  });
});

describe("export_playwright_script private write and cross-session masking", () => {
  it("writes 0600 files, refuses workspace root and symlink escapes, and masks cross-session secrets", async () => {
    const ws = mkdtempSync(join(tmpdir(), "browx-spec-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "browx-spec-out-"));
    try {
      const crossVal = ["cross", "spec", "4419"].join("-");
      const currentSecrets = new SecretRegistry();
      const otherSecrets = new SecretRegistry();
      otherSecrets.register({ name: "CROSS_KEY", value: crossVal });

      const rec = new Recorder();
      rec.start("flow-check");
      rec.record({ type: "fill", ref: "e1", value: crossVal }, "https://app.example/login", {
        selectorHint: '[data-testid="k"]',
        stability: "high",
      });

      const handlers: Record<string, Handler> = {};
      const host = {
        z,
        register: (name: string, _def: unknown, handler: Handler) => {
          handlers[name] = handler;
        },
        gateCheck: () => undefined,
        entryFor: async () => ({ id: "s1", recorder: rec, secrets: currentSecrets }),
        workspace: { root: ws },
        caps: { enabled: new Set(["secrets", "file-io"]) },
        registry: {
          list: () => [
            { id: "s1", secrets: currentSecrets },
            { id: "s2", secrets: otherSecrets },
          ],
          peek: () => undefined,
        },
        diagnostics: { write: () => undefined, readAll: () => [] },
        targetFor: () => ({ url: async () => "https://app.example/" }),
        egressFor: () => new EgressSanitiser(currentSecrets),
      } as unknown as ToolHost;
      registerCaptureReportDiagnosticsTools(host);
      const run = handlers.export_playwright_script!;

      // Workspace root itself is rejected.
      const rootRes = JSON.parse(((await run({ path: "." })).content[0] as { text: string }).text);
      expect(rootRes.ok).toBe(false);

      // Symlink escaping workspace is rejected.
      symlinkSync(outside, join(ws, "escape-dir"));
      const symRes = JSON.parse(
        ((await run({ path: "escape-dir/out.spec.ts" })).content[0] as { text: string }).text,
      );
      expect(symRes.ok).toBe(false);

      // Valid write uses private mode and masks cross-session secret.
      const okRes = JSON.parse(
        ((await run({ path: "specs/cross.spec.ts" })).content[0] as { text: string }).text,
      );
      expect(okRes.ok).toBe(true);
      const dest = join(ws, "specs", "cross.spec.ts");
      const content = readFileSync(dest, "utf8");
      expect(content).not.toContain(crossVal);
      expect(content).toContain("<CROSS_KEY>");
      if (process.platform !== "win32") {
        expect(statSync(dest).mode & 0o777).toBe(0o600);
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
