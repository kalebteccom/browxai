// Three-layer storage-state primitives — .
//
// The deferred bulk-state ask, with the @playwright/mcp lesson baked
// in: bulk alone isn't enough — adopters constantly need to read a single
// cookie ("am I logged in?") or set one ("opt-out=1") without round-tripping
// a full blob. So three layers ship together:
//
//   1. Bulk     — `dump_storage_state` / `inject_storage_state` (wraps
//                  `BrowserContext.storageState()` / `setStorageState()`).
//   2. Granular — cookies + localStorage + sessionStorage CRUD (cookies via
//                  Playwright's `BrowserContext.addCookies`/`cookies`/
//                  `clearCookies`; web-storage via `page.evaluate(...)` since
//                  it's origin-scoped — the page MUST be navigated to the
//                  target origin first).
//   3. Named    — `auth_save({name})` / `auth_load({name})` wrap layer 1 with
//                  workspace-rooted JSON files at
//                  `$BROWX_WORKSPACE/.auth-states/<name>.json`. No parallel
//                  implementation — they delegate to layer 1.
//
// Capability split (server.ts):
//   - reads  (`*_get`, `*_list`, `dump_storage_state`)              → `read`
//   - writes (`*_set`, `*_delete`, `*_clear`,
//             `inject_storage_state`, `auth_save`, `auth_load`)     → `action`
//
// Workspace contract: every `path` arg resolves inside `$BROWX_WORKSPACE`;
// path-traversal is rejected (same posture as `upload_file`). Named-state
// names are restricted to a safe character set (no separators, no `..`).
//
// Secrets-masking interplay: cookie *values* may carry credentials. A
// future secrets-masking pass will mask them on egress. For now the gap
// is documented; no extra work here.

import { sep, join } from "node:path";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
} from "node:fs";
import type { BrowserContext, Page } from "playwright-core";
import {
  assertSafeName,
  assertWriteStaysInside,
  isSafeName,
  resolveWorkspacePath,
  resolveWorkspaceReadPath,
  resolveWorkspaceWritePath,
} from "../util/workspace.js";
import { ensurePrivateDir, PRIVATE_DIR_MODE, writePrivateFile } from "../util/private-write.js";
import {
  AtRestError,
  STATE_FILE_REMEDY,
  isAtRestEncrypted,
  openFromDisk,
  sealForWrite,
} from "../util/at-rest.js";

/** The at-rest purpose a `dump_storage_state` file is sealed under. */
const STORAGE_STATE_PURPOSE = "storage-state";

/** The at-rest purpose of the `auth_save` slot `name`. The slot name is bound
 *  into the tag, so a slot copied over another name is refused. */
export function authSlotPurpose(name: string): string {
  return `${STORAGE_STATE_PURPOSE}\0slot\0${name}`;
}

/** Parse a storage-state file's bytes, decrypting an at-rest envelope first.
 *  A decrypted body that is not JSON is reported without the parser's message,
 *  which quotes the text. */
function parseStateBytes(
  raw: Buffer,
  at: { purpose: string; label: string; remedy?: string },
  onBadJson: (detail: string) => Error,
): unknown {
  const { bytes, encrypted } = openFromDisk(raw, at.purpose, at.label, undefined, at.remedy);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch (err) {
    if (encrypted) throw onBadJson("decrypted contents are not JSON");
    throw onBadJson(err instanceof Error ? err.message : String(err));
  }
}

/** Wrap an at-rest failure in the tool's prefix; rethrow anything else. */
function atRestFailure(tool: string, e: unknown): never {
  if (e instanceof AtRestError) throw new Error(`${tool}: ${e.message}`);
  throw e;
}

// The plain-data storage vocabulary lives in `storage-types.ts` so the
// StorageSubstrate port can name it without reaching playwright-core through
// this module's helpers. Re-exported here so every existing importer is
// unchanged.
export type { StorageStateBlob, CookieInput, WebStorageKind } from "./storage-types.js";
import type { StorageStateBlob, CookieInput, WebStorageKind } from "./storage-types.js";

