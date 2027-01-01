// Public type surface for `browxai` SDK consumers. Argument /
// result shapes are deliberately structural (`Record<string, unknown>`) so
// the SDK does not have to re-mirror every Zod schema the MCP server already
// owns: the source of truth for input shape is the `inputSchema` of each
// registered MCP tool, and the source of truth for
// output shape is the documented per-tool reference (see
// `docs/tool-reference.md`). The SDK's job is to (a) give the stable tools a
// typed signature and gate every call on the active capability set, and (b)
// preserve the egress hygiene the MCP path enforces — NOT to re-author every
// per-tool schema. The typed surface below is curated; `callTool` reaches every
// registered tool whose capability is active.

import type { Capability } from "../util/capabilities.js";
import type {
  AwaitHumanArgs,
  AwaitHumanResult,
  ChooseOptionArgs,
  ChooseOptionResult,
  ClickArgs,
  ClickResult,
  CloseSessionArgs,
  CloseSessionResult,
  CloseSessionsArgs,
  CloseSessionsResult,
  ConsoleReadArgs,
  ConsoleReadResult,
  ExecuteArgs,
  ExecuteResult,
  ExtractArgs,
  ExtractResult,
  FillArgs,
  FillFormArgs,
  FillFormResult,
  FillResult,
  FindArgs,
  FindResult,
  FramesListArgs,
  FramesListResult,
  GenerateLocatorArgs,
  GenerateLocatorResult,
  GoBackArgs,
  GoBackResult,
  GoForwardArgs,
  GoForwardResult,
  HoverArgs,
  HoverResult,
  InspectArgs,
  InspectResult,
  ListSessionsArgs,
  ListSessionsResult,
  NameRefArgs,
  NameRefResult,
  NavigateArgs,
  NavigateResult,
  NetworkReadArgs,
  NetworkReadResult,
  OpenSessionArgs,
  OpenSessionResult,
  PlanArgs,
  PlanResult,
  PressArgs,
  PressResult,
  ScreenshotArgs,
  ScreenshotResult,
  ScrollArgs,
  ScrollResult,
  SelectArgs,
  SelectResult,
  SetViewportArgs,
  SetViewportResult,
  SnapshotArgs,
  SnapshotResult,
  TextSearchArgs,
  TextSearchResult,
  VerifyAttributeArgs,
  VerifyCountArgs,
  VerifyPredicateArgs,
  VerifyResult,
  VerifyTextArgs,
  VerifyValueArgs,
  VerifyVisibleArgs,
  WaitForArgs,
  WaitForResult,
  WsReadArgs,
  WsReadResult,
} from "./tool-types.js";

