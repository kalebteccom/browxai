// Repeated fresh launches, shared by the startup-tab keystones. Each newly opened
// session reports a single page (the browser's blank startup tab was closed on
// persistent launch) and completes its first navigate to the local fixture with
// `navigation.changed === true`. The launches in each mode overlap, a few at a
// time (LAUNCH_LANES).

import { it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../../src/server.js";
import { startFixture, type Fixture } from "../fixture.js";
import { engineGate, gatedDescribe } from "../keystone-gate.js";
import { useMemoryTmp } from "./memory-tmp.js";

const KEYSTONE_TIMEOUT = 180_000;
const SESSIONS_PER_MODE = 8;
/** Concurrent launches per mode. A Chromium session mostly waits for its page to
 *  settle, so four overlap at little cost. A cold Firefox launch is CPU work: with
 *  three lanes on a loaded CI box the step after the launch took up to 9 s, and
 *  the first navigate in it has a 5 s default deadline, so Firefox keeps two. */
const LAUNCH_LANES = { chromium: 4, firefox: 2 } as const;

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

async function runFreshSession(
  server: Server,
  fixture: Fixture,
  mode: "persistent" | "incognito",
  session: string,
): Promise<void> {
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

/** Run the SESSIONS_PER_MODE fresh launches over the engine's LAUNCH_LANES.
 *  Each session still gets its own browser launch (and its own profile in
 *  persistent mode), its own page count check and its own first navigate. The
 *  launches dominate this file's time, so overlapping them cuts the wall time
 *  without dropping a launch. Every lane runs to the end before the first
 *  failure is rethrown, so no session outlives the test. */
async function runFreshSessions(
  server: Server,
  fixture: Fixture,
  mode: "persistent" | "incognito",
  engine: keyof typeof LAUNCH_LANES,
): Promise<void> {
  let next = 1;
  const lane = async (): Promise<void> => {
    while (next <= SESSIONS_PER_MODE) {
      const i = next++;
      await runFreshSession(server, fixture, mode, `${engine}-${mode}-${i}`);
    }
  };
  const results = await Promise.allSettled(Array.from({ length: LAUNCH_LANES[engine] }, lane));
  const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failed) throw failed.reason;
}

/** One keystone: SESSIONS_PER_MODE fresh launches of `engine` in each of `modes`. */
export function startupTabKeystone(
  engine: keyof typeof LAUNCH_LANES,
  modes: ReadonlyArray<"persistent" | "incognito">,
): void {
  gatedDescribe(engineGate(engine))(`startup tab on ${engine}`, () => {
    let fixture: Fixture;
    let server: Server;
    let workspace: string;
    let env: { restore: () => void };
    let restoreTmp: () => void = () => undefined;

    beforeAll(async () => {
      restoreTmp = useMemoryTmp();
      env = isolatedEnv();
      workspace = mkdtempSync(join(tmpdir(), `browx-startup-${engine}-ks-`));
      process.env.BROWX_WORKSPACE = workspace;
      if (engine === "chromium") process.env.BROWX_CHANNEL = "chromium";
      fixture = await startFixture();
      server = await createServer({ headless: true, browserType: engine });
    }, KEYSTONE_TIMEOUT);

    afterAll(async () => {
      restoreTmp();
      await server?.shutdown().catch(() => undefined);
      await fixture?.close().catch(() => undefined);
      env?.restore();
      if (workspace) rmSync(workspace, { recursive: true, force: true });
    }, KEYSTONE_TIMEOUT);

    for (const mode of modes) {
      it(
        `launches ${SESSIONS_PER_MODE} ${mode} sessions with 1 page each and commits the first navigate`,
        async () => {
          await runFreshSessions(server, fixture, mode, engine);
        },
        KEYSTONE_TIMEOUT,
      );
    }
  });
}
