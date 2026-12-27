// A profile can be held by something `registry.list()` does not show: a session
// that is still starting, or a Chrome outside the server. Browser-free: the
// disk lock probe is stubbed, so the cases run the same on every platform.

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { registerInputTools } from "./input-tools.js";
import { ProfileClaims } from "../session/profile-guard.js";
import type { ToolResponse } from "./host.js";

const lockedDirs = vi.hoisted(() => new Set<string>());
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const locked = (p: unknown): boolean => lockedDirs.has(String(p));
  return {
    ...fs,
    // Chrome's lock as each platform presents it: a symlink on POSIX, a file
    // that cannot be opened on Windows.
    lstatSync: ((p: string, o?: never) =>
      locked(p) ? { isSymbolicLink: () => true } : fs.lstatSync(p, o)) as typeof fs.lstatSync,
    readlinkSync: ((p: string, o?: never) =>
      locked(p)
        ? `${process.env.BROWX_TEST_HOST}-${process.pid}`
        : fs.readlinkSync(p, o)) as typeof fs.readlinkSync,
    openSync: ((p: string, f: never, m?: never) => {
      if (locked(p)) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return fs.openSync(p, f, m);
    }) as typeof fs.openSync,
  };
});

type Handler = (args: Record<string, unknown>) => Promise<ToolResponse>;

const root = mkdtempSync(join(tmpdir(), "browxai-profile-in-use-"));
const profile = join(root, "profile");
mkdirSync(profile);
writeFileSync(join(profile, "Cookies"), "c");
process.env.BROWX_TEST_HOST = (await import("node:os")).hostname();
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => lockedDirs.clear());

function handlers(claims: ProfileClaims): Record<string, Handler> {
  const h: Record<string, Handler> = {};
  registerInputTools({
    z,
    register: (name: string, _def: unknown, handler: Handler) => {
      h[name] = handler;
    },
    gateCheck: () => null,
    registry: { list: () => [], profiles: claims },
    workspace: { root, defaultProfile: () => profile },
  } as never);
  return h;
}

const bodyOf = (r: ToolResponse): { ok: boolean; error?: string } =>
  JSON.parse((r.content[0] as { text: string }).text) as { ok: boolean; error?: string };

describe.each(["profile_snapshot", "profile_restore"])("%s on a held profile", (tool) => {
  it("refuses while a starting session claims the profile", async () => {
    const claims = new ProfileClaims();
    claims.claim(profile, "starting");
    const body = bodyOf(await handlers(claims)[tool]!({ snapshot: "claimed" }));
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/^profile-in-use: .*session "starting"/);
    expect(existsSync(join(root, "profile-snapshots", "claimed"))).toBe(false);
  });

  it("refuses while a Chrome outside the server holds the lock", async () => {
    lockedDirs.add(join(profile, "SingletonLock"));
    lockedDirs.add(join(profile, "lockfile"));
    const body = bodyOf(await handlers(new ProfileClaims())[tool]!({ snapshot: "locked" }));
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/^profile-in-use: .*a Chrome/);
    expect(existsSync(join(root, "profile-snapshots", "locked"))).toBe(false);
  });
});
