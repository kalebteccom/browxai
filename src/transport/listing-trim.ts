// Stdio transport that slims the `tools/list` payload on the wire, and, when the
// `toolList` config key is `enabled`, drops the tools the server cannot run.
//
// The SDK's `McpServer` stamps every listed tool with
// `inputSchema.$schema = "http://json-schema.org/draft-07/schema#"` and
// `execution: { taskSupport: "forbidden" }`. Both are spec defaults when absent
// ("forbidden" for `execution.taskSupport`, JSON Schema 2020-12 for a missing
// `$schema`), and together they cost about 19k chars across the tool surface.
// This transport drops them from `tools/list` responses and changes nothing else.
// It wraps another transport and trims only the response to a `tools/list` request
// it saw arrive, matched by request id; every other message passes through as is.
//
// An optional `isListed` predicate filters the listing by tool name. It runs here,
// on the wire, because the SDK's own `disable()` also makes a call by name fail
// with a bare "disabled" error. Filtering the listing leaves the call path alone,
// so a tool that is not listed still returns its capability refusal and hint.
//
// A schema keeps its `$schema` when it uses a keyword whose meaning differs
// between draft-07 and 2020-12 (`definitions`, `$ref`, tuple `items`,
// `additionalItems`, `dependencies`): without the marker a client would read it
// under a dialect it was not written for.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type {
  Transport,
  TransportSendOptions,
} from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage, RequestId } from "@modelcontextprotocol/sdk/types.js";
import { compactToolDescriptor } from "../util/tool-compact.js";
import type { ToolListing } from "../util/tool-list.js";
import { isCompactProfile, isCoreSetProfile } from "../util/tool-profile.js";

const DRAFT_07 = "http://json-schema.org/draft-07/schema#";
const DIALECT_SENSITIVE_KEYS = ["definitions", "$ref", "additionalItems", "dependencies"];

/** True when the schema (at any depth) uses a keyword that reads differently in 2020-12. */
function isDialectSensitive(node: unknown, seen = new WeakSet<object>()): boolean {
  if (node === null || typeof node !== "object") return false;
  if (seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) return node.some((item) => isDialectSensitive(item, seen));
  const obj = node as Record<string, unknown>;
  if (DIALECT_SENSITIVE_KEYS.some((k) => Object.hasOwn(obj, k))) return true;
  if (Object.hasOwn(obj, "items") && Array.isArray(obj.items)) return true;
  return Object.values(obj).some((value) => isDialectSensitive(value, seen));
}

/** Decides whether a tool entry appears in the listing. */
export type ToolListFilter = (name: string, tool?: unknown) => boolean;

/** Optional wire-level transforms applied to each kept `tools/list` entry. */
export interface ToolListingTrimOptions {
  /** Compact each tool descriptor for tight client byte caps (`agy-compact`). */
  readonly compact?: boolean;
  /** Strip `_meta` from compacted entries (used when projecting a daemon listing). */
  readonly stripMeta?: boolean;
}

const MAX_PENDING_LISTING_IDS = 1_024;

function isRequestId(id: unknown): id is RequestId {
  return typeof id === "string" || typeof id === "number";
}