// ---- workspace path / name validators -------------------------------------
// Moved to src/util/workspace.ts (the no-trace chokepoint now lives beside the
// root resolver, so util-layer modules depend on it inward instead of reaching
// up into session). Re-exported here so the storage-state callers that import
// them from this module keep working unchanged.
export {
  assertSafeName,
  resolveWorkspacePath,
  resolveWorkspaceReadPath,
  resolveWorkspaceWritePath,
};

// ---- layer 1: bulk --------------------------------------------------------

/** Dump the context's storage state. Optionally writes JSON to a
 *  workspace-rooted path; ALWAYS returns the blob. */
export async function dumpStorageState(
  context: BrowserContext,
  workspaceRoot: string,
  opts: { path?: string } = {},
): Promise<{ state: StorageStateBlob; path?: string; bytes?: number; encrypted?: boolean }> {
  const state = await context.storageState();
  if (opts.path === undefined) return { state };
  // `resolved` is workspace-rooted by construction — `resolveWorkspacePath`
  // (above) rejects any path outside `workspace.root` / $BROWX_WORKSPACE.
  const resolved = resolveWorkspaceWritePath(workspaceRoot, opts.path, "dump_storage_state");
  let sealed: { bytes: Buffer; encrypted: boolean };
  try {
    sealed = sealForWrite(JSON.stringify(state, null, 2), STORAGE_STATE_PURPOSE);
  } catch (e) {
    atRestFailure("dump_storage_state", e);
  }
  // ensure parent dir exists — still under workspace.root by construction.
  // A directory created here is owner-only; one that exists is the caller's
  // choice and keeps its mode. The file holds cookie values, so it is 0600.
  const parent = resolved.substring(0, Math.max(resolved.lastIndexOf(sep), 0));
  if (parent && !existsSync(parent)) mkdirSync(parent, { recursive: true, mode: PRIVATE_DIR_MODE });
  writePrivateFile(resolved, sealed.bytes);
  return { state, path: resolved, bytes: sealed.bytes.length, encrypted: sealed.encrypted };
}

/** Read + validate a state blob from a workspace-rooted file path. */
export function readStorageStateFile(
  workspaceRoot: string,
  p: string,
  tool: string,
): StorageStateBlob {
  const resolved = resolveWorkspaceReadPath(workspaceRoot, p, tool);
  if (!existsSync(resolved)) {
    throw new Error(
      `${tool}: storage-state file not found at "${resolved}". Check the path, or write one first with dump_storage_state({ path }).`,
    );
  }
  let parsed: unknown;
  try {
    parsed = parseStateBytes(
      readFileSync(resolved),
      {
        purpose: STORAGE_STATE_PURPOSE,
        label: `storage-state file "${resolved}"`,
        remedy: STATE_FILE_REMEDY,
      },
      (detail) =>
        new Error(`${tool}: storage-state file "${resolved}" is not valid JSON (${detail})`),
    );
  } catch (e) {
    atRestFailure(tool, e);
  }
  validateStorageStateShape(parsed, tool);
  return parsed as StorageStateBlob;
}

function validateStorageStateShape(value: unknown, tool: string): void {
  if (!value || typeof value !== "object") {
    throw new Error(
      `${tool}: storage-state must be an object with \`cookies\` and \`origins\` arrays, the shape dump_storage_state writes`,
    );
  }
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.cookies)) {
    throw new Error(`${tool}: storage-state.\`cookies\` must be an array`);
  }
  if (!Array.isArray(v.origins)) {
    throw new Error(`${tool}: storage-state.\`origins\` must be an array`);
  }
}

/** Inject a storage-state into an EXISTING context. Two modes:
 *    - `replace` (default) — wipes the context's cookies/localStorage/IndexedDB
 *      and applies the new state. Uses Playwright's `setStorageState`.
 *    - `merge`  — adds cookies via `addCookies` without clearing; localStorage
 *      merge requires a navigation to each origin and runs via `page.evaluate`
 *      (best-effort: only the currently-loaded page's origin is updated; other
 *      origins in the blob are skipped with a note in the result). */
