import { withDeadline } from "../util/deadline.js";
import { isExecutableContentType } from "../page/fulfil-policy.js";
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

/** What `caches_get` returns for one entry. The body (`text` or
 *  `contentBase64`) is response content, so it rides `network-body`; without
 *  that capability the headers and metadata come back and the body is left
 *  out, with the capability named the way `network_body` names it. A text
 *  body's `byteLength` is filled in either way, as a binary body has one. */
export function cacheEntryForCaps(entryIn: object, bodyAllowed: boolean): Record<string, unknown> {
  const raw = entryIn as Record<string, unknown>;
  if (raw.found !== true) return raw;
  const entry =
    typeof raw.text === "string" && raw.byteLength === undefined
      ? { ...raw, byteLength: Buffer.byteLength(raw.text, "utf8") }
      : raw;
  if (bodyAllowed) return entry;
  const { text, contentBase64, ...meta } = entry;
  if (text === undefined && contentBase64 === undefined && meta.bodyOmitted !== true) return entry;
  return {
    ...meta,
    bodyOmitted: true,
    requiredCapability: "network-body",
    hint: "The response body is left out: it needs the off-by-default `network-body` capability, like `network_body`. Add it to BROWX_CAPABILITIES and restart the server to read bodies.",
  };
}

/** The headers `caches_put` stores, or the executable content type that makes
 *  it refuse. A service worker can answer a page's request from CacheStorage,
 *  so a stored response reaches the page the way a `route` answer does. With
 *  `allowExecutable` (the server has `eval`) the caller's headers are stored as
 *  given. Without it an HTML, XHTML, SVG, XML, XSLT or JavaScript content type
 *  is refused, and every other response is stored with
 *  `X-Content-Type-Options: nosniff`, so the browser runs none of them as a
 *  script. Header names compare without case. */
export function cachePutHeaders(
  headers: Readonly<Record<string, string>> | undefined,
  allowExecutable: boolean,
): { executable: string } | { headers: Record<string, string> } {
  const given = headers ?? {};
  if (allowExecutable) return { headers: { ...given } };
  const named = (k: string, name: string) => k.trim().toLowerCase() === name;
  // Every key that names Content-Type: the browser joins repeated headers into
  // one comma-separated value and takes the last valid type.
  const executable = Object.entries(given).find(
    ([k, v]) => named(k, "content-type") && isExecutableContentType(v),
  );
  if (executable) return { executable: executable[1] };
  const kept = Object.entries(given).filter(([k]) => !named(k, "x-content-type-options"));
  return { headers: { ...Object.fromEntries(kept), "x-content-type-options": "nosniff" } };
}

/** The `reason` on the `eval` refusal for an executable `caches_put`. */
function cachedExecutableReason(contentType: string): string {
  return (
    `caches_put stores a response with content type "${contentType}", a document or script a ` +
    "service worker could hand the page to run, which needs the `eval` capability. Without it, " +
    "caches_put stores other content types with `X-Content-Type-Options: nosniff`."
  );
}

/**
 * Cache API tools: `caches_*` (list_storages / list / get / put / delete / clear /
 * delete_storage). Split out of `storage-tools` by cohesive family (RFC 0004 P3 /
 * D3 SRP); the IndexedDB half moved to `storage-idb-tools.ts` when the
 * sub-interface gate pushed the combined file past the size ceiling. Registered
 * through the shared `ToolHost` seam in the same source order.
 *
 * Every handler gates on the engine's declared `storage` sub-interface before it
 * dispatches: an engine that does not declare one must REFUSE, not answer from a
 * substrate that has nothing behind it. (RFC 0004 D5.)
 */
