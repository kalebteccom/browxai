// Pending-prompt hold keystone. Real Chromium through the MCP handlers.
//
// While `await_human` waits on a session, the agent's own input must not reach
// that session: a Playwright click is trusted input, so it could press a
// control meant for the person. The session's action, navigation and script
// tools refuse with `human-prompt-pending`, directly and as `batch` inner
// calls; reads still run; another session is untouched. Cancelling the wait
// (the MCP cancel path) lifts the hold, which also proves the cancel removed
// the pending prompt on the server.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createServer as createHttp, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { waitFor } from "./fixture.js";

const KEYSTONE_TIMEOUT = 120_000;

const PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>sign in</title></head>
<body><button data-testid="done" onclick="document.getElementById('out').textContent='Clicked'">Done</button>
<input data-testid="field"><output id="out">Untouched</output>
<button data-testid="late" style="display:none" onclick="document.getElementById('out').textContent='Late clicked'">Late</button>
</body></html>`;

const REVEAL = "document.querySelector('[data-testid=late]').style.display = 'block'";

const stderrLog: string[] = [];
const realStderrWrite = process.stderr.write.bind(process.stderr);
const savedEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => k.startsWith("BROWX_") && k !== "BROWX_CHANNEL"),
);

type Server_ = Awaited<ReturnType<typeof createServer>>;
type Json = Record<string, unknown>;

describe("pending-prompt hold on a managed session", () => {
  let http: Server;
  let base: string;
  let workspace: string;
  let server: Server_;

  const call = async (name: string, args: Json, signal?: AbortSignal): Promise<Json> => {
    const fn = server.wireHandlers[name];
    if (!fn) throw new Error(`human-hold keystone: no handler "${name}"`);
    const res = await fn(args, { signal });
    const text = (res.content[0] as { text: string }).text;
    // `snapshot` answers in its own text format, every other tool in JSON.
    return text.startsWith("{") ? (JSON.parse(text) as Json) : { text };
  };

  beforeAll(async () => {
    process.stderr.write = (chunk: unknown, ...rest: unknown[]) => {
      stderrLog.push(String(chunk));
      return (realStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    };
    http = createHttp((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(PAGE);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    for (const k of Object.keys(process.env))
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
    workspace = mkdtempSync(join(tmpdir(), "browx-human-hold-"));
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES = "read,navigation,action,human,eval";
    server = await createServer({ headless: true });
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    process.stderr.write = realStderrWrite;
    await server?.shutdown().catch(() => undefined);
    await new Promise<void>((r) => http.close(() => r()));
    if (workspace) rmSync(workspace, { recursive: true, force: true });
    for (const k of Object.keys(process.env))
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
    Object.assign(process.env, savedEnv);
  }, KEYSTONE_TIMEOUT);

  it(
    "input, navigation and script tools refuse while await_human waits; reads run",
    async () => {
      for (const session of ["held", "other"]) {
        await call("open_session", { session, mode: "incognito" });
        expect((await call("navigate", { session, url: `${base}/login` })).ok).toBe(true);
      }
      const ac = new AbortController();
      const logged = stderrLog.length;
      const waiting = call(
        "await_human",
        { session: "held", prompt: "Sign in, then press Done", timeoutMs: 600_000 },
        ac.signal,
      );
      await waitFor(
        () => stderrLog.slice(logged).some((l) => l.includes("await_human (acknowledge)")),
        { timeoutMs: 10_000, what: "the prompt on stderr" },
      );

      const done = '[data-testid="done"]';
      const attempts: Array<[string, Json]> = [
        ["click", { session: "held", selector: done }],
        ["press", { session: "held", key: "Enter" }],
        ["fill", { session: "held", selector: '[data-testid="field"]', value: "x" }],
        ["navigate", { session: "held", url: `${base}/elsewhere` }],
        ["eval_js", { session: "held", expr: "document.title = 'pwned'" }],
      ];
      for (const [tool, args] of attempts) {
        const r = await call(tool, args);
        expect(r.ok, `${tool} must refuse`).toBe(false);
        expect(String(r.error), tool).toMatch(/^human-prompt-pending:/);
        expect(r.humanKind).toBe("acknowledge");
      }

      // The same tools as batch inner calls.
      const batch = (await call("batch", {
        calls: [{ tool: "click", args: { session: "held", selector: done } }],
      })) as { results?: Array<{ ok: boolean; error?: string; result?: unknown }> };
      expect(JSON.stringify(batch)).toContain("human-prompt-pending");

      // Reads still run, and show the page untouched.
      const snap = await call("snapshot", { session: "held" });
      expect(String(snap.text ?? "")).toContain("Done");
      const text = await call("text_search", { session: "held", text: "Untouched" });
      expect(JSON.stringify(text)).toContain("Untouched");

      // Another session is not held.
      expect((await call("click", { session: "other", selector: done })).ok).toBe(true);

      // Cancelling the wait lifts the hold.
      ac.abort();
      const ended = await waiting;
      expect(String(ended.error)).toMatch(/^human-cancelled:/);
      const after = await call("click", { session: "held", selector: done });
      expect(after.ok, JSON.stringify(after)).toBe(true);
      expect(
        JSON.stringify(await call("text_search", { session: "held", text: "Clicked" })),
      ).toContain("Clicked");
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "await_human refuses with session-busy while a held click is still waiting, and asks nobody",
    async () => {
      const session = "busy";
      await call("open_session", { session, mode: "incognito" });
      await call("navigate", { session, url: `${base}/login` });
      const late = '[data-testid="late"]';
      const clicking = call("click", { session, selector: late, timeoutMs: 30_000 });
      const logged = stderrLog.length;
      const r = await call("await_human", { session, prompt: "busy prompt", timeoutMs: 60_000 });
      expect(r).toMatchObject({ value: null, timedOut: false });
      expect(String(r.error)).toMatch(/^session-busy:/);
      expect(r.aborted).toBeUndefined();
      expect(stderrLog.slice(logged).some((l) => l.includes("busy prompt"))).toBe(false);
      expect(JSON.stringify(await call("text_search", { session, text: "Untouched" }))).toContain(
        "Untouched",
      );
      // No prompt is pending, so the agent's own call goes on as before.
      await call("eval_js", { session, expr: REVEAL });
      expect((await clicking).ok).toBe(true);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a cancel while await_human waits out a held click ends it at once, and asks nobody",
    async () => {
      const session = "cancel-busy";
      await call("open_session", { session, mode: "incognito" });
      await call("navigate", { session, url: `${base}/login` });
      const clicking = call("click", {
        session,
        selector: '[data-testid="late"]',
        timeoutMs: 30_000,
      });
      const logged = stderrLog.length;
      const ac = new AbortController();
      const t0 = Date.now();
      const waiting = call(
        "await_human",
        { session, prompt: "cancelled prompt", timeoutMs: 60_000 },
        ac.signal,
      );
      ac.abort();
      const r = await waiting;
      expect(Date.now() - t0, "no 2 s busy wait after the cancel").toBeLessThan(1_500);
      expect(r).toMatchObject({ value: null, timedOut: false, aborted: true });
      expect(String(r.error)).toMatch(/^human-cancelled:/);
      expect(stderrLog.slice(logged).some((l) => l.includes("cancelled prompt"))).toBe(false);
      expect(stderrLog.slice(logged).some((l) => l.includes("shows a panel"))).toBe(false);
      await call("eval_js", { session, expr: REVEAL });
      expect((await clicking).ok).toBe(true);
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "await_human waits for a held click that finishes soon, and asks only after it ended",
    async () => {
      const session = "soon";
      await call("open_session", { session, mode: "incognito" });
      await call("navigate", { session, url: `${base}/login` });
      let clickDone = false;
      const clicking = call("click", {
        session,
        selector: '[data-testid="late"]',
        timeoutMs: 30_000,
      }).then((r) => {
        clickDone = true;
        return r;
      });
      const logged = stderrLog.length;
      const ac = new AbortController();
      const waiting = call(
        "await_human",
        { session, prompt: "soon prompt", timeoutMs: 60_000 },
        ac.signal,
      );
      // The element becomes clickable while await_human is still waiting to start.
      await call("eval_js", { session, expr: REVEAL });
      await waitFor(() => stderrLog.slice(logged).some((l) => l.includes("soon prompt")), {
        timeoutMs: 10_000,
        what: "the prompt once the click ended",
      });
      expect(clickDone, "the click ended before the person was asked").toBe(true);
      expect((await clicking).ok).toBe(true);
      // From here the session is the person's.
      const refused = await call("click", { session, selector: '[data-testid="done"]' });
      expect(String(refused.error)).toMatch(/^human-prompt-pending:/);
      ac.abort();
      expect(await waiting).toMatchObject({ aborted: true, timedOut: false });
    },
    KEYSTONE_TIMEOUT,
  );

  it(
    "a timed-out prompt lifts the hold too",
    async () => {
      const r = await call("await_human", { session: "held", prompt: "quick", timeoutMs: 500 });
      expect(r.timedOut).toBe(true);
      expect(
        (await call("click", { session: "held", selector: '[data-testid="done"]' })).ok,
        "no hold left after a timeout",
      ).toBe(true);
    },
    KEYSTONE_TIMEOUT,
  );
});
