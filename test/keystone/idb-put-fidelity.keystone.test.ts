// idb_put value-fidelity keystone — drives the FULL server-handler path
// (Zod → handler → idbPut → real Chromium → IDB), then reads back via
// raw eval_js (NOT idb_get) to verify what's actually in the store.
//
// Adopter report 2026-06-08: idb_put({value:{hello:"world",...}}) appeared
// to write a JSON STRING to IDB, not the structured object. They confirmed
// by reading via eval_js and seeing typeof === 'string'. This keystone is
// the gate — if the bug exists it fails; if the page-side code path is
// actually correct then the test proves it for the record.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { startFixture, waitFor, type Fixture } from "./fixture.js";

type Handlers = Awaited<ReturnType<typeof createServer>>["handlers"];

const KEYSTONE_TIMEOUT = 120_000;

let fixture: Fixture;
let server: Awaited<ReturnType<typeof createServer>>;
let handlers: Handlers;
let workspace: string;
const savedEnv: Record<string, string | undefined> = {};

async function callJson<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const fn = handlers[name];
  if (!fn) throw new Error(`idb-put keystone: no handler "${name}"`);
  const res = await fn(args);
  const text = (res.content[0] as { text: string }).text;
  return JSON.parse(text) as T;
}

beforeAll(async () => {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("BROWX_") && k !== "BROWX_CHANNEL") {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
  }
  workspace = mkdtempSync(join(tmpdir(), "browx-idbput-ks-"));
  process.env.BROWX_WORKSPACE = workspace;
  // eval needed so we can bypass idb_get and read raw bytes.
  process.env.BROWX_CAPABILITIES = "read,navigation,action,human,eval";

  fixture = await startFixture();
  server = await createServer({ headless: true });
  handlers = server.handlers;
}, KEYSTONE_TIMEOUT);

afterAll(async () => {
  await server?.shutdown().catch(() => undefined);
  await fixture?.close().catch(() => undefined);
  delete process.env.BROWX_WORKSPACE;
  delete process.env.BROWX_CAPABILITIES;
  for (const [k, v] of Object.entries(savedEnv)) if (v !== undefined) process.env[k] = v;
  if (workspace) rmSync(workspace, { recursive: true, force: true });
}, KEYSTONE_TIMEOUT);

async function waitForSeed(session: string): Promise<void> {
  await waitFor(
    async () => {
      const r = await callJson<{ ok: boolean }>("verify_text", {
        session,
        selector: '[data-testid="storage-seed-state"]',
        text: "ready",
        exact: true,
      });
      return r.ok;
    },
    {
      timeoutMs: 10_000,
      intervalMs: 25,
      what: "idb-put keystone: storage seeding reaching 'ready'",
    },
  );
}

async function rawIdbRead(
  session: string,
  dbName: string,
  storeName: string,
  key: string,
): Promise<{ type: string; value: unknown }> {
  const r = await callJson<{
    ok: boolean;
    value?: { type: string; value: unknown };
    error?: string;
  }>("eval_js", {
    session,
    expr: `(async () => {
        const db = await new Promise((res, rej) => {
          const req = indexedDB.open(${JSON.stringify(dbName)});
          req.onsuccess = () => res(req.result);
          req.onerror = () => rej(req.error);
        });
        const tx = db.transaction(${JSON.stringify(storeName)}, 'readonly');
        const store = tx.objectStore(${JSON.stringify(storeName)});
        const v = await new Promise((res, rej) => {
          const req = store.get(${JSON.stringify(key)});
          req.onsuccess = () => res(req.result);
          req.onerror = () => rej(req.error);
        });
        db.close();
        return { type: typeof v, value: v };
      })()`,
  });
  if (!r.ok || !r.value) throw new Error(`raw read failed: ${r.error ?? "unknown"}`);
  return r.value;
}

describe("idb_put fidelity keystone — values must round-trip as structured objects, not JSON strings", () => {
  it.each([
    {
      name: "an object reads back as an object (not a JSON string)",
      key: "ks-fidelity-obj",
      value: { hello: "world", n: 42, nested: { a: [1, 2, 3] } },
      type: "object",
    },
    { name: "a number reads back as a number", key: "num", value: 42, type: "number" },
    { name: "a string reads back as a string", key: "str", value: "hello", type: "string" },
  ])(
    "idb_put writes $name via raw eval_js",
    async ({ key, value, type }) => {
      const session = `ks-idbput-${key}`;
      await callJson("open_session", { session, mode: "incognito" });
      await callJson("navigate", { session, url: `${fixture.url}/` });
      await waitForSeed(session);

      const put = await callJson<{ ok: boolean; error?: string }>("idb_put", {
        session,
        dbName: "app",
        storeName: "kv",
        key,
        value,
      });
      expect(put.ok).toBe(true);

      const raw = await rawIdbRead(session, "app", "kv", key);

      // Regression gate: if the page-side `var value = ...` double-stringifies,
      // an object comes back as `string` holding the JSON-encoded text.
      expect(raw.type).toBe(type);
      expect(raw.value).toEqual(value);

      await callJson("close_session", { session });
    },
    KEYSTONE_TIMEOUT,
  );

  it.each([
    {
      name: "surfaces a warnings[] entry when `value` arrives as a JSON-shaped STRING (MCP client double-encoding gotcha)",
      key: "ks-warn",
      value: '{"hello":"world","n":42}',
      warns: true,
    },
    {
      name: "does NOT surface the warning when `value` is a plain (non-JSON-shaped) string",
      key: "plain",
      value: "hello world",
      warns: false,
    },
  ])(
    "idb_put $name",
    async ({ key, value, warns }) => {
      const session = `ks-idbput-warn-${key}`;
      await callJson("open_session", { session, mode: "incognito" });
      await callJson("navigate", { session, url: `${fixture.url}/` });
      await waitForSeed(session);

      const r = await callJson<{ ok: boolean; warnings?: string[] }>("idb_put", {
        session,
        dbName: "app",
        storeName: "kv",
        key,
        value,
      });
      expect(r.ok).toBe(true);
      // The warning fires only for {/[ -shaped strings that JSON-parse to an
      // object or array. Either way the string is stored verbatim.
      if (warns) {
        expect(r.warnings!.some((w) => w.toLowerCase().includes("json-encoded string"))).toBe(true);
      } else {
        expect(r.warnings).toBeUndefined();
      }
      const raw = await rawIdbRead(session, "app", "kv", key);
      expect(raw.type).toBe("string");
      expect(raw.value).toBe(value);

      await callJson("close_session", { session });
    },
    KEYSTONE_TIMEOUT,
  );
});
