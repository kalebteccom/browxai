// Coordination / session-lifecycle tool argument and result-data shapes for
// the SDK surface.
//
// One section of the `tool-types` split. Shared primitives come from
// `tool-types-shared.js` (the leaf), never from the `tool-types.js` barrel that
// re-exports this file — that back-import would be a cycle. See `tool-types.ts`
// for the authoritative header.

import type { SessionArg } from "./tool-types-shared.js";

// =============================================================================
// Coordination / session lifecycle
// =============================================================================

export interface AwaitHumanArgs extends SessionArg {
  kind?: "acknowledge" | "confirm" | "choose" | "input";
  prompt: string;
  choices?: ReadonlyArray<string>;
  timeoutMs?: number;
  /** `input` only: a masked field, and the answer comes back as a `<NAME>`
   *  alias. Needs the `secrets` capability. */
  secret?: boolean;
  /** The alias a secret answer is registered under (default `HUMAN_SECRET`). */
  secretName?: string;
  /** `acknowledge` only: end the wait when the page shows it is done. Default
   *  `"auto"` (sign-in detection, arms only on a sign-in surface). Any `until`
   *  on another kind is refused. */
  until?:
    | "auto"
    | "none"
    | {
        urlMatches?: string;
        urlLeft?: true;
        cookie?: { name: string; domain?: string };
        selectorVisible?: string;
        selectorGone?: string;
        settleMs?: number;
      };
}
export interface AwaitHumanResultData {
  kind: string;
  value: unknown;
  /** Set when a secret answer was registered under this alias. */
  secretName?: string;
  timedOut: boolean;
  error?: string;
  /** True when a person, the operator or the caller cancelled the wait. */
  aborted?: boolean;
  /** `person` when a person answered, `detected` when detection ended the
   *  wait. Absent on a timeout or an error. */
  completedBy?: "person" | "detected";
  /** The path a person's answer came in on. */
  via?: "devtools" | "operator" | "control";
  /** Set when detection ended the wait. `url` is origin plus path. */
  detected?: { rule: "auto" | "until"; url: string };
}
export type AwaitHumanResult = AwaitHumanResultData;

export interface NameRefArgs extends SessionArg {
  name: string;
  ref: string;
}
export interface NameRefResultData {
  ok: boolean;
  name: string;
  ref: string;
}
export type NameRefResult = NameRefResultData;

export type SessionMode = "persistent" | "incognito" | "attached";
/** Browser engine a session runs on. Mirrors the host `EngineKind` (kept as a
 *  local literal so the SDK surface stays free of server-internal imports). */
export type EngineKind =
  | "chromium"
  | "firefox"
  | "webkit"
  | "android"
  | "safari"
  | "ios-app"
  | "android-app"
  | "electron"
  | "macos-app"
  | "windows-app"
  | "linux-app";
export interface OpenSessionArgs {
  /** Session id: a plain name (letters, digits, `.`, `_`, `-`; starts with a letter or
   *  digit; at most 128 characters), else `invalid-name`. */
  session: string;
  /** Default: the server's launch mode. `"attached"` needs the `byob-attach`
   *  capability (off by default). */
  mode?: SessionMode;
  /** Browser engine for this session, overriding the server default. Omit to
   *  inherit it (unchanged legacy behaviour). See the `open_session` tool docs
   *  for the per-engine mode constraints. */
  engine?: EngineKind;
  /** `persistent` mode only: a plain profile name. One live session per profile
   *  (`profile-in-use` otherwise). */
  profile?: string;
  /** Playwright device preset name, such as `"iPhone 14"`. */
  device?: string;
  /** Viewport in CSS px. Overrides a device preset's viewport. */
  viewport?: { width: number; height: number };
  dialogPolicy?: string;
  /** Inline blob from `dump_storage_state` or a workspace-rooted JSON path.
   *  Mutually exclusive with `authState`. */
  storageState?: string | Record<string, unknown>;
  /** Named slot saved with `auth_save`. Mutually exclusive with `storageState`.
   *  Needs `action`. */
  authState?: string;
  /** Record a HAR for the session; the file is written on `close_session`. Needs the
   *  `file-io` capability (off by default). */
  har?: {
    /** Workspace-rooted `.har` path (a `.zip` path is refused). */
    path?: string;
    mode?: "full" | "minimal";
    /** Default `"omit"` (no bodies). `"embed"` and `"attach"` need the `network-body`
     *  capability (off by default). */
    content?: "embed" | "attach" | "omit";
    urlFilter?: string;
  };
  /** Workspace-rooted HAR files to replay requests from. Needs `action`. Without
   *  `eval` only data and static requests are answered from them. */
  hars?: ReadonlyArray<string>;
}
export interface OpenSessionResultData {
  ok: boolean;
  session?: string;
  mode?: SessionMode;
  engine?: EngineKind;
  url?: string;
  openedAt?: string;
  /** Number of HAR files replayed, when `hars` was given. */
  harsReplay?: number;
  /** Which requests the replayed HARs answer, when `hars` was given: `"data"`
   *  (data and static requests) or `"all"` (the server has `eval`). */
  fulfils?: "data" | "all";
  /** On a refusal, its code when it has one: `"chrome-not-installed"` (no
   *  installed Google Chrome and no channel; `channel: "chromium"` opts in to the
   *  bundled build), `"invalid-name"`, `"unknown-engine"`. */
  code?: string;
  error?: string;
}
export type OpenSessionResult = OpenSessionResultData;

export interface CloseSessionArgs {
  session: string;
}
export interface CloseSessionResultData {
  ok: boolean;
  session: string;
  wasOpen: boolean;
}
export type CloseSessionResult = CloseSessionResultData;

export interface CloseSessionsArgs {
  prefix?: string;
  all?: boolean;
  idleMs?: number;
}
export interface CloseSessionsResultData {
  ok: boolean;
  closed?: ReadonlyArray<string>;
  count?: number;
  error?: string;
}
export type CloseSessionsResult = CloseSessionsResultData;

export type ListSessionsArgs = Record<string, never>;
export interface ListSessionsRow {
  id: string;
  mode: SessionMode;
  engine: EngineKind;
  url: string | null;
  pages: number | null;
  openedAt: string;
}
export interface ListSessionsResultData {
  sessions: ListSessionsRow[];
}
export type ListSessionsResult = ListSessionsResultData;
