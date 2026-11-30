// Keystone: repeated fresh persistent and incognito launches on Chromium and
// Firefox. Verifies each newly opened session reports a single page (the
// browser's blank startup tab was closed on persistent launch) and completes
// its first navigate to the local fixture with `navigation.changed === true`.

import { it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { startFixture, type Fixture } from "./fixture.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";

const KEYSTONE_TIMEOUT = 180_000;
const SESSIONS_PER_MODE = 8;

type Server = Awaited<ReturnType<typeof createServer>>;

interface Opened {
  ok: boolean;
  code?: string;
  error?: string;
}

interface ListedSessions {
  sessions: Array<{ id: string; mode: string; engine: string; pages: number | null }>;
}

interface NavigateResult {
  ok: boolean;
  error?: string | null;
  failure?: { source: string; hint?: string };
  warnings?: ReadonlyArray<string>;
  navigation?: { changed?: boolean; [key: string]: unknown };
  network?: { summary?: unknown };
}

async function callJson<T>(server: Server, name: string, args: Record<string, unknown>) {
  const fn = server.handlers[name];
  if (!fn) throw new Error(`keystone: no handler "${name}"`);
  const res = await fn(args);
  return JSON.parse((res.content[0] as { text: string }).text) as T;
}

/** Clear every BROWX_ variable; `restore` puts them back. */
function isolatedEnv(): { restore: () => void } {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_")) {
      saved[k] = process.env[k];
      delete process.env[k];
    }
  }
  return {
    restore: () => {
      for (const k of Object.keys(process.env)) if (k.startsWith("BROWX_")) delete process.env[k];
      for (const [k, v] of Object.entries(saved)) if (v !== undefined) process.env[k] = v;
    },
  };
}

async function runFreshSessions(
  server: Server,
  fixture: Fixture,
  mode: "persistent" | "incognito",
  prefix: string,
): Promise<void> {
  for (let i = 1; i <= SESSIONS_PER_MODE; i++) {
    const session = `${prefix}-${mode}-${i}`;
    const openArgs: Record<string, unknown> =
      mode === "persistent" ? { session, mode, profile: session } : { session, mode };
    const opened = await callJson<Opened>(server, "open_session", openArgs);
    expect(opened.ok, `${session}: ${opened.error ?? "open_session failed"}`).toBe(true);
    try {
      const listed = await callJson<ListedSessions>(server, "list_sessions", {});
      const entry = listed.sessions.find((s) => s.id === session);
      expect(entry?.pages, `${session}: expected 1 open page after launch`).toBe(1);

      const nav = await callJson<NavigateResult>(server, "navigate", {
        session,
        url: `${fixture.url}/`,
      });
      const diag = JSON.stringify({
        session,
        error: nav.error,
        failure: nav.failure,
        warnings: nav.warnings,
        navigation: nav.navigation,
        network: nav.network?.summary,
      });
      expect(nav.ok, diag).toBe(true);
      expect(nav.navigation?.changed, diag).toBe(true);
    } finally {
      await callJson(server, "close_session", { session }).catch(() => undefined);
    }
  }
}

gatedDescribe(engineGate("chromium"))("startup tab on Chromium (bundled)", () => {
  let fixture: Fixture;
  let server: Server;
  let workspace: string;
  let env: { restore: () => void };

  beforeAll(async () => {
    env = isolatedEnv();
    workspace = mkdtempSync(join(tmpdir(), "browx-startup-cr-ks-"));
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CHANNEL = "chromium";
    fixture = await startFixture();
    server = await createServer({ headless: true });
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
    await fixture?.close().catch(() => undefined);
    env?.restore();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  }, KEYSTONE_TIMEOUT);

  it(
    "launches 8 persistent sessions with 1 page each and commits the first navigate",
    async () => {
      await runFreshSessions(server, fixture, "persistent", "cr");
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "launches 8 incognito sessions with 1 page each and commits the first navigate",
    async () => {
      await runFreshSessions(server, fixture, "incognito", "cr");
    },
    KEYSTONE_TIMEOUT,
  );
});

gatedDescribe(engineGate("firefox"))("startup tab on Firefox", () => {
  let fixture: Fixture;
  let server: Server;
  let workspace: string;
  let env: { restore: () => void };

  beforeAll(async () => {
    env = isolatedEnv();
    workspace = mkdtempSync(join(tmpdir(), "browx-startup-ff-ks-"));
    process.env.BROWX_WORKSPACE = workspace;
    fixture = await startFixture();
    server = await createServer({ headless: true, browserType: "firefox" });
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await server?.shutdown().catch(() => undefined);
    await fixture?.close().catch(() => undefined);
    env?.restore();
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  }, KEYSTONE_TIMEOUT);

  it(
    "launches 8 persistent sessions with 1 page each and commits the first navigate",
    async () => {
      await runFreshSessions(server, fixture, "persistent", "ff");
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "launches 8 incognito sessions with 1 page each and commits the first navigate",
    async () => {
      await runFreshSessions(server, fixture, "incognito", "ff");
    },
    KEYSTONE_TIMEOUT,
  );
});