export async function injectStorageState(
  context: BrowserContext,
  page: Page,
  state: StorageStateBlob,
  opts: { mode?: "replace" | "merge" } = {},
): Promise<{
  mode: "replace" | "merge";
  cookiesApplied: number;
  originsApplied: number;
  originsSkipped: string[];
}> {
  const mode = opts.mode ?? "replace";
  if (mode === "replace") {
    // setStorageState clears existing cookies + localStorage + IndexedDB first.
    await context.setStorageState(state);
    return {
      mode,
      cookiesApplied: state.cookies.length,
      originsApplied: state.origins.length,
      originsSkipped: [],
    };
  }
  // merge: cookies are safe to add without clearing.
  if (state.cookies.length) await context.addCookies(state.cookies);
  let originsApplied = 0;
  const originsSkipped: string[] = [];
  const currentOrigin = (() => {
    try {
      return new URL(page.url()).origin;
    } catch {
      return null;
    }
  })();
  for (const o of state.origins) {
    if (currentOrigin === o.origin) {
      await page.evaluate((entries: ReadonlyArray<{ name: string; value: string }>) => {
        for (const e of entries) window.localStorage.setItem(e.name, e.value);
      }, o.localStorage);
      originsApplied += 1;
    } else {
      originsSkipped.push(o.origin);
    }
  }
  return { mode, cookiesApplied: state.cookies.length, originsApplied, originsSkipped };
}

// ---- layer 2: cookies CRUD ------------------------------------------------

export async function cookiesGet(
  context: BrowserContext,
  args: { name: string; url?: string },
): Promise<StorageStateBlob["cookies"][number] | null> {
  if (!args.name) throw new Error("cookies_get: `name` is required");
  const list = await context.cookies(args.url ? [args.url] : undefined);
  return list.find((c) => c.name === args.name) ?? null;
}

export async function cookiesList(
  context: BrowserContext,
  args: { urls?: string[] } = {},
): Promise<StorageStateBlob["cookies"]> {
  const list = await context.cookies(args.urls);
  return list;
}

export async function cookiesSet(
  context: BrowserContext,
  args: CookieInput,
): Promise<{ ok: true }> {
  if (!args.name) throw new Error("cookies_set: `name` is required");
  if (typeof args.value !== "string") throw new Error("cookies_set: `value` (string) is required");
  if (!args.url && !(args.domain && args.path)) {
    throw new Error(
      "cookies_set: pass either `url` (recommended) or both `domain` and `path`. " +
        "Playwright's addCookies needs one of those two forms.",
    );
  }
  await context.addCookies([args]);
  return { ok: true };
}

/** The cookie `path` Playwright assigns when `addCookies` is given a `url`:
 *  the parent directory of the url path ("/storage" → "/", "/a/b" → "/a/").
 *  Used so `cookies_delete` filters by the same path the URL-form
 *  `cookies_set` stored under. */
function urlCookiePath(pathname: string): string {
  return pathname.substring(0, pathname.lastIndexOf("/") + 1) || "/";
}

export async function cookiesDelete(
  context: BrowserContext,
  args: { name: string; url?: string; domain?: string; path?: string },
): Promise<{ ok: true }> {
  if (!args.name) throw new Error("cookies_delete: `name` is required");
  // `clearCookies` accepts a filter — name + (optional) url / domain / path.
  const filter: { name?: string; domain?: string; path?: string } = { name: args.name };
  if (args.domain) filter.domain = args.domain;
  if (args.path) filter.path = args.path;
  if (args.url) {
    try {
      const u = new URL(args.url);
      filter.domain = filter.domain ?? u.hostname;
      // Match Playwright's URL→cookie-path rule (the parent "directory" of the
      // url path), so a delete by the SAME url that `cookies_set` used actually
      // matches: addCookies({url}) stores e.g. "/storage" at path "/", so a
      // delete filter of the raw pathname "/storage" would match nothing.
      filter.path = filter.path ?? urlCookiePath(u.pathname);
    } catch {
      throw new Error(
        `cookies_delete: invalid url "${args.url}". Pass a full URL such as "https://app.example.com/".`,
      );
    }
  }
  await context.clearCookies(filter);
  return { ok: true };
}