function toolName(tool: unknown): string | undefined {
  if (tool === null || typeof tool !== "object") return undefined;
  const name = (tool as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

function trimTool(tool: unknown): unknown {
  if (tool === null || typeof tool !== "object" || Array.isArray(tool)) return tool;
  const { execution, inputSchema, ...rest } = tool as Record<string, unknown>;
  const out: Record<string, unknown> = { ...rest };
  const forbidden =
    execution !== null &&
    typeof execution === "object" &&
    !Array.isArray(execution) &&
    Object.keys(execution).length === 1 &&
    Object.hasOwn(execution, "taskSupport") &&
    (execution as { taskSupport?: unknown }).taskSupport === "forbidden";
  if (execution !== undefined && !forbidden) out.execution = execution;
  if (inputSchema !== undefined) {
    if (
      inputSchema !== null &&
      typeof inputSchema === "object" &&
      !Array.isArray(inputSchema) &&
      Object.hasOwn(inputSchema, "$schema") &&
      (inputSchema as { $schema?: unknown }).$schema === DRAFT_07 &&
      !isDialectSensitive(inputSchema)
    ) {
      const { $schema: _dropped, ...schemaRest } = inputSchema as Record<string, unknown>;
      out.inputSchema = schemaRest;
    } else {
      out.inputSchema = inputSchema;
    }
  }
  return out;
}

/** Returns `message` with the redundant per-tool keys removed when it is a `tools/list` result,
 *  and with the tools `isListed` rejects left out. An entry with no readable name is kept. */
export function trimToolListing(
  message: JSONRPCMessage,
  isListed?: ToolListFilter,
  opts?: ToolListingTrimOptions,
): JSONRPCMessage {
  if (!("result" in message)) return message;
  const result = message.result as { tools?: unknown } | undefined | null;
  if (result === undefined || result === null || !Array.isArray(result.tools)) return message;
  const tools = isListed
    ? result.tools.filter((tool) => {
        const name = toolName(tool);
        return name === undefined || isListed(name, tool);
      })
    : result.tools;
  const transform = opts?.compact
    ? (tool: unknown) => compactToolDescriptor(trimTool(tool), { stripMeta: opts.stripMeta })
    : trimTool;
  return { ...message, result: { ...result, tools: tools.map(transform) } };
}

/** Wraps a transport and trims the response to each incoming `tools/list` request. */
export class ListingTrimTransport implements Transport {
  private readonly _listingIds = new Set<RequestId>();

  public onclose?: () => void;
  public onerror?: (error: Error) => void;
  public onmessage?: Transport["onmessage"];
  public setProtocolVersion?: (version: string) => void;

  constructor(
    private readonly _inner: Transport,
    private readonly _isListed?: ToolListFilter,
    private readonly _opts?: ToolListingTrimOptions,
  ) {
    _inner.onmessage = (message, extra) => {
      if (message !== null && typeof message === "object" && "method" in message) {
        if (message.method === "notifications/cancelled") {
          const cancelledId = (message.params as { requestId?: unknown } | undefined)?.requestId;
          if (isRequestId(cancelledId)) this._listingIds.delete(cancelledId);
        } else if ("id" in message && isRequestId(message.id)) {
          if (message.method === "tools/list") {
            this._trackListingId(message.id);
          } else {
            this._listingIds.delete(message.id);
          }
        }
      }
      this.onmessage?.(message, extra);
    };
    _inner.onclose = () => {
      this._listingIds.clear();
      this.onclose?.();
    };
    _inner.onerror = (error) => this.onerror?.(error);
    if (_inner.setProtocolVersion) {
      this.setProtocolVersion = (version) => _inner.setProtocolVersion?.(version);
    }
  }

  private _trackListingId(id: RequestId): void {
    this._listingIds.delete(id);
    if (this._listingIds.size >= MAX_PENDING_LISTING_IDS) {
      const oldest = this._listingIds.values().next();
      if (!oldest.done) this._listingIds.delete(oldest.value);
    }
    this._listingIds.add(id);
  }

  get sessionId(): string | undefined {
    return this._inner.sessionId;
  }

  public start(): Promise<void> {
    return this._inner.start();
  }

  public close(): Promise<void> {
    this._listingIds.clear();
    return this._inner.close();
  }

  public send(message: JSONRPCMessage, options?: TransportSendOptions): Promise<void> {
    if (
      message !== null &&
      typeof message === "object" &&
      !("method" in message) &&
      "id" in message &&
      isRequestId(message.id) &&
      this._listingIds.delete(message.id)
    ) {
      return this._inner.send(trimToolListing(message, this._isListed, this._opts), options);
    }
    return this._inner.send(message, options);
  }
}

/** The stdio transport `createServer().start()` connects, with the listing trim on.
 *  `isListed` filters the listing by tool name; omit it to list every tool. */
export function createListingTrimStdioTransport(
  isListed?: ToolListFilter,
  opts?: ToolListingTrimOptions,
): Transport {
  return new ListingTrimTransport(new StdioServerTransport(), isListed, opts);
}

/** Wrap `inner` (or a new stdio transport when omitted) with the filter and compaction
 *  implied by `listing`. */
export function listingTransportFor(listing: ToolListing, inner?: Transport): Transport {
  const filter =
    listing.mode === "enabled" || isCoreSetProfile(listing.profile) ? listing.isListed : undefined;
  const opts = isCompactProfile(listing.profile) ? { compact: true } : undefined;
  return new ListingTrimTransport(inner ?? new StdioServerTransport(), filter, opts);
}
