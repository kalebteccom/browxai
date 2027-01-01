// The `native-desktop` capability keystone (RFC 0016 sections 8.1 and 12.1),
// against a real `createServer`, with no desktop, no helper and no browser.
//
//   1. A default server refuses the five `desktop_*` tools and `open_session` on
//      each desktop kind with `requiredCapability:"native-desktop"`, and opens no
//      session.
//   2. With the capability on, `open_session` still refuses: on another OS with
//      `<kind>-os-unsupported`, on this OS with no allowlist with
//      `desktop-app-not-allowlisted`, and with an allowlist with
//      `<kind>-helper-missing`, because this build ships no helper.
//
// Every refusal fires before a browser could start, so this runs in the default
// `pnpm test` lane. The tool refusal on a browser session, which needs Chromium,
// is in `test/keystone/native-desktop.keystone.test.ts`.

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../../src/server.js";
import { toolCapabilityMap } from "../../src/util/capabilities.js";
import { DESKTOP_ENGINE_FOR, desktopPlatformOf } from "../../src/engine/index.js";

type Server = Awaited<ReturnType<typeof createServer>>;

const DEFAULT_SET = "read,navigation,action,human";
const KINDS = ["macos-app", "windows-app", "linux-app"] as const;

/** One plausible argument bag per tool. The gate runs before any argument is read. */
const DESKTOP_TOOLS: Readonly<Record<string, Record<string, unknown>>> = {
  desktop_app_list: { session: "desktop-denied" },
  desktop_app_launch: { id: "com.example.mail", session: "desktop-denied" },
  desktop_app_quit: { id: "com.example.mail", session: "desktop-denied" },
  desktop_window_list: { session: "desktop-denied" },
  desktop_window_focus: { session: "desktop-denied" },
};

/** The kind for this host's OS, or undefined on a host no desktop kind serves. */
const HOST_KIND = (() => {
  const platform = desktopPlatformOf(process.platform);
  return platform ? DESKTOP_ENGINE_FOR[platform] : undefined;
})();

/** An allowlist entry in this host's form. */
const HOST_APP: Record<(typeof KINDS)[number], string> = {
  "macos-app": "com.example.mail",
  "windows-app": "path:C:\\Apps\\mail.exe",
  "linux-app": "exe:/usr/bin/mail",
};

const saved: Record<string, string | undefined> = {};
const workspaces: string[] = [];

function setEnv(vars: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(vars)) {
    if (!(k in saved)) saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

async function serverWith(capabilities: string): Promise<Server> {
  const workspace = mkdtempSync(join(tmpdir(), "browxai-desktop-denials-"));
  workspaces.push(workspace);
  setEnv({ BROWX_CAPABILITIES: capabilities, BROWX_WORKSPACE: workspace });
  return createServer({ headless: true });
}

function parse(res: { content: Array<{ type: string; text?: string }> }): Record<string, unknown> {
  return JSON.parse(res.content[0]?.text ?? "{}") as Record<string, unknown>;
}

async function openOn(server: Server, engine: string): Promise<Record<string, unknown>> {
  return parse(await server.handlers.open_session!({ session: "desk", engine }));
}

afterEach(() => {
  setEnv({ BROWX_DESKTOP_APPS: undefined, BROWX_DESKTOP_APP: undefined });
});

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const ws of workspaces) rmSync(ws, { recursive: true, force: true });
});

describe("native-desktop: a default server refuses", () => {
  let server: Server;
  beforeAll(async () => {
    server = await serverWith(DEFAULT_SET);
  });
  afterAll(async () => {
    await server.shutdown().catch(() => undefined);
  });

  it("the table names every tool registered under native-desktop", () => {
    const registered = [...toolCapabilityMap()]
      .filter(([, cap]) => cap === "native-desktop")
      .map(([tool]) => tool)
      .sort();
    expect(registered).toEqual(Object.keys(DESKTOP_TOOLS).sort());
  });

  it.each(Object.entries(DESKTOP_TOOLS))(
    "%s is refused with requiredCapability native-desktop",
    async (tool, args) => {
      const body = parse(await server.handlers[tool]!(args));
      expect(body.ok).toBe(false);
      expect(body.requiredCapability).toBe("native-desktop");
    },
  );

  it.each(KINDS)('open_session({engine:"%s"}) is refused and opens no session', async (engine) => {
    const body = await openOn(server, engine);
    expect(body.ok).toBe(false);
    expect(body.requiredCapability).toBe("native-desktop");
    const listed = parse(await server.handlers.list_sessions!({}));
    expect(JSON.stringify(listed)).not.toContain('"desk"');
  });

  it("native-device does not stand in for native-desktop", async () => {
    const phone = await serverWith(`${DEFAULT_SET},native-device`);
    try {
      expect((await openOn(phone, "linux-app")).requiredCapability).toBe("native-desktop");
    } finally {
      await phone.shutdown().catch(() => undefined);
    }
  });
});

describe("native-desktop on: open_session still refuses in this build", () => {
  let server: Server;
  beforeAll(async () => {
    server = await serverWith(`${DEFAULT_SET},native-desktop`);
  });
  afterAll(async () => {
    await server.shutdown().catch(() => undefined);
  });

  it.each(KINDS.filter((k) => k !== HOST_KIND))(
    "%s on another OS refuses with <kind>-os-unsupported",
    async (engine) => {
      const body = await openOn(server, engine);
      expect(body.ok).toBe(false);
      expect(String(body.error)).toMatch(new RegExp(`^${engine}-os-unsupported: `));
    },
  );

  it.runIf(HOST_KIND !== undefined)(
    "this OS's kind with no allowlist refuses with desktop-app-not-allowlisted",
    async () => {
      const body = await openOn(server, HOST_KIND!);
      expect(body.ok).toBe(false);
      expect(String(body.error)).toMatch(/^desktop-app-not-allowlisted: /);
    },
  );

  it.runIf(HOST_KIND !== undefined)(
    "this OS's kind with an allowlist refuses with <kind>-helper-missing",
    async () => {
      const prevDisplay = process.env.DISPLAY;
      const stubDisplay =
        HOST_KIND === "linux-app" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
      try {
        setEnv({ BROWX_DESKTOP_APPS: HOST_APP[HOST_KIND!] });
        // Headless Linux CI has no display session, so connectLinuxHelper fails
        // fast with linux-app-no-x11 before checking for the helper binary.
        if (stubDisplay) process.env.DISPLAY = ":99";
        const body = await openOn(server, HOST_KIND!);
        expect(body.ok).toBe(false);
        expect(String(body.error)).toMatch(new RegExp(`^${HOST_KIND}-helper-missing: `));
        const listed = parse(await server.handlers.list_sessions!({}));
        expect(JSON.stringify(listed)).not.toContain('"desk"');
      } finally {
        if (stubDisplay) {
          if (prevDisplay === undefined) delete process.env.DISPLAY;
          else process.env.DISPLAY = prevDisplay;
        }
      }
    },
  );
});