/** Discriminated content item the SDK forwards from MCP results. */
export type BrowxaiContentItem =
  { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/**
 * The `{ content, data }` envelope. Almost every SDK method resolves to the
 * tool's own result and never returns this. A result that one value cannot hold
 * comes back as an envelope: an image item (`screenshot`, `screenshot_marks`,
 * `screenshot_region`), more than one content item, or no items.
 */
export interface BrowxaiResult<T = Record<string, unknown>> {
  /** Raw MCP content items, including the image items. */
  readonly content: ReadonlyArray<BrowxaiContentItem>;
  /** The first text item parsed as a JSON object, when it is one. */
  readonly data?: T;
}

/** Argument shape: an open record. Per-tool field names match the MCP `inputSchema`. */
export type BrowxaiArgs = Record<string, unknown>;

/**
 * Options for {@link createBrowxai}.
 */
export interface BrowxaiSdkOptions {
  /**
   * Endpoint of a running browxai server to attach to.
   *
   * - `unix:///path/to/sock` — Unix domain socket on macOS/Linux.
   * - `pipe://./pipe/name` — Windows named pipe.
   * - When omitted, the SDK runs the server in-process (single Node process,
   *   no subprocess, no socket) — appropriate for tests and single-script
   *   automation. To force a child-process posture, set `transport: "stdio-child"`.
   *
   * Other schemes are rejected at `createBrowxai()` time with a clear error.
   */
  readonly endpoint?: string;

  /**
   * Transport selector. Default behaviour:
   *   - if `endpoint` set         → "socket"
   *   - if `endpoint` unset       → "in-process"
   * Set `"stdio-child"` to spawn a `browxai` child process and speak MCP-over-
   * stdio to it; this is the right choice when the caller wants OS-level
   * process isolation but does not want to manage a long-lived server.
   */
  readonly transport?: "in-process" | "stdio-child" | "socket";

  /**
   * Path to the browxai CLI when using `stdio-child`. Defaults to the
   * `browxai` bin on `PATH`.
   */
  readonly command?: string;

  /** Extra args for the `stdio-child` command. */
  readonly args?: ReadonlyArray<string>;

  /** Environment for the spawned child (stdio-child only), laid over the
   *  parent's `BROWX_*` variables. */
  readonly env?: Record<string, string>;

  /**
   * Default session id to bind action calls to. When unset, every call
   * resolves to the lazy "default" session — same posture as the MCP path's
   * omitted-`session` field.
   */
  readonly session?: string;

  /**
   * Capability set the SDK is allowed to expose. Defaults to the server's
   * default set (read + navigation + action + human). Posture-broadening
   * capabilities (`eval`, `network-body`, `secrets`, `file-io`,
   * `byob-attach`, `extensions`, `stealth`, `captcha`, `credentials`,
   * `clipboard`) remain off-by-default — name them here to opt in.
   *
   * Two enforcement layers consult this set:
   *   1. The registry walker filters which methods are visible on the client.
   *   2. {@link BrowxaiClient.callTool} refuses unknown / off-capability tools
   *      at runtime so a `(client as any).eval_js({...})` escape hatch still
   *      fails closed.
   */
  readonly capabilities?: ReadonlyArray<Capability>;

  /**
   * Config overrides applied to the in-process server, with the keys a
   * `set_config` patch takes. They sit above the saved layers, and the server
   * environment's policy ceiling still bounds them. An unknown key or a bad
   * value rejects `createBrowxai()`. Ignored for the `stdio-child` and `socket`
   * transports (server-side config wins).
   */
  readonly config?: Record<string, unknown>;

  /**
   * Run the in-process server headless. Ignored for `stdio-child` and
   * `socket` transports (those rely on the server-side launch flags).
   */
  readonly headless?: boolean;

  /**
   * Attach-to-an-existing-Chrome endpoint, passed through to the in-process
   * server. Requires `byob-attach` in the server's `BROWX_CAPABILITIES`; the
   * server refuses every attached session without it.
   */
  readonly attachCdp?: string;
}

/**
 * The driver returned by {@link createBrowxai}. Every method is a typed
 * 1:1 wrapper over the matching MCP tool: args are forwarded, and the method
 * resolves to the tool's own result. A result that is one JSON text item comes
 * back parsed (an object or an array), a single plain-text result as a string,
 * and a result with an image or several items as a {@link BrowxaiResult}
 * envelope. Errors are unchanged: the SDK boundary throws, and a tool failure
 * on the server comes back as its message (a string) or as `{ ok: false, ... }`.
 */
export interface BrowxaiClient {
  // --- read ---
  snapshot(args?: SnapshotArgs): Promise<SnapshotResult>;
  find(args: FindArgs): Promise<FindResult>;
  frames_list(args?: FramesListArgs): Promise<FramesListResult>;
  screenshot(args?: ScreenshotArgs): Promise<ScreenshotResult>;
  console_read(args?: ConsoleReadArgs): Promise<ConsoleReadResult>;
  network_read(args?: NetworkReadArgs): Promise<NetworkReadResult>;
  ws_read(args?: WsReadArgs): Promise<WsReadResult>;
  inspect(args: InspectArgs): Promise<InspectResult>;
  text_search(args: TextSearchArgs): Promise<TextSearchResult>;
  extract(args: ExtractArgs): Promise<ExtractResult>;
  verify_visible(args: VerifyVisibleArgs): Promise<VerifyResult>;
  verify_text(args: VerifyTextArgs): Promise<VerifyResult>;
  verify_value(args: VerifyValueArgs): Promise<VerifyResult>;
  verify_count(args: VerifyCountArgs): Promise<VerifyResult>;
  verify_attribute(args: VerifyAttributeArgs): Promise<VerifyResult>;
  verify_predicate(args: VerifyPredicateArgs): Promise<VerifyResult>;
  generate_locator(args: GenerateLocatorArgs): Promise<GenerateLocatorResult>;
  plan(args: PlanArgs): Promise<PlanResult>;
  // --- navigation ---
  navigate(args: NavigateArgs): Promise<NavigateResult>;
  go_back(args?: GoBackArgs): Promise<GoBackResult>;
  go_forward(args?: GoForwardArgs): Promise<GoForwardResult>;
  scroll(args: ScrollArgs): Promise<ScrollResult>;
  set_viewport(args: SetViewportArgs): Promise<SetViewportResult>;
  // --- action ---
  click(args: ClickArgs): Promise<ClickResult>;
  fill(args: FillArgs): Promise<FillResult>;
  press(args: PressArgs): Promise<PressResult>;
  shortcut(args: BrowxaiArgs): Promise<Record<string, unknown>>;
  hover(args: HoverArgs): Promise<HoverResult>;
  select(args: SelectArgs): Promise<SelectResult>;
  choose_option(args: ChooseOptionArgs): Promise<ChooseOptionResult>;
  fill_form(args: FillFormArgs): Promise<FillFormResult>;
  wait_for(args: WaitForArgs): Promise<WaitForResult>;
  execute(args: ExecuteArgs): Promise<ExecuteResult>;
  // --- coordination ---
  await_human(args: AwaitHumanArgs): Promise<AwaitHumanResult>;
  name_ref(args: NameRefArgs): Promise<NameRefResult>;
  // --- session lifecycle ---
  open_session(args: OpenSessionArgs): Promise<OpenSessionResult>;
  close_session(args: CloseSessionArgs): Promise<CloseSessionResult>;
  close_sessions(args?: CloseSessionsArgs): Promise<CloseSessionsResult>;
  list_sessions(args?: ListSessionsArgs): Promise<ListSessionsResult>;

  /**
   * Call any registered tool by name. Reaches the SAME surface the MCP server
   * registers — the typed methods above are a curated ergonomic subset, not a
   * ceiling. Two refusals, both before anything hits the wire:
   *
   *   - the tool's capability is not in `opts.capabilities` →
   *     `BROWXAI_SDK_NOT_EXPOSED`, naming the capability and how to opt in.
   *   - the name is not a registered tool → `BROWXAI_SDK_UNKNOWN_TOOL`. A
   *     separate tag: no capability can make a typo callable.
   *
   * This is also the layer that closes the `(client as any).eval_js(...)`
   * escape hole: every typed method routes through `callTool`, so unrestricted
   * runtime indexing still lands on the gate.
   *
   * Resolves to the tool's result by the same rule as the typed methods. The
   * type argument states the shape you expect; nothing checks it, and the
   * default is `unknown`.
   */
  callTool<T = unknown>(name: string, args?: BrowxaiArgs): Promise<T>;

  /**
   * namespaced caller for plugin-registered tools. Indexed
   * twice: `client.plugins.<namespace>.<tool>(args)`. The wrapper
   * round-trips through {@link BrowxaiClient.callTool}, so
   * capability gating + the call-graph enforcement applied at the
   * server still fire.
   *
   * The default type is intentionally permissive — plugin authors
   * ship typed `.d.ts` overlays so consumers get `client.plugins.figma.moveNode`
   * autocomplete. Cast through `BrowxaiClientWithPlugins<Schema>`
   * (see docs/plugin-authoring.md) to enable the typed path.
   */
  readonly plugins: Record<string, Record<string, (args?: BrowxaiArgs) => Promise<unknown>>>;

  /** Every tool `callTool` will admit, snapshotted at construction: the
   *  registered surface filtered by the active capability set. Plugin tools
   *  are absent — the SDK resolves those at the server on dispatch. */
  readonly exposedTools: ReadonlyArray<string>;

  /** Capability set currently in effect on this client. */
  readonly capabilities: ReadonlySet<Capability>;

  /** Default session id every method binds to when `args.session` is omitted. */
  readonly session: string | undefined;

  /**
   * Close the session + (when applicable) terminate the spawned server.
   * Idempotent — a second call resolves to `undefined` immediately.
   */
  close(): Promise<void>;
}
