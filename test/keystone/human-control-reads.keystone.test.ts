// The in-page `await_human` control through the MCP handlers, on an attached
// headless Chrome (the only engine where the test can reach the same tab as
// the server and click it as a person).
//
//   - `await_human` draws the control in the session's leased tab and nowhere
//     else: a neighbour tab in the same browser has no host.
//   - While it waits, the agent's reads do not see it: `snapshot` (also with
//     `includeShadow:"closed"`), `find`, `text_search`, and `dom_export` carry
//     no trace of it, and a `screenshot` is byte-identical to the one taken
//     before the prompt, while the page itself does show it.
//   - A person's real click on Done ends the wait with `timedOut:false`, and
//     the host is gone afterwards.

import { it, expect, beforeAll, afterAll } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer as createHttp, type Server } from "node:http";
import { createServer as createSocket, type AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { createServer } from "../../src/server.js";
import { waitFor } from "./fixture.js";
import { engineGate, gatedDescribe } from "./keystone-gate.js";
import { armedState, controlState, press, stillPending } from "./support/human-control-person.js";

const KEYSTONE_TIMEOUT = 120_000;
const chromeGate = engineGate("chromium");
const describeAttached = gatedDescribe(chromeGate);
const isWorld = (name: string): boolean => name.startsWith("browxai-");

const LOGIN = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>login</title></head>
<body style="margin:0;background:#fff"><main><h1>Welcome back</h1>
<form onsubmit="return false"><label for="email">Email</label><input id="email" type="email">
<button type="submit">Sign in</button></form></main></body></html>`;

type Server_ = Awaited<ReturnType<typeof createServer>>;
type Json = Record<string, unknown>;

let http: Server;
let base = "";
const savedEnv: Record<string, string | undefined> = {};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createSocket();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

describeAttached("in-page await_human control through MCP (attached Chrome)", () => {
  let chrome: ChildProcess;
  let profileDir: string;
  let workspace: string;
  let server: Server_;
  let observer: Browser;

  const raw = (name: string, args: Json) => server.handlers[name]!(args);
  const call = async <T = Json>(name: string, args: Json): Promise<T> => {
    const res = await raw(name, args);
    return JSON.parse((res.content[0] as { text: string }).text) as T;
  };
  const text = async (name: string, args: Json): Promise<string> =>
    ((await raw(name, args)).content[0] as { text: string }).text;
  const image = async (session: string): Promise<string> => {
    const res = await raw("screenshot", { session });
    const item = (res.content as Array<{ type: string; data?: string }>).find(
      (c) => c.type === "image",
    );
    if (!item?.data) throw new Error("screenshot returned no image");
    return item.data;
  };

  beforeAll(async () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    }
    savedEnv.LC_ALL = process.env.LC_ALL;
    process.env.LC_ALL = "en_US.UTF-8";
    workspace = mkdtempSync(join(tmpdir(), "browx-control-reads-"));
    process.env.BROWX_WORKSPACE = workspace;
    process.env.BROWX_CAPABILITIES =
      "read,navigation,action,human,byob-attach,self-approval,file-io";
    http = createHttp((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(LOGIN);
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    profileDir = mkdtempSync(join(tmpdir(), "browx-control-reads-profile-"));
    const port = await freePort();
    const endpoint = `http://127.0.0.1:${port}`;
    chrome = spawn(
      chromeGate.path,
      [
        "--headless=new",
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--remote-allow-origins=*",
        "--no-sandbox",
        "--disable-dev-shm-usage",
        "--window-size=1000,700",
        "about:blank",
      ],
      { stdio: ["ignore", "ignore", "ignore"] },
    );
    await waitFor(
      async () => {
        try {
          return (await fetch(`${endpoint}/json/version`)).ok;
        } catch {
          return false;
        }
      },
      { timeoutMs: 30_000, what: "attached Chrome CDP port" },
    );
    server = await createServer({ attachCdp: endpoint, headless: true });
    observer = await chromium.connectOverCDP(endpoint);
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await observer?.close().catch(() => undefined);
    await server?.shutdown().catch(() => undefined);
    if (chrome && chrome.exitCode === null) {
      const exited = new Promise((r) => chrome.once("exit", r));
      chrome.kill();
      await exited;
    }
    await new Promise<void>((r) => http?.close(() => r()));
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (workspace) rmSync(workspace, { recursive: true, force: true });
    if (profileDir) rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 });
  }, KEYSTONE_TIMEOUT);

  async function pageWith(marker: string): Promise<Page> {
    let hit: Page | undefined;
    await waitFor(
      () => {
        hit = observer
          .contexts()
          .flatMap((c) => c.pages())
          .find((p) => p.url().includes(marker));
        return hit !== undefined;
      },
      { timeoutMs: 5_000, what: `page with ${marker}` },
    );
    return hit!;
  }

  const hostTag = (page: Page): Promise<string | null> =>
    page.evaluate(() => document.querySelector("html > [popover]")?.localName ?? null);

  it(
    "shows in the leased tab only, stays out of every read, and a real click answers",
    async () => {
      const session = "control-reads";
      await call("open_session", { session, mode: "attached" });
      await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 600 });
      await call("navigate", { session, url: `${base}/login?ks=leased` });
      await call("approve_actions", { scopes: ["byob_action"], ttlSeconds: 1 });
      const page = await pageWith("ks=leased");
      const neighbour = await page.context().newPage();
      await neighbour.goto(`${base}/login?ks=neighbour`);
      await page.bringToFront();

      const before = await image(session);
      const waiting = call<{ timedOut: boolean; value: unknown; error?: string }>("await_human", {
        session,
        kind: "acknowledge",
        prompt: "keystone reads: finish signing in",
        timeoutMs: 60_000,
      });
      await armedState(page, isWorld);
      const tag = await hostTag(page);
      expect(tag, "the leased tab shows the control").toMatch(/^[a-z][0-9a-f]{6}-[0-9a-f]{8}$/);
      expect(await hostTag(neighbour), "a neighbour tab shows nothing").toBeNull();
      expect(await controlState(neighbour, isWorld)).toBeNull();

      const tree = await text("snapshot", { session });
      expect(tree).toContain("Sign in");
      const closed = await text("snapshot", { session, includeShadow: "closed" });
      for (const out of [tree, closed]) {
        for (const word of ["Done", "Cancel", "keystone reads", "Browxai", "waiting for you"]) {
          expect(out, `snapshot leaks "${word}"`).not.toContain(word);
        }
      }
      const found = await call<{ candidates?: Array<{ name?: string }> }>("find", {
        session,
        query: "Done button",
      });
      expect((found.candidates ?? []).map((c) => c.name)).not.toContain("Done");
      for (const needle of ["Done", "keystone reads"]) {
        const hits = await call<{ count: number }>("text_search", { session, text: needle });
        expect(hits.count, `text_search finds "${needle}"`).toBe(0);
      }
      const dump = await call<{ ok: boolean; path: string }>("dom_export", { session });
      expect(dump.ok).toBe(true);
      const html = readFileSync(dump.path, "utf8");
      expect(html).toContain("Welcome back");
      expect(html).not.toContain(`<${tag!}`);

      const during = await image(session);
      expect(during, "the agent's screenshot hides the control").toBe(before);
      const seenByPerson = (await page.screenshot()).toString("base64");
      expect(seenByPerson, "the page itself shows it").not.toBe(before);
      expect(await stillPending(waiting, 200)).toBe("pending");

      await press(page, isWorld, "Done");
      const result = await waiting;
      expect(result).toMatchObject({ kind: "acknowledge", value: null, timedOut: false });
      expect(await hostTag(page)).toBeNull();
      await neighbour.close();
    },
    KEYSTONE_TIMEOUT,
  );
});
