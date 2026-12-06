// The operator channel is decided by the start-time environment. A saved
// `capabilities` list in config.json neither strips it nor turns it on, and
// `get_config` and `set_config` report and accept capabilities the same way
// they did, with the channel counted as part of the live set when it is open.
//
// Each case builds a real server in a hermetic workspace against a fake daemon
// on a real Unix socket. Nothing here opens a browser.

import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { startFakeDaemon, type FakeDaemon } from "../../src/helper/__fixtures__/operator-daemon.js";

type Server = Awaited<ReturnType<typeof createServer>>;

const DEFAULTS = "read,navigation,action,human";
const KEYS = [
  "BROWX_CAPABILITIES",
  "BROWX_WORKSPACE",
  "BROWX_OPERATOR_SOCKET",
  "BROWX_OPERATOR_TOKEN",
] as const;

let server: Server | null = null;
let daemon: FakeDaemon | null = null;

afterEach(async () => {
  await server?.shutdown().catch(() => undefined);
  server = null;
  await daemon?.close();
  daemon = null;
});

async function start(opts: {
  envCaps: string;
  savedCaps: string[];
  handOver: boolean;
}): Promise<{ server: Server; daemon: FakeDaemon }> {
  daemon = await startFakeDaemon();
  const ws = mkdtempSync(join(tmpdir(), "browxai-op-ceiling-"));
  writeFileSync(
    join(ws, "config.json"),
    JSON.stringify({ user: { capabilities: opts.savedCaps } }),
  );
  const previous = KEYS.map((k) => process.env[k]);
  process.env.BROWX_CAPABILITIES = opts.envCaps;
  process.env.BROWX_WORKSPACE = ws;
  if (opts.handOver) {
    process.env.BROWX_OPERATOR_SOCKET = daemon.socketPath;
    process.env.BROWX_OPERATOR_TOKEN = daemon.token;
  }
  try {
    server = await createServer({ headless: true });
  } finally {
    KEYS.forEach((k, i) => {
      const v = previous[i];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    });
  }
  return { server, daemon };
}

function body(result: {
  content: Array<{ type: string; text?: string }>;
}): Record<string, unknown> {
  const first = result.content[0];
  return JSON.parse(first && "text" in first ? (first.text ?? "{}") : "{}") as Record<
    string,
    unknown
  >;
}

async function liveCapabilities(s: Server): Promise<Record<string, unknown>> {
  return body(await s.handlers.get_config!({}));
}

describe("operator-channel follows the start-time environment", () => {
  it("opens when BROWX_CAPABILITIES names it and the saved list leaves it out", async () => {
    const { server: s, daemon: d } = await start({
      envCaps: `${DEFAULTS},operator-channel`,
      savedCaps: DEFAULTS.split(","),
      handOver: true,
    });
    await vi.waitFor(() => expect(d.authenticated).toBe(1), { timeout: 3_000 });
    const got = await liveCapabilities(s);
    const config = got.config as { capabilities: string[] };
    expect(config.capabilities).toContain("operator-channel");
    // The saved list does not narrow it after a restart either, so nothing is pending.
    expect(got.capabilitiesPendingRestart).toBeUndefined();
  });

  it("set_config narrows the saved list without touching the open channel", async () => {
    const { server: s, daemon: d } = await start({
      envCaps: `${DEFAULTS},operator-channel`,
      savedCaps: DEFAULTS.split(","),
      handOver: true,
    });
    await vi.waitFor(() => expect(d.authenticated).toBe(1), { timeout: 3_000 });
    const narrowed = body(
      await s.handlers.set_config!({ scope: "user", patch: { capabilities: ["read"] } }),
    );
    expect(narrowed.error).toBeUndefined();
    const widened = body(
      await s.handlers.set_config!({ scope: "user", patch: { capabilities: ["read", "eval"] } }),
    );
    expect(widened.error).toBe("capabilities-not-widenable");
    expect(widened.widening).toEqual(["eval"]);
    const config = (await liveCapabilities(s)).config as { capabilities: string[] };
    expect(config.capabilities).toContain("operator-channel");
    expect(d.connections).toBe(1);
  });

  it("stays closed when only the saved list names it", async () => {
    const { server: s, daemon: d } = await start({
      envCaps: DEFAULTS,
      savedCaps: [...DEFAULTS.split(","), "operator-channel"],
      handOver: true,
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(d.connections).toBe(0);
    const config = (await liveCapabilities(s)).config as { capabilities: string[] };
    expect(config.capabilities).not.toContain("operator-channel");
    const widened = body(
      await s.handlers.set_config!({
        scope: "user",
        patch: { capabilities: ["read", "operator-channel"] },
      }),
    );
    expect(widened.error).toBe("capabilities-not-widenable");
  });

  it("starts with the channel closed when the saved list leaves it out and nothing is handed over", async () => {
    const { server: s, daemon: d } = await start({
      envCaps: `${DEFAULTS},operator-channel`,
      savedCaps: DEFAULTS.split(","),
      handOver: false,
    });
    expect(d.connections).toBe(0);
    const config = (await liveCapabilities(s)).config as { capabilities: string[] };
    expect(config.capabilities).not.toContain("operator-channel");
  });
});