export function registerStorageCachesTools(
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
    cfgActionTimeout,
  } = host;

  /** The `eval` refusal for a `caches_put` whose content type is executable,
   *  or null. */
  const cachePutRefusal = (headers: Readonly<Record<string, string>> | undefined) => {
    const policy = cachePutHeaders(headers, gateCheck("caches_put", ["eval"]) === null);
    if (!("executable" in policy)) return null;
    return gateCheck("caches_put", ["eval"], cachedExecutableReason(policy.executable));
  };

  // ---- Cache API -------------------------------------------------------------

  register(
    "caches_list_storages",
    {
      capability: "read",
      description:
        "List the Cache API storages visible to the current page's origin (`caches.keys()`): `{names:[...], origin}`. Origin-scoped: `navigate` to the target origin first, or the call is rejected with a navigation hint.",
      inputSchema: { ...SESSION_ARG },
    },
    async ({ session }) => {
      const g = gateCheck("caches_list_storages");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const sg = subInterfaceGate("caches_list_storages", "storage", e);
        if (sg) return sg;
        const r = await withDeadline(
          storageFor(e).cachesListStorages("caches_list_storages"),
          cfgActionTimeout(),
          "caches_list_storages",
        );
        return okText({ ok: true, count: r.names.length, ...r });
      } catch (err) {
        return errText("caches_list_storages", err);
      }
    },
  );

  register(
    "caches_list",
    {
      capability: "read",
      description:
        "List the entries in one cache: `{entries:[{url, method}], origin, cacheName}`. `urlPattern` is a case-sensitive substring filter on each URL (no regex). Origin-scoped: navigate first.",
      inputSchema: {
        cacheName: z.string().describe("Cache storage name."),
        urlPattern: z
          .string()
          .optional()
          .describe("Optional substring filter on each entry's `request.url`."),
        ...SESSION_ARG,
      },
    },
    async ({ cacheName, urlPattern, session }) => {
      const g = gateCheck("caches_list");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const sg = subInterfaceGate("caches_list", "storage", e);
        if (sg) return sg;
        const r = await withDeadline(
          storageFor(e).cachesList({ cacheName, urlPattern }, "caches_list"),
          cfgActionTimeout(),
          "caches_list",
        );
        return okText({ ok: true, count: r.entries.length, ...r });
      } catch (err) {
        return errText("caches_list", err);
      }
    },
  );

  register(
    "caches_get",
    {
      capability: "read",
      // Held in an attached session: returns a cached response from the attached
      // browser, where apps keep tokens and user data.
      byobConfirm: true,
      description:
        'Read one Cache API entry: `{found, kind, contentType, status, headers, byteLength, cacheName, url, origin}`. The body needs the `network-body` capability (off by default): with it, text-like content types (`text/*`, `application/json|javascript|xml|x-www-form-urlencoded`, or any `charset=`) add `text` and everything else adds `contentBase64`; without it the result carries `bodyOmitted:true` and `requiredCapability:"network-body"`. `{found:false}` when no entry matches the URL. Origin-scoped: navigate first. In an attached session the call waits for the `byob_action` approval.',
      inputSchema: {
        cacheName: z.string().describe("Cache storage name."),
        url: z.string().describe("Entry URL key."),
        ...SESSION_ARG,
      },
    },
    async ({ cacheName, url, session }) => {
      const g = gateCheck("caches_get");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const sg = subInterfaceGate("caches_get", "storage", e);
        if (sg) return sg;
        // The body rides `network-body`: the compound gate answers whether it
        // is on. Without it the body stays in the page, and the entry's metadata
        // is returned either way.
        const bodyAllowed = gateCheck("caches_get", ["network-body"]) === null;
        const r = await withDeadline(
          storageFor(e).cachesGet({ cacheName, url, omitBody: !bodyAllowed }, "caches_get"),
          cfgActionTimeout(),
          "caches_get",
        );
        return okText({ ok: true, ...cacheEntryForCaps(r, bodyAllowed) });
      } catch (err) {
        return errText("caches_get", err);
      }
    },
  );

  register(
    "caches_put",
    {
      capability: "action",
      // An executable content type without `eval` is refused before the hold asks.
      byobPrecheck: ({ response }) => cachePutRefusal(response.headers),
      description:
        "Put one entry in a cache, opening (creating) the named storage if needed. `response.body` is a UTF-8 string; for binary pass `response.contentBase64` instead, exactly one of the two. `response.status` defaults to 200; `response.headers` is optional. A service worker may answer the page from this cache, so without the `eval` capability an HTML, XHTML, SVG or JavaScript `content-type` is refused and every other entry is stored with `X-Content-Type-Options: nosniff`. Origin-scoped: navigate first.",
      inputSchema: {
        cacheName: z.string().describe("Cache storage name (auto-created)."),
        url: z.string().describe("Entry URL key."),
        response: z
          .object({
            status: z
              .number()
              .int()
              .min(100)
              .max(599)
              .optional()
              .describe("HTTP status (default 200)."),
            headers: z.record(z.string(), z.string()).optional().describe("Response headers."),
            body: z
              .string()
              .optional()
              .describe("UTF-8 string body. Mutually exclusive with `contentBase64`."),
            contentBase64: z
              .string()
              .optional()
              .describe("Base64-encoded binary body. Mutually exclusive with `body`."),
          })
          .describe("Response shape — body+headers+status."),
        ...SESSION_ARG,
      },
    },
    async ({ cacheName, url, response, session }) => {
      const g = gateCheck("caches_put");
      if (g) return g;
      const refused = cachePutRefusal(response.headers);
      if (refused) return refused;
      const policy = cachePutHeaders(response.headers, gateCheck("caches_put", ["eval"]) === null);
      const headers = "headers" in policy ? policy.headers : {};
      try {
        const e = await entryFor(session);
        const sg = subInterfaceGate("caches_put", "storage", e);
        if (sg) return sg;
        const r = await withDeadline(
          storageFor(e).cachesPut(
            { cacheName, url, response: { ...response, headers } },
            "caches_put",
          ),
          cfgActionTimeout(),
          "caches_put",
        );
        return okText({ ...r });
      } catch (err) {
        return errText("caches_put", err);
      }
    },
  );

  register(
    "caches_delete",
    {
      capability: "action",
      description:
        "Delete one entry from a cache. Returns `existed:true` when a record was present and `existed:false` on a repeat call. Origin-scoped: navigate first.",
      inputSchema: {
        cacheName: z.string().describe("Cache storage name."),
        url: z.string().describe("Entry URL key."),
        ...SESSION_ARG,
      },
    },
    async ({ cacheName, url, session }) => {
      const g = gateCheck("caches_delete");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const sg = subInterfaceGate("caches_delete", "storage", e);
        if (sg) return sg;
        const r = await withDeadline(
          storageFor(e).cachesDelete({ cacheName, url }, "caches_delete"),
          cfgActionTimeout(),
          "caches_delete",
        );
        return okText({ ...r });
      } catch (err) {
        return errText("caches_delete", err);
      }
    },
  );

  register(
    "caches_clear",
    {
      capability: "action",
      description:
        "Remove every entry in a cache; the storage itself stays (`caches_delete_storage` drops it). Returns `cleared:N`. Origin-scoped: navigate first.",
      inputSchema: {
        cacheName: z.string().describe("Cache storage name."),
        ...SESSION_ARG,
      },
    },
    async ({ cacheName, session }) => {
      const g = gateCheck("caches_clear");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const sg = subInterfaceGate("caches_clear", "storage", e);
        if (sg) return sg;
        const r = await withDeadline(
          storageFor(e).cachesClear({ cacheName }, "caches_clear"),
          cfgActionTimeout(),
          "caches_clear",
        );
        return okText({ ...r });
      } catch (err) {
        return errText("caches_clear", err);
      }
    },
  );

  register(
    "caches_delete_storage",
    {
      capability: "action",
      description:
        "Delete a whole cache storage (`caches.delete(name)`). Returns `existed:true` when it was present. Use `caches_clear` to empty it and keep the storage. Origin-scoped: navigate first.",
      inputSchema: {
        cacheName: z.string().describe("Cache storage name to delete."),
        ...SESSION_ARG,
      },
    },
    async ({ cacheName, session }) => {
      const g = gateCheck("caches_delete_storage");
      if (g) return g;
      try {
        const e = await entryFor(session);
        const sg = subInterfaceGate("caches_delete_storage", "storage", e);
        if (sg) return sg;
        const r = await withDeadline(
          storageFor(e).cachesDeleteStorage({ cacheName }, "caches_delete_storage"),
          cfgActionTimeout(),
          "caches_delete_storage",
        );
        return okText({ ...r });
      } catch (err) {
        return errText("caches_delete_storage", err);
      }
    },
  );
}
