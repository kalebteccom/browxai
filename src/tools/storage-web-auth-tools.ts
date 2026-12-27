import { fileWriteGate } from "./file-write-gate.js";
import { attachedStorageRefusal } from "./byob-storage-guard.js";
import { withDeadline } from "../util/deadline.js";
import {
  injectStorageState,
  authSave,
  authLoad,
  authList,
  authDelete,
} from "../session/storage.js";
import { SESSION_ARG } from "./schemas.js";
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
 * Web-storage + named-auth-state tools: the localStorage / sessionStorage CRUD
 * family (registered via a `for` loop over both kinds) plus auth_save / auth_load /
 * auth_list / auth_delete. Split out of `storage-tools` by cohesive family (RFC
 * 0004 P3 / D3 SRP); registered through the shared `ToolHost` seam in the same
 * source order — the web-storage loop is kept verbatim so the 10 registered names
 * land in the same order.
 */
export function registerStorageWebAuthTools(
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

  // ---- layer 2: localStorage / sessionStorage --------------------------------
  // Origin-scoped, page-bound: the session must be navigated to the target
  // origin before any of these tools work. Driven via `page.evaluate(...)`
  // on `window.localStorage` / `window.sessionStorage` — the JS surface is
  // identical, so the implementation factors over a single helper family.

  for (const kind of ["localStorage", "sessionStorage"] as const) {
    const prefix = kind === "localStorage" ? "localstorage" : "sessionstorage";
    const human = kind === "localStorage" ? "localStorage" : "sessionStorage";
    const lifetimeNote =
      kind === "localStorage"
        ? 'It persists across reloads and browser restarts (until `inject_storage_state({mode:"replace"})` or a profile wipe).'
        : "It is cleared when the tab's top-level browsing context ends, and is not included in `dump_storage_state`.";
    const attachedHold = "In an attached session the call waits for the `byob_action` approval.";
    const originScope = `${human} is origin-scoped: \`navigate\` to the target origin first, or the call is rejected with a navigation hint (about:blank, or another origin).`;

    register(
      `${prefix}_get`,
      {
        capability: "read",
        // Held in an attached session: returns a value from the attached
        // browser's web storage, where apps keep session tokens.
        byobConfirm: true,
        description: `Read one key from ${human} of the current page's origin: \`{value: string|null, origin}\`. ${originScope} ${attachedHold}`,
        inputSchema: { key: z.string().describe(`${human} key.`), ...SESSION_ARG },
      },
      async ({ key, session }) => {
        const g = gateCheck(`${prefix}_get`);
        if (g) return g;
        try {
          const e = await entryFor(session);
          const sg = subInterfaceGate(`${prefix}_get`, "storage", e);
          if (sg) return sg;
          const r = await withDeadline(
            storageFor(e).webStorageGet(kind, { key }, `${prefix}_get`),
            cfgActionTimeout(),
            `${prefix}_get`,
          );
          return okText({ ok: true, key, ...r });
        } catch (err) {
          return errText(`${prefix}_get`, err);
        }
      },
    );

    register(
      `${prefix}_list`,
      {
        capability: "read",
        // Held in an attached session: returns every value in the attached
        // browser's web storage for the origin.
        byobConfirm: true,
        description: `List every key and value in ${human} of the current page's origin: \`{entries:[{key,value}...], origin}\`. ${originScope} ${attachedHold}`,
        inputSchema: { ...SESSION_ARG },
      },
      async ({ session }) => {
        const g = gateCheck(`${prefix}_list`);
        if (g) return g;
        try {
          const e = await entryFor(session);
          const sg = subInterfaceGate(`${prefix}_list`, "storage", e);
          if (sg) return sg;
          const r = await withDeadline(
            storageFor(e).webStorageList(kind, `${prefix}_list`),
            cfgActionTimeout(),
            `${prefix}_list`,
          );
          return okText({ ok: true, count: r.entries.length, ...r });
        } catch (err) {
          return errText(`${prefix}_list`, err);
        }
      },
    );

    register(
      `${prefix}_set`,
      {
        capability: "action",
        description: `Set a key in ${human} of the current page's origin. ${lifetimeNote} ${originScope}`,
        inputSchema: {
          key: z.string().describe(`${human} key.`),
          value: z
            .string()
            .describe(
              `${human} value (string — same as the DOM API, non-strings must be JSON-stringified by the caller).`,
            ),
          ...SESSION_ARG,
        },
      },
      async ({ key, value, session }) => {
        const g = gateCheck(`${prefix}_set`);
        if (g) return g;
        try {
          const e = await entryFor(session);
          const sg = subInterfaceGate(`${prefix}_set`, "storage", e);
          if (sg) return sg;
          const r = await withDeadline(
            storageFor(e).webStorageSet(kind, { key, value }, `${prefix}_set`),
            cfgActionTimeout(),
            `${prefix}_set`,
          );
          return okText({ ok: r.ok, key, origin: r.origin });
        } catch (err) {
          return errText(`${prefix}_set`, err);
        }
      },
    );

    register(
      `${prefix}_delete`,
      {
        capability: "action",
        description: `Remove a key from ${human} of the current page's origin. Idempotent. ${originScope}`,
        inputSchema: { key: z.string().describe(`${human} key.`), ...SESSION_ARG },
      },
      async ({ key, session }) => {
        const g = gateCheck(`${prefix}_delete`);
        if (g) return g;
        try {
          const e = await entryFor(session);
          const sg = subInterfaceGate(`${prefix}_delete`, "storage", e);
          if (sg) return sg;
          const r = await withDeadline(
            storageFor(e).webStorageDelete(kind, { key }, `${prefix}_delete`),
            cfgActionTimeout(),
            `${prefix}_delete`,
          );
          return okText({ ok: r.ok, key, origin: r.origin });
        } catch (err) {
          return errText(`${prefix}_delete`, err);
        }
      },
    );

    register(
      `${prefix}_clear`,
      {
        capability: "action",
        description: `Remove every key from ${human} of the current page's origin. ${originScope}`,
        inputSchema: { ...SESSION_ARG },
      },
      async ({ session }) => {
        const g = gateCheck(`${prefix}_clear`);
        if (g) return g;
        try {
          const e = await entryFor(session);
          const sg = subInterfaceGate(`${prefix}_clear`, "storage", e);
          if (sg) return sg;
          const r = await withDeadline(
            storageFor(e).webStorageClear(kind, `${prefix}_clear`),
            cfgActionTimeout(),
            `${prefix}_clear`,
          );
          return okText({ ok: r.ok, origin: r.origin });
        } catch (err) {
          return errText(`${prefix}_clear`, err);
        }
      },
    );
  }

  // ---- layer 3: named auth-states --------------------------------------------
  // Wraps layer 1: auth_save writes a workspace-rooted JSON of the bulk
  // storageState; auth_load reads it back. open_session({authState}) is the
  // canonical seeding path; inject_storage_state({state: <path or blob>})
  // is the in-flight reseat. NO parallel implementation.

  /** `auth_save` writes the slot as a file under `.auth-states/`, so it adds
   *  `file-io` to its `action` gate. */
  const authSaveFileRefusal = () =>
    fileWriteGate(gateCheck, "auth_save", "the storage state as a named slot file");

  register(
    "auth_save",
    {
      capability: "action",
      // A server without `file-io` refuses before the hold asks a human.
      byobPrecheck: () => authSaveFileRefusal(),
      description:
        "Save the session's current storage state (cookies and per-origin localStorage) to a named slot at `$BROWX_WORKSPACE/.auth-states/<name>.json`, to reuse a login. Names are letters, digits and `._-` only, and an existing slot of the same name is overwritten. Reuse it with `open_session({authState})` for a new session, or `auth_load` for a live one. Use `cookies_set` for a single cookie and `dump_storage_state` for the blob without a slot. Cookie values may carry credentials: the slot file keeps them as the browser holds them, so treat it as sensitive. When the operator configured an at-rest key the slot is encrypted, and the result says `encrypted: true`. Requires the `file-io` capability (off by default), because the slot is a workspace file.",
      inputSchema: {
        name: z.string().describe("Slot name (letters/digits/`._-` only)."),
        ...SESSION_ARG,
      },
    },
    async ({ name, session }) => {
      const g = gateCheck("auth_save");
      if (g) return g;
      const fg = authSaveFileRefusal();
      if (fg) return fg;
      try {
        const e = await entryFor(session);
        const r = await withDeadline(
          authSave(requirePlaywright(e.session).context, workspace.root, name),
          cfgActionTimeout(),
          "auth_save",
        );
        return okText({ ...r });
      } catch (err) {
        return errText("auth_save", err);
      }
    },
  );

  const authLoadRefusal = (e: { id: string; mode: string }) =>
    attachedStorageRefusal(
      "auth_load",
      e,
      "It replaces every cookie, localStorage, and IndexedDB entry in the shared browser context.",
    );

  register(
    "auth_load",
    {
      capability: "action",
      byobPrecheck: (_args, e) => authLoadRefusal(e),
      description:
        'Load a named storage-state slot (saved with `auth_save`) and apply it to an existing session, replacing the context\'s cookies, localStorage and IndexedDB, the same as `inject_storage_state({mode:"replace"})`. To seed a new session at creation, prefer `open_session({authState:"<name>"})`, which skips the clear-then-replace step. An unknown name errors: check `auth_list`.',
      inputSchema: {
        name: z.string().describe("Slot name (must exist; auth_save it first)."),
        ...SESSION_ARG,
      },
    },
    async ({ name, session }) => {
      const g = gateCheck("auth_load");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const ref = authLoadRefusal(e);
        if (ref) return ref;
        const blob = authLoad(workspace.root, name);
        const r = await withDeadline(
          injectStorageState(
            requirePlaywright(e.session).context,
            requirePlaywrightPage(e.session),
            blob,
            {
              mode: "replace",
            },
          ),
          cfgActionTimeout(),
          "auth_load",
        );
        return okText({ ok: true, name, applied: r });
      } catch (err) {
        return errText("auth_load", err);
      }
    },
  );

  register(
    "auth_list",
    {
      capability: "read",
      description:
        "Enumerate every named auth-state slot in the workspace. Returns `{name, path, bytes, modifiedAt, encrypted}` per slot, sorted by name. Read-only.",
      inputSchema: {},
    },
    async () => {
      const g = gateCheck("auth_list");
      if (g) return g;
      try {
        const slots = authList(workspace.root);
        return okText({ ok: true, count: slots.length, slots });
      } catch (err) {
        return errText("auth_list", err);
      }
    },
  );

  register(
    "auth_delete",
    {
      capability: "action",
      // Not held in an attached session: Deletes a slot file in the workspace. It takes no session and reaches no browser.
      byobConfirm: false,
      description:
        "Remove a named auth-state slot from the workspace. Idempotent (`existed:false` if it wasn't there).",
      inputSchema: { name: z.string().describe("Slot name.") },
    },
    async ({ name }) => {
      const g = gateCheck("auth_delete");
      if (g) return g;
      try {
        const r = authDelete(workspace.root, name);
        return okText({ ...r, name });
      } catch (err) {
        return errText("auth_delete", err);
      }
    },
  );

  // ===========================================================================
  // Cache API + IndexedDB CRUD.
  //
  // Sibling families of the cookie / web-storage CRUD above. Both APIs are
  // ORIGIN-SCOPED — the page MUST be navigated to the target origin first
  // (same posture as localStorage / sessionStorage). On about:blank or a
  // different origin the call rejects with a navigation hint.
  //
  // Capability split:
  //   reads  (`caches_list_storages`, `caches_list`, `caches_get`,
  //           `idb_list_databases`, `idb_list_stores`, `idb_get`)  → `read`
  //   writes (`caches_put`, `caches_delete`, `caches_clear`,
  //           `caches_delete_storage`, `idb_put`, `idb_delete`,
  //           `idb_clear`)                                          → `action`
  // No new capability gate — same posture as web-storage CRUD.
  // ===========================================================================
}