export async function cookiesClear(context: BrowserContext): Promise<{ ok: true }> {
  await context.clearCookies();
  return { ok: true };
}

// ---- layer 2: web-storage (local + session) -------------------------------

/** localStorage/sessionStorage are origin-scoped and tied to the current
 *  page; we must drive them via `page.evaluate`. The page MUST be navigated
 *  to the target origin first — on `about:blank` or a different origin the
 *  call throws a Playwright SecurityError, which we re-frame with a clearer
 *  hint. */
function webStorageGuard(page: Page, kind: WebStorageKind, tool: string): void {
  let url: string;
  try {
    url = page.url();
  } catch {
    url = "";
  }
  if (!url || url === "about:blank") {
    throw new Error(
      `${tool}: ${kind} is origin-scoped and the page is at "${url || "(unknown)"}". ` +
        `Navigate the session to the target origin first.`,
    );
  }
}

// Browser-side storage references — string form to avoid pulling the DOM
// lib into tsconfig. Mirrors `src/page/shortcut.ts`. The `kind` parameter is
// the literal `localStorage` or `sessionStorage` member name on `window`.

export async function webStorageGet(
  page: Page,
  kind: WebStorageKind,
  args: { key: string },
  tool: string,
): Promise<{ value: string | null; origin: string }> {
  if (!args.key) throw new Error(`${tool}: \`key\` is required`);
  webStorageGuard(page, kind, tool);
  const expr =
    `(() => { var s = window.${kind}; ` +
    `return { value: s.getItem(${JSON.stringify(args.key)}), origin: window.location.origin }; })()`;
  return await page.evaluate(expr);
}

export async function webStorageSet(
  page: Page,
  kind: WebStorageKind,
  args: { key: string; value: string },
  tool: string,
): Promise<{ ok: true; origin: string }> {
  if (!args.key) throw new Error(`${tool}: \`key\` is required`);
  if (typeof args.value !== "string") throw new Error(`${tool}: \`value\` (string) is required`);
  webStorageGuard(page, kind, tool);
  const expr =
    `(() => { var s = window.${kind}; ` +
    `s.setItem(${JSON.stringify(args.key)}, ${JSON.stringify(args.value)}); ` +
    `return { ok: true, origin: window.location.origin }; })()`;
  return await page.evaluate(expr);
}

export async function webStorageList(
  page: Page,
  kind: WebStorageKind,
  tool: string,
): Promise<{ entries: Array<{ key: string; value: string }>; origin: string }> {
  webStorageGuard(page, kind, tool);
  const expr =
    `(() => { var s = window.${kind}; var out = []; ` +
    `for (var i = 0; i < s.length; i++) { var k = s.key(i); if (k === null) continue; ` +
    `out.push({ key: k, value: s.getItem(k) || "" }); } ` +
    `return { entries: out, origin: window.location.origin }; })()`;
  return await page.evaluate(expr);
}

export async function webStorageDelete(
  page: Page,
  kind: WebStorageKind,
  args: { key: string },
  tool: string,
): Promise<{ ok: true; origin: string }> {
  if (!args.key) throw new Error(`${tool}: \`key\` is required`);
  webStorageGuard(page, kind, tool);
  const expr =
    `(() => { var s = window.${kind}; s.removeItem(${JSON.stringify(args.key)}); ` +
    `return { ok: true, origin: window.location.origin }; })()`;
  return await page.evaluate(expr);
}

export async function webStorageClear(
  page: Page,
  kind: WebStorageKind,
  tool: string,
): Promise<{ ok: true; origin: string }> {
  webStorageGuard(page, kind, tool);
  const expr =
    `(() => { var s = window.${kind}; s.clear(); ` +
    `return { ok: true, origin: window.location.origin }; })()`;
  return await page.evaluate(expr);
}

// ---- layer 3: named auth-states -------------------------------------------

const AUTH_STATES_DIR = ".auth-states";

/** Resolve the on-disk path for a named auth-state. Validates the name. */
export function authStatePath(workspaceRoot: string, name: string): string {
  assertSafeName("auth state name", name);
  return join(workspaceRoot, AUTH_STATES_DIR, `${name}.json`);
}

