// Egress guard keystone for the extensions rebuild. `extensions_install`
// relaunches the browser, and the relaunched browser has to carry the guard
// again. A headed persistent session on Playwright's bundled Chromium, since
// extensions need both; it skips where there is no display.

import { afterAll, beforeAll, expect, it } from "vitest";
import { createServer as createHttpServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { gatedDescribe, hostGate } from "./keystone-gate.js";
import { waitFor } from "./fixture.js";

const KEYSTONE_TIMEOUT = 120_000;
const hasDisplay =
  process.platform === "darwin" || process.platform === "win32" || !!process.env.DISPLAY;
const describeWithDisplay = gatedDescribe(
  hostGate(hasDisplay, "a headed extension session needs a display (no DISPLAY set)"),
);

const hits: Record<string, number> = {};
let server: Server;
let port = 0;
let workspace: string;
const savedEnv: Record<string, string | undefined> = {};

type Booted = Awaited<ReturnType<typeof createServer>>;

describeWithDisplay("egress guard after an extensions rebuild", () => {
  let booted: Booted;
  const session = "ks-egress-rebuild";
  const call = async (name: string, args: Record<string, unknown>) => {
    const res = await booted.handlers[name]!({ session, ...args });
    return JSON.parse((res.content[0] as { text: string }).text) as {
      ok: boolean;
      error?: string;
      warnings?: string[];
      count?: number;
    };
  };

  beforeAll(async () => {
    for (const k of Object.keys(process.env)) {
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
        savedEnv[k] = process.env[k];
        delete process.env[k];
      }
    }
    workspace = mkdtempSync(join(tmpdir(), "browx-egress-rebuild-"));
    const ext = join(workspace, "extensions", "noop");
    mkdirSync(ext, { recursive: true });
    writeFileSync(
      join(ext, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: "egress noop", version: "1.0.0" }),
    );
    server = createHttpServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://x");
      if (u.pathname.startsWith("/hit/")) {
        const name = u.pathname.slice(5);
        hits[name] = (hits[name] ?? 0) + 1;
      }
      const t = JSON.stringify(u.searchParams.get("t") ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>r</title></head><body><p id="out">rebuild-page</p><script>fetch(${t}, { mode: "no-cors" }).then(() => { out.textContent = ["fetch", "done"].join("-"); }, () => { out.textContent = ["fetch", "failed"].join("-"); });</script></body></html>`,
      );
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
    Object.assign(process.env, {
      BROWX_WORKSPACE: workspace,
      BROWX_CAPABILITIES: "read,navigation,action,human,extensions",
      BROWX_DENY_PRIVATE_NETWORK: "1",
      BROWX_EGRESS_ALLOW_HOSTS: "127.0.0.1",
    });
    booted = await createServer({ headless: false });
    const opened = await call("open_session", {
      mode: "persistent",
      profile: "egress-rebuild",
      channel: "chromium",
    });
    expect(opened.ok).toBe(true);
  }, KEYSTONE_TIMEOUT);

  afterAll(async () => {
    await booted?.shutdown().catch(() => undefined);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    for (const k of Object.keys(process.env))
      if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") delete process.env[k];
    for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
    if (workspace) rmSync(workspace, { recursive: true, force: true });
  }, KEYSTONE_TIMEOUT);

  it(
    "refuses an internal host after extensions_install relaunched the browser",
    async () => {
      const installed = await call("extensions_install", { path: "extensions/noop" });
      expect(installed.ok).toBe(true);
      const target = encodeURIComponent(`http://localhost:${port}/hit/after-rebuild`);
      const opened = await call("navigate", { url: `http://127.0.0.1:${port}/?t=${target}` });
      expect(opened.ok).toBe(true);
      await waitFor(
        async () =>
          ((await call("text_search", { text: "fetch-failed", includeHidden: true })).count ?? 0) >=
          1,
        { what: "the refused fetch" },
      );
      expect(hits["after-rebuild"] ?? 0).toBe(0);
    },
    KEYSTONE_TIMEOUT,
  );
});
