import { withDeadline } from "../util/deadline.js";
import {
  dumpStorageState,
  injectStorageState,
  readStorageStateFile,
  type StorageStateBlob,
} from "../session/storage.js";
import { validateStorageStateShape } from "../session/storage-file.js";
import { SESSION_ARG } from "./schemas.js";
import { fileReadGate, fileWriteGate } from "./file-write-gate.js";
import {
  attachedCookieListScopeRefusal,
  attachedCookieScopeRefusal,
  attachedInjectRefusal,
  attachedStorageRefusal,
} from "./byob-storage-guard.js";
import type {
  RegisterHost,
  GateHost,
  SessionHost,
  ConfigHost,
  EnvelopeHost,
  StorageHost,
  ActionHost,
  ServerServicesHost,
} from "./host.js";
import { requirePlaywright, requirePlaywrightPage } from "../engine/index.js";

/**
 * Storage-state + cookies tools: dump_storage_state / inject_storage_state and the
 * cookies CRUD family (cookies_get / cookies_list / cookies_set / cookies_delete /
 * cookies_clear). Split out of `storage-tools` by cohesive family (RFC 0004 P3 /
 * D3 SRP); registered through the shared `ToolHost` seam in the same source order.
 */
export function registerStorageStateCookiesTools(
  host: RegisterHost &
    GateHost &
    SessionHost &
    ConfigHost &
    EnvelopeHost &
    StorageHost &
    ActionHost &
    ServerServicesHost,
): void {
  const {
    z,
    register,
    gateCheck,
    subInterfaceGate,
    entryFor,
    okText,
    errText,
    storageFor,
    workspace,
    cfgActionTimeout,
  } = host;

  /** `path` writes the state to a file, which needs `file-io`. */
  const dumpPathRefusal = (path: string | undefined) =>
    path === undefined
      ? null
      : fileWriteGate(gateCheck, "dump_storage_state", "the storage state as a file");

  // ---- layer 1 ----------------------------------------------------------------
  register(
    "dump_storage_state",
    {
      capability: "read",
      // Held in an attached session: Returns every cookie value and the localStorage of the attached browser.
      byobConfirm: true,
      // A `path` the server cannot write is refused before the hold asks a human.
      byobPrecheck: ({ path }) => dumpPathRefusal(path),
      description:
        "Capture the session's storage state (cookies and per-origin localStorage) in the shape of Playwright's `storageState()`. Always returns the blob; with `path` it also writes JSON to a workspace-rooted file. Use it to checkpoint a login for `inject_storage_state`; use `auth_save` to keep it under a name and `cookies_list` for cookies only. sessionStorage is not included. Cookie values may carry credentials, so treat the blob and the file as sensitive: with the `secrets` capability on, registered values are masked in the returned blob, but a file written with `path` keeps the values as the browser holds them. When the operator configured an at-rest key, the file is encrypted (`encrypted: true` in the result) and only browxai with that key reads it back. `path` requires the `file-io` capability (off by default). In an attached session the call waits for the `byob_action` approval.",
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe(
            "Workspace-rooted JSON file to write the state to, as well as returning it inline. A path that leaves $BROWX_WORKSPACE, including through a symlink, is rejected. Requires the `file-io` capability (off by default).",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ path, session }) => {
      const g = gateCheck("dump_storage_state");
      if (g) return g;
      const fg = dumpPathRefusal(path);
      if (fg) return fg;
      try {
        const e = await entryFor(session);
        const r = await withDeadline(
          dumpStorageState(requirePlaywright(e.session).context, workspace.root, { path }),
          cfgActionTimeout(),
          "dump_storage_state",
        );
        return okText({
          ok: true,
          cookies: r.state.cookies.length,
          origins: r.state.origins.length,
          ...(r.path ? { path: r.path, bytes: r.bytes, encrypted: r.encrypted } : {}),
          state: r.state,
        });
      } catch (err) {
        return errText("dump_storage_state", err);
      }
    },
  );

  /** A string `state` reads a workspace file, which needs `file-io`. */
  const injectStateRefusal = (state: unknown) =>
    typeof state === "string"
      ? fileReadGate(gateCheck, "inject_storage_state", "a storage state file")
      : null;

  register(
    "inject_storage_state",
    {
      capability: "action",
      byobPrecheck: ({ state, mode }, e) =>
        injectStateRefusal(state) ?? attachedInjectRefusal(mode, e, state),
      description:
        'Apply a bulk storage state to the session\'s context. `state` is an inline blob (from `dump_storage_state`) or a workspace-rooted JSON path (requires `file-io`). `mode:"replace"` (default) uses `setStorageState`, which first clears the context\'s cookies, localStorage and IndexedDB. `mode:"merge"` adds cookies without clearing and merges localStorage for the currently loaded origin only; other origins in the blob come back in `originsSkipped`. To seed a session at creation, prefer `open_session({storageState})` or `open_session({authState})`. Use `auth_load` to apply a named slot.',
      inputSchema: {
        state: z
          .union([
            z.string().describe("Workspace-rooted JSON path to a state file (escape rejected)."),
            z
              .object({ cookies: z.array(z.any()), origins: z.array(z.any()) })
              .passthrough()
              .describe("Inline state blob (the shape `dump_storage_state` returns)."),
          ])
          .describe(
            "Inline state blob `{cookies, origins}` (the shape `dump_storage_state` returns) or a workspace-rooted path to a JSON state file.",
          ),
        mode: z
          .enum(["replace", "merge"])
          .optional()
          .describe(
            "`replace` (default) clears existing state then applies; `merge` adds without clearing (localStorage merge limited to current origin).",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ state, mode, session }) => {
      const g = gateCheck("inject_storage_state");
      if (g) return g;
      const fg = injectStateRefusal(state);
      if (fg) return fg;
      try {
        const e = await entryFor(session);
        const repRef = attachedInjectRefusal(mode, e);
        if (repRef) return repRef;
        let blob: StorageStateBlob;
        if (typeof state === "string") {
          blob = readStorageStateFile(workspace.root, state, "inject_storage_state");
        } else {
          validateStorageStateShape(state, "inject_storage_state");
          blob = state;
        }
        const cookieRef =
          mode === "merge"
            ? attachedCookieListScopeRefusal("inject_storage_state", e, blob.cookies)
            : null;
        if (cookieRef) return cookieRef;
        const r = await withDeadline(
          injectStorageState(
            requirePlaywright(e.session).context,
            requirePlaywrightPage(e.session),
            blob,
            {
              mode,
            },
          ),
          cfgActionTimeout(),
          "inject_storage_state",
        );
        return okText({ ok: true, ...r });
      } catch (err) {
        return errText("inject_storage_state", err);
      }
    },
  );

  // ---- layer 2: cookies CRUD -------------------------------------------------
  register(
    "cookies_get",
    {
      capability: "read",
      // Held in an attached session: Returns a cookie value from the attached browser's jar.
      byobConfirm: true,
      description:
        "Read one cookie by name from the session's jar and return the full Playwright cookie object, or `null`. `url` narrows the jar to cookies that would be sent to that URL. Use `cookies_list` for several cookies and `dump_storage_state` for cookies plus localStorage. In an attached session the call waits for the `byob_action` approval.",
      inputSchema: {
        name: z.string().describe("Cookie name."),
        url: z
          .string()
          .optional()
          .describe(
            "Optional URL — restricts to cookies that match this URL's domain/path/secure-context.",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ name, url, session }) => {
      const g = gateCheck("cookies_get");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const sg = subInterfaceGate("cookies_get", "storage", e);
        if (sg) return sg;
        const r = await withDeadline(
          storageFor(e).cookiesGet({ name, url }),
          cfgActionTimeout(),
          "cookies_get",
        );
        return okText({ ok: true, cookie: r });
      } catch (err) {
        return errText("cookies_get", err);
      }
    },
  );

  register(
    "cookies_list",
    {
      capability: "read",
      // Held in an attached session: Returns the cookie values in the attached browser's jar.
      byobConfirm: true,
      description:
        "List the cookies in the session's jar as full Playwright cookie objects. `urls` keeps only cookies that would be sent to those URLs. Use `cookies_get` for one cookie by name and `dump_storage_state` for cookies plus localStorage. In an attached session the call waits for the `byob_action` approval.",
      inputSchema: {
        urls: z
          .array(z.string())
          .optional()
          .describe("Optional URL list — restricts the result to cookies matching these URLs."),
        ...SESSION_ARG,
      },
    },
    async ({ urls, session }) => {
      const g = gateCheck("cookies_list");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const sg = subInterfaceGate("cookies_list", "storage", e);
        if (sg) return sg;
        const r = await withDeadline(
          storageFor(e).cookiesList({ urls }),
          cfgActionTimeout(),
          "cookies_list",
        );
        return okText({ ok: true, count: r.length, cookies: r });
      } catch (err) {
        return errText("cookies_list", err);
      }
    },
  );

  register(
    "cookies_set",
    {
      capability: "action",
      byobPrecheck: ({ url, domain }, e) =>
        attachedCookieScopeRefusal("cookies_set", e, { url, domain }),
      description:
        "Set one cookie. Pass `url` (recommended; it derives domain, path and secure) or both `domain` and `path`; any other combination is rejected. `expires` is Unix seconds (omit for a session cookie). Use `inject_storage_state` to seed many cookies and localStorage at once, and `auth_save` to keep a whole login under a name. Setting the same name, domain and path again overwrites it.",
      inputSchema: {
        name: z.string().describe("Cookie name."),
        value: z.string().describe("Cookie value."),
        url: z
          .string()
          .optional()
          .describe(
            "Recommended: source URL. Derives domain/path/secure. Mutually exclusive with explicit `domain`+`path`.",
          ),
        domain: z.string().optional().describe("Explicit cookie domain. Requires `path` too."),
        path: z
          .string()
          .optional()
          .describe('Explicit cookie path (e.g. "/"). Requires `domain` too.'),
        expires: z.number().optional().describe("Unix time in seconds. Omit for a session cookie."),
        httpOnly: z.boolean().optional().describe("Set the HttpOnly flag."),
        secure: z.boolean().optional().describe("Set the Secure flag. Passing `url` derives it."),
        sameSite: z
          .enum(["Strict", "Lax", "None"])
          .optional()
          .describe(
            "SameSite attribute: `Strict`, `Lax` or `None`. Browsers require `secure:true` with `None`.",
          ),
        ...SESSION_ARG,
      },
    },
    async ({ name, value, url, domain, path, expires, httpOnly, secure, sameSite, session }) => {
      const g = gateCheck("cookies_set");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const scopeRef = attachedCookieScopeRefusal("cookies_set", e, { url, domain });
        if (scopeRef) return scopeRef;
        const sg = subInterfaceGate("cookies_set", "storage", e);
        if (sg) return sg;
        const r = await withDeadline(
          storageFor(e).cookiesSet({
            name,
            value,
            url,
            domain,
            path,
            expires,
            httpOnly,
            secure,
            sameSite,
          }),
          cfgActionTimeout(),
          "cookies_set",
        );
        return okText({ ok: r.ok, name: r.name });
      } catch (err) {
        return errText("cookies_set", err);
      }
    },
  );

  register(
    "cookies_delete",
    {
      capability: "action",
      byobPrecheck: ({ url, domain }, e) =>
        attachedCookieScopeRefusal("cookies_delete", e, { url, domain }),
      description:
        "Delete cookies by name, optionally narrowed by `url` (every cookie of that name the browser would send to it, including domain-wide and parent-path ones) and by an explicit `domain` and `path`. On Safari a narrowing that would spare another cookie of the same name is refused. Returns `{ok:true}` even when nothing matched; call `cookies_get` first to check presence. `cookies_clear` removes every cookie.",
      inputSchema: {
        name: z.string().describe("Cookie name."),
        url: z
          .string()
          .optional()
          .describe("Optional URL. Narrows to the cookies that would be sent to it."),
        domain: z.string().optional().describe("Explicit cookie domain, matched exactly."),
        path: z.string().optional().describe("Explicit cookie path, matched exactly."),
        ...SESSION_ARG,
      },
    },
    async ({ name, url, domain, path, session }) => {
      const g = gateCheck("cookies_delete");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const scopeRef = attachedCookieScopeRefusal("cookies_delete", e, { url, domain });
        if (scopeRef) return scopeRef;
        const sg = subInterfaceGate("cookies_delete", "storage", e);
        if (sg) return sg;
        const effectiveDomain =
          e.mode === "attached" && domain === undefined && url !== undefined
            ? new URL(url).hostname
            : domain;
        const r = await withDeadline(
          storageFor(e).cookiesDelete({ name, url, domain: effectiveDomain, path }),
          cfgActionTimeout(),
          "cookies_delete",
        );
        return okText({ ok: r.ok, name });
      } catch (err) {
        return errText("cookies_delete", err);
      }
    },
  );

  const cookiesClearRefusal = (e: { id: string; mode: string }) =>
    attachedStorageRefusal(
      "cookies_clear",
      e,
      "It removes every cookie across all domains in the shared browser context.",
    );

  register(
    "cookies_clear",
    {
      capability: "action",
      byobPrecheck: (_args, e) => cookiesClearRefusal(e),
      description:
        'Remove all cookies in the session\'s jar, across every domain in this context (on Safari, the cookies of the current document). localStorage and sessionStorage stay: use the `*_clear` tools for those, or `inject_storage_state({state, mode:"replace"})` to reset everything. Use `cookies_delete` for one cookie.',
      inputSchema: { ...SESSION_ARG },
    },
    async ({ session }) => {
      const g = gateCheck("cookies_clear");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const ref = cookiesClearRefusal(e);
        if (ref) return ref;
        const sg = subInterfaceGate("cookies_clear", "storage", e);
        if (sg) return sg;
        const r = await withDeadline(
          storageFor(e).cookiesClear(),
          cfgActionTimeout(),
          "cookies_clear",
        );
        return okText({ ok: r.ok });
      } catch (err) {
        return errText("cookies_clear", err);
      }
    },
  );
}