/** Capture the context's storage state into the named slot. Overwrites an
 *  existing slot of the same name. */
export async function authSave(
  context: BrowserContext,
  workspaceRoot: string,
  name: string,
): Promise<{
  ok: true;
  name: string;
  path: string;
  bytes: number;
  cookies: number;
  origins: number;
  encrypted: boolean;
}> {
  // `dest` + `dir` below are rooted at `workspaceRoot` ($BROWX_WORKSPACE) by
  // construction — `authStatePath` validates the name through `assertSafeName`
  // (no separators, no ".."), before joining under workspaceRoot.
  const dest = authStatePath(workspaceRoot, name);
  const dir = join(workspaceRoot, AUTH_STATES_DIR);
  assertWriteStaysInside(workspaceRoot, dest, "auth_save");
  // workspace.root-rooted by construction (see comment above). The slot holds
  // cookies and tokens, so the directory is 0700 and the file 0600.
  ensurePrivateDir(dir);
  const state = await context.storageState();
  let sealed: { bytes: Buffer; encrypted: boolean };
  try {
    sealed = sealForWrite(JSON.stringify(state, null, 2), authSlotPurpose(name));
  } catch (e) {
    atRestFailure("auth_save", e);
  }
  // workspace.root-rooted by construction (see comment above).
  writePrivateFile(dest, sealed.bytes);
  return {
    ok: true,
    name,
    path: dest,
    bytes: sealed.bytes.length,
    cookies: state.cookies.length,
    origins: state.origins.length,
    encrypted: sealed.encrypted,
  };
}

/** Load a named auth-state from disk. Returns the parsed blob ready to feed
 *  into `open_session({ storageState })` or `inject_storage_state`. */
export function authLoad(workspaceRoot: string, name: string): StorageStateBlob {
  const path = authStatePath(workspaceRoot, name);
  if (!existsSync(path)) {
    throw new Error(
      `auth_load: no named state "${name}". Call auth_save({ name }) first, or auth_list to see what exists.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = parseStateBytes(
      readFileSync(path),
      { purpose: authSlotPurpose(name), label: `named state "${name}"` },
      (detail) =>
        new Error(
          `auth_load: named state "${name}" is corrupt JSON (${detail}). Save it again with auth_save, or remove it with auth_delete.`,
        ),
    );
  } catch (e) {
    atRestFailure("auth_load", e);
  }
  validateStorageStateShape(parsed, "auth_load");
  return parsed as StorageStateBlob;
}

/** One `auth_list` row. `encrypted` is true when the slot is an at-rest
 *  envelope (read from its first bytes; nothing is decrypted). */
export interface AuthSlotInfo {
  name: string;
  path: string;
  bytes: number;
  modifiedAt: string;
  encrypted: boolean;
}

function startsEncrypted(path: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(16);
    const n = readSync(fd, head, 0, head.length, 0);
    return isAtRestEncrypted(head.subarray(0, n));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Enumerate every named state in the workspace. Read-only; returns
 *  `{name, path, bytes, modifiedAt}` per slot. */
export function authList(workspaceRoot: string): AuthSlotInfo[] {
  const dir = join(workspaceRoot, AUTH_STATES_DIR);
  if (!existsSync(dir)) return [];
  const out: AuthSlotInfo[] = [];
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith(".json")) continue;
    const name = entry.slice(0, -".json".length);
    if (!isSafeName(name)) continue;
    const path = join(dir, entry);
    try {
      const st = statSync(path);
      out.push({
        name,
        path,
        bytes: st.size,
        modifiedAt: new Date(st.mtimeMs).toISOString(),
        encrypted: startsEncrypted(path),
      });
    } catch {
      /* skip unreadable */
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Delete a named state. Returns whether the slot existed. */
export function authDelete(
  workspaceRoot: string,
  name: string,
): { ok: true; existed: boolean; path: string } {
  const path = authStatePath(workspaceRoot, name);
  const existed = existsSync(path);
  if (existed) rmSync(path, { force: true });
  return { ok: true, existed, path };
}
