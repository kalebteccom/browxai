// browxai-managed config store.
//
// Precedence (lowest → highest):
//   built-in defaults < env (legacy BROWX_*) < user < project < session patch
//
// Persistent layers live in `<workspace>/config.json` as
// `{ "user": {...}, "project": {...} }`. Within browxai only set_config and
// reset_config change them, through `editConfigFile` (config-file-write.ts),
// which re-reads the file and applies just the patch, because the Browxai.app
// settings pane and other running servers write the same file. A malformed
// file stops the server at start and is never overwritten by a write.
//
// `workspace` (root path) is intentionally NOT config — it's the *location*
// the store itself lives at, resolved before the store exists.

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { log } from "./logging.js";
import { invariant } from "./invariant.js";
import { editConfigFile, MAX_CONFIG_FILE_BYTES } from "./config-file-write.js";
import { isToolListMode, parseToolList, TOOL_LIST_MODES, type ToolListMode } from "./tool-list.js";
import {
  isToolProfile,
  parseToolProfile,
  TOOL_PROFILES,
  type ToolProfile,
} from "./tool-profile.js";
import {
  CHROMIUM_SANDBOX_MODES,
  isChromiumSandboxMode,
  parseChromiumSandbox,
  type ChromiumSandboxMode,
  type ChromiumSandboxSource,
} from "./chromium-sandbox.js";
import type { CapabilitySources } from "./capabilities.js";
import { workspaceFileLabel } from "./workspace.js";
import {
  clampPolicy,
  policyAdjustments,
  policyCeiling,
  type PolicyCeiling,
} from "./config-ceiling.js";

/** Full resolved view consumed by the server. */
export interface ResolvedConfig {
  testAttributes: string[];
  capabilities: string[];
  confirmRequired: string[];
  allowedOrigins: string[];
  blockedOrigins: string[];
  headless: boolean;
  /** hard anti-wedge deadline (ms) applied to every action body /
   *  `eval_js` / read-CDP path. Default 5000. Per-call `timeoutMs` overrides.
   *  Clamped to [1, 3_600_000] at use. A real op completes well under this;
   *  raising it as a blanket masks no-ops/wedges. */
  actionTimeoutMs?: number;
  /** when true, `managed` / `incognito` sessions launch with
   *  `--disable-web-security --disable-site-isolation-trials` (SOP/CORS OFF
   *  browser-wide). Dangerous opt-in — off by default, loud-warned, and
   *  deliberately NOT mappable from the legacy env layer (set via MCP
   *  `set_config` or the managed config file only). No effect on
   *  `attached`/BYOB (externally launched). */
  disableWebSecurity?: boolean;
  /** Playwright browser `channel` for chromium sessions (`"chrome"`,
   *  `"msedge"`, `"chrome-beta"`, …) — launches the operator's installed
   *  browser. Unset ⇒ the installed Chrome when present, else the bundled
   *  Chromium; `"chromium"` pins the bundled build.
   *  Overridable per `open_session({channel})`. Firefox has its own
   *  `BROWX_FIREFOX_CHANNEL` and is unaffected. */
  channel?: string;
  /** default device-preset name for new sessions (Playwright device
   *  registry, e.g. "iPhone 14"). Overridable per `open_session`. */
  defaultDevice?: string;
  /** default viewport for new sessions. Overrides a preset's viewport
   *  when both are set. Overridable per `open_session`. */
  defaultViewport?: { width: number; height: number };
  /** CSS selectors for chrome/overlay elements (dev-build HMR widgets,
   *  devtools iframes, cookie/consent banners) that should be neutralised
   *  before the agent interacts with the page. A server-injected init
   *  script applies `pointer-events:none; display:none` to matches on every
   *  navigation — non-destructive (no node removal), config-driven, no
   *  agent JS. Default `[]` (feature off). */
  hideOverlaySelectors: string[];
  /** declarative plugin set. Mirrors what `plugins.json`
   *  declares; persisted alongside other config so `set_config({plugins})`
   *  and `get_config({scope:"resolved"}).plugins` work without hand-editing
   *  the plugins.json file. Plugin lifecycle is RESOLVED ONCE AT SERVER
   *  START — `set_config` persists, but takes effect on next restart
   *  (mirrors `capabilities`). Empty array = "no plugins declared". */
  plugins: string[];
  /** Which tools `tools/list` reports: `all` (default) or `enabled`, which leaves
   *  out the tools whose capability is off. A tool that is left out still refuses
   *  with its hint when called by name. Read once at server start. */
  toolList?: ToolListMode;
  /** How many tools `tools/list` reports: `full` (default) or `core`, a fixed set of
   *  24 tools plus plugin tools plus the `tool_catalog` discovery tool. A tool the
   *  profile leaves out still answers a call by name, through the same gate. Read
   *  once at server start. */
  toolProfile?: ToolProfile;
  /** Chromium's OS sandbox for the browsers browxai launches: `auto` (default) turns
   *  it on when the host supports it and falls back to `--no-sandbox` with a warning,
   *  `on` requires it, `off` keeps Playwright's default of no sandbox. Read when a
   *  session launches, so a change applies to the next `open_session`. A policy key:
   *  saved layers cannot go below the level the environment set. */
  chromiumSandbox?: ChromiumSandboxMode;
  /** Experimental / feature-flag knobs. Not stable; shallow-merged across layers. */
  unstable: Record<string, unknown>;
}

/** A partial override at one precedence layer. Every key optional. */
export type ConfigLayer = Partial<Omit<ResolvedConfig, "unstable">> & {
  unstable?: Record<string, unknown>;
};

export type PersistentScope = "user" | "project";
export type ConfigScope = "defaults" | "env" | PersistentScope | "session";

export const BUILTIN_DEFAULTS: ResolvedConfig = Object.freeze({
  testAttributes: Object.freeze(["data-testid", "data-test", "data-cy", "data-qa"]) as string[],
  capabilities: Object.freeze(["read", "navigation", "action", "human"]) as string[],
  confirmRequired: Object.freeze([
    "navigate_off_allowlist",
    "byob_action",
    "native_device_app",
    "native_desktop_app",
  ]) as string[],
  allowedOrigins: Object.freeze<string[]>([]) as string[],
  blockedOrigins: Object.freeze<string[]>([]) as string[],
  headless: false,
  hideOverlaySelectors: Object.freeze<string[]>([]) as string[],
  plugins: Object.freeze<string[]>([]) as string[],
  toolList: "enabled",
  toolProfile: "full",
  chromiumSandbox: "auto",
  unstable: Object.freeze({}),
});

const CONFIG_FILE = "config.json";

/** `BROWX_HEADLESS` truthiness: `1` or `true` (any case, surrounding space ignored). */
export function isHeadlessEnv(value: string | undefined): boolean {
  const v = value?.trim().toLowerCase();
  return v === "1" || v === "true";
}

/** Legacy `BROWX_*` env vars as a low-precedence layer (above defaults). */
export function envLayer(env: NodeJS.ProcessEnv = process.env): ConfigLayer {
  const layer: ConfigLayer = {};
  const list = (v?: string) => {
    if (!v) return undefined;
    const items = v
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return items.length > 0 ? items : undefined;
  };
  const ta = list(env.BROWX_TEST_ATTRIBUTES?.trim());
  if (ta) layer.testAttributes = ta;
  const caps = list(env.BROWX_CAPABILITIES?.trim());
  if (caps) layer.capabilities = caps;
  const cr = list(env.BROWX_CONFIRM_REQUIRED?.trim());
  if (cr) layer.confirmRequired = cr;
  const ao = list(env.BROWX_ALLOWED_ORIGINS?.trim());
  if (ao) layer.allowedOrigins = ao;
  const bo = list(env.BROWX_BLOCKED_ORIGINS?.trim());
  if (bo) layer.blockedOrigins = bo;
  const hl = env.BROWX_HEADLESS?.trim();
  if (hl) layer.headless = isHeadlessEnv(hl);
  const hos = list(env.BROWX_HIDE_OVERLAY_SELECTORS?.trim());
  if (hos) layer.hideOverlaySelectors = hos;
  const ch = env.BROWX_CHANNEL?.trim();
  if (ch) layer.channel = ch;
  // The two policy keys the env sets only as a ceiling for the persistent
  // layers (see config-ceiling.ts): the operator's opt-in to SOP-off launches,
  // and the plugins a saved `plugins` list may name.
  const dws = env.BROWX_DISABLE_WEB_SECURITY?.trim().toLowerCase();
  if (dws === "1" || dws === "true") layer.disableWebSecurity = true;
  const pl = list(env.BROWX_PLUGINS?.trim());
  if (pl) layer.plugins = pl;
  const tl = parseToolList(env.BROWX_TOOL_LIST);
  if (tl) layer.toolList = tl;
  const tp = parseToolProfile(env.BROWX_TOOL_PROFILE);
  if (tp) layer.toolProfile = tp;
  const cs = parseChromiumSandbox(env.BROWX_CHROMIUM_SANDBOX);
  if (cs) layer.chromiumSandbox = cs;
  return layer;
}

interface PersistedFile {
  user?: ConfigLayer;
  project?: ConfigLayer;
}

const LIST_KEYS = [
  "testAttributes",
  "capabilities",
  "confirmRequired",
  "allowedOrigins",
  "blockedOrigins",
  "hideOverlaySelectors",
  "plugins",
] as const;

/** Shape-check the persisted file. Unknown top-level sections are ignored; a
 *  known section that is not an object, or a list key that is not a string
 *  list, is malformed. */
function parsePersisted(raw: unknown): PersistedFile {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("top level is not an object");
  const out: PersistedFile = {};
  for (const scope of ["user", "project"] as const) {
    const layer = (raw as Record<string, unknown>)[scope];
    if (layer === undefined) continue;
    if (!layer || typeof layer !== "object" || Array.isArray(layer))
      throw new Error(`"${scope}" is not an object`);
    const rec = layer as Record<string, unknown>;
    for (const k of LIST_KEYS) {
      const v = rec[k];
      if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== "string")))
        throw new Error(`"${scope}.${k}" is not a list of strings`);
    }
    const confirmRequired = rec.confirmRequired;
    if (
      Array.isArray(confirmRequired) &&
      confirmRequired.some(
        (x: unknown) => typeof x === "string" && (x !== x.trim() || x.includes(",")),
      )
    )
      throw new Error(
        `"${scope}.confirmRequired" entries must not contain commas or surrounding whitespace`,
      );
    if (rec.headless !== undefined && typeof rec.headless !== "boolean")
      throw new Error(`"${scope}.headless" is not a boolean`);
    if (rec.disableWebSecurity !== undefined && typeof rec.disableWebSecurity !== "boolean")
      throw new Error(`"${scope}.disableWebSecurity" is not a boolean`);
    if (rec.unstable !== undefined && !isPlainObject(rec.unstable))
      throw new Error(`"${scope}.unstable" is not an object`);
    if (
      rec.actionTimeoutMs !== undefined &&
      (typeof rec.actionTimeoutMs !== "number" ||
        !Number.isFinite(rec.actionTimeoutMs) ||
        rec.actionTimeoutMs <= 0 ||
        rec.actionTimeoutMs > 3_600_000)
    )
      throw new Error(`"${scope}.actionTimeoutMs" is not a finite number in (0, 3600000]`);
    if (rec.channel !== undefined && typeof rec.channel !== "string")
      throw new Error(`"${scope}.channel" is not a string`);
    if (rec.defaultDevice !== undefined && typeof rec.defaultDevice !== "string")
      throw new Error(`"${scope}.defaultDevice" is not a string`);
    if (rec.defaultViewport !== undefined) {
      const vp = rec.defaultViewport;
      if (
        !isPlainObject(vp) ||
        typeof vp.width !== "number" ||
        !Number.isInteger(vp.width) ||
        vp.width <= 0 ||
        typeof vp.height !== "number" ||
        !Number.isInteger(vp.height) ||
        vp.height <= 0
      )
        throw new Error(`"${scope}.defaultViewport" must have positive integer width and height`);
    }
    const toolList = rec.toolList;
    if (toolList !== undefined && !isToolListMode(toolList))
      throw new Error(`"${scope}.toolList" is not one of ${TOOL_LIST_MODES.join(", ")}`);
    const toolProfile = rec.toolProfile;
    if (toolProfile !== undefined && !isToolProfile(toolProfile))
      throw new Error(`"${scope}.toolProfile" is not one of ${TOOL_PROFILES.join(", ")}`);
    const chromiumSandbox = rec.chromiumSandbox;
    if (chromiumSandbox !== undefined && !isChromiumSandboxMode(chromiumSandbox))
      throw new Error(
        `"${scope}.chromiumSandbox" is not one of ${CHROMIUM_SANDBOX_MODES.join(", ")}`,
      );
    out[scope] = layer;
  }
  return out;
}

/** True when `BROWX_CONFIG_READONLY` asks for a read-only config store. */
export function configReadonlyFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.BROWX_CONFIG_READONLY?.trim().toLowerCase();
  return v === "1" || v === "true";
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** True when the saved config of owner `fileUid` may be read: this user, root, or
 *  the owner of the workspace folder, who can replace the file anyway. That is a
 *  container running as root over a volume of the host user, or a root-owned
 *  mount. Windows has no user ids, so `me` is undefined there. */
export function configOwnerAccepted(
  fileUid: number,
  workspaceUid: number,
  me: number | undefined,
): boolean {
  return me === undefined || fileUid === me || fileUid === 0 || fileUid === workspaceUid;
}

/** Open and read the config file through one descriptor with bounded size,
 *  regular-file and owner checks. Preserves dotfile symlink following on read
 *  (writes refuse symlinks via `editConfigFile`). Returns null on ENOENT. */
function readBoundedConfigFile(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return null;
    if (code === "EISDIR") throw new Error("config file is not a regular file");
    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      let isNonFile = false;
      try {
        isNonFile = !statSync(path).isFile();
      } catch {
        // Original openSync error is more accurate if statSync fails.
      }
      if (isNonFile) throw new Error("config file is not a regular file");
    }
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("config file is not a regular file");
    if (!configOwnerAccepted(st.uid, statSync(dirname(path)).uid, process.getuid?.()))
      throw new Error(
        `config file is owned by another user (uid ${st.uid}), who is neither root nor the owner of the workspace folder`,
      );
    if (st.size > MAX_CONFIG_FILE_BYTES)
      throw new Error(`config file is larger than ${MAX_CONFIG_FILE_BYTES} bytes`);
    const chunks: Buffer[] = [];
    let total = 0;
    // cap: stops at EOF or one read past MAX_CONFIG_FILE_BYTES.
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      if (total > MAX_CONFIG_FILE_BYTES)
        throw new Error(`config file is larger than ${MAX_CONFIG_FILE_BYTES} bytes`);
      chunks.push(chunk.subarray(0, n));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** `patch` over `current`: keys replace, `unstable` shallow-merges. Keys of
 *  `current` the patch does not name, known or not, are kept. */
function mergeLayer(current: ConfigLayer | undefined, patch: ConfigLayer): ConfigLayer {
  const base = current ?? {};
  const unstable = isPlainObject(base.unstable) ? base.unstable : {};
  return {
    ...base,
    ...patch,
    ...(isPlainObject(patch.unstable)
      ? { unstable: { ...unstable, ...patch.unstable } }
      : patch.unstable !== undefined
        ? { unstable }
        : {}),
  };
}

export class ConfigStore {
  private filePath: string;
  private workspaceRoot: string;
  private persisted: PersistedFile = {};
  private env: ConfigLayer;
  /** Set from `BROWX_CONFIG_READONLY`. The persistent layers still load and
   *  resolve; only writes are refused. */
  readonly readonly: boolean;
  /** The embedder's `session` layer, held for the life of the process. */
  private sessionPatch: ConfigLayer | undefined;

  constructor(
    workspaceRoot: string,
    env: NodeJS.ProcessEnv = process.env,
    opts: { onMalformed?: "throw" | "ignore"; sessionPatch?: ConfigLayer } = {},
  ) {
    this.sessionPatch = opts.sessionPatch;
    this.workspaceRoot = workspaceRoot;
    this.filePath = join(workspaceRoot, CONFIG_FILE);
    this.env = envLayer(env);
    this.readonly = configReadonlyFromEnv(env);
    this.load(opts.onMalformed ?? "throw");
  }

  /** A malformed file fails loudly by default. Ignoring it would drop the
   *  operator's saved narrowing (tighter origins, extra confirm hooks), and a
   *  tool that can write into the workspace could force that by corrupting the
   *  file. Only the browser-free metadata collector tolerates it. */
  private load(onMalformed: "throw" | "ignore"): void {
    try {
      const content = readBoundedConfigFile(this.filePath);
      if (content === null) return;
      const raw = JSON.parse(content) as unknown;
      this.persisted = parsePersisted(raw);
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      if (onMalformed === "throw")
        throw new Error(
          `config: ${this.filePath} is malformed (${why}). Fix or remove it; browxai will not ` +
            "start on a config file it cannot read, because ignoring it would drop saved restrictions.",
        );
      log.warn(`config: ${CONFIG_FILE} is malformed, so the saved layers are ignored`, {
        error: why,
      });
      this.persisted = {};
    }
  }

  /** Apply one edit to the file as it is on disk now, not to the copy this
   *  store loaded: another server or the Browxai.app pane may have changed it
   *  since, and keys this store does not know must survive. Throws
   *  `ConfigWriteError` and leaves the file as it was when the file is a link,
   *  not this user's, too large, malformed, or keeps changing. */
  private write(edit: (file: Record<string, unknown>) => void): void {
    editConfigFile(this.filePath, parsePersisted, edit);
  }

  /** Merge one layer onto an accumulator. Arrays replace; unstable shallow-merges. */
  private static apply(acc: ResolvedConfig, layer: ConfigLayer | undefined): ResolvedConfig {
    if (!layer) return acc;
    const baseUnstable = isPlainObject(acc.unstable) ? acc.unstable : {};
    return {
      testAttributes: layer.testAttributes ?? acc.testAttributes,
      capabilities: layer.capabilities ?? acc.capabilities,
      confirmRequired: layer.confirmRequired ?? acc.confirmRequired,
      allowedOrigins: layer.allowedOrigins ?? acc.allowedOrigins,
      blockedOrigins: layer.blockedOrigins ?? acc.blockedOrigins,
      headless: layer.headless ?? acc.headless,
      actionTimeoutMs: layer.actionTimeoutMs ?? acc.actionTimeoutMs,
      disableWebSecurity: layer.disableWebSecurity ?? acc.disableWebSecurity,
      channel: layer.channel ?? acc.channel,
      defaultDevice: layer.defaultDevice ?? acc.defaultDevice,
      defaultViewport: layer.defaultViewport ?? acc.defaultViewport,
      hideOverlaySelectors: layer.hideOverlaySelectors ?? acc.hideOverlaySelectors,
      plugins: layer.plugins ?? acc.plugins,
      toolList: layer.toolList ?? acc.toolList,
      toolProfile: layer.toolProfile ?? acc.toolProfile,
      chromiumSandbox: layer.chromiumSandbox ?? acc.chromiumSandbox,
      unstable: isPlainObject(layer.unstable)
        ? { ...baseUnstable, ...layer.unstable }
        : baseUnstable,
    };
  }

  /** The precedence chain as DATA (RFC 0004 P4 / D6) — replacing the four
   *  fixed-order `apply` calls + the `getLayer` switch. The array order IS the
   *  precedence, applied lowest → highest: env < user < project < session, atop
   *  the built-in defaults base. CRITICAL: reordering this array silently
   *  changes which layer wins, so the order is pinned by the config-store unit
   *  tests for every layer permutation. `read(store, sessionPatch)` returns the
   *  raw pre-merge layer for that scope (the same value the old `getLayer` arm
   *  returned). Adding a layer is one entry here, not edits to two methods.
   *
   *  `defaults` is NOT in this array: it is the base accumulator, not an
   *  override layer (`getLayer("defaults")` returns the resolved base directly).
   *  `session` is the patch passed to `resolve()`, else the one the store was
   *  built with. */
  private static readonly PRECEDENCE: ReadonlyArray<{
    scope: Exclude<ConfigScope, "defaults">;
    read: (store: ConfigStore, sessionPatch?: ConfigLayer) => ConfigLayer | undefined;
  }> = [
    { scope: "env", read: (s) => s.env },
    { scope: "user", read: (s) => s.persisted.user },
    { scope: "project", read: (s) => s.persisted.project },
    { scope: "session", read: (s, sessionPatch) => sessionPatch ?? s.sessionPatch },
  ];

  /** Resolve the full config. `sessionPatch` is the highest-precedence layer.
   *  Iterates `PRECEDENCE` low → high atop the defaults base — byte-identical to
   *  the old fixed `apply(env) → apply(user) → apply(project) → apply(session)`
   *  sequence, now data-driven. */
  resolve(sessionPatch?: ConfigLayer): ResolvedConfig {
    // L8: the precedence chain must be non-empty and `session` must be its
    // highest-precedence (last) layer — the whole contract of `resolve()` is
    // "apply lowest → highest, session wins". A reordering that demoted `session`
    // would silently let a persisted layer override an open_session patch. The
    // PRECEDENCE array is a fixed module constant ending in `session`, so this
    // holds on every call; the invariant pins the ordering contract at the one
    // place it is depended on, complementing the per-permutation unit tests.
    const chain = ConfigStore.PRECEDENCE;
    invariant(chain.length > 0, "config precedence chain is empty");
    invariant(
      chain[chain.length - 1]!.scope === "session",
      "config precedence: `session` must be the highest-precedence layer",
    );
    return clampPolicy(this.resolveUnbounded(sessionPatch), this.ceiling());
  }

  /** The precedence merge before the ceiling is applied. */
  private resolveUnbounded(sessionPatch?: ConfigLayer): ResolvedConfig {
    let acc: ResolvedConfig = { ...BUILTIN_DEFAULTS, unstable: { ...BUILTIN_DEFAULTS.unstable } };
    for (const layer of ConfigStore.PRECEDENCE) {
      acc = ConfigStore.apply(acc, layer.read(this, sessionPatch));
    }
    return acc;
  }

  /** The operator's policy ceiling: the env layer, else the built-in defaults.
   *  No saved or session layer may loosen a key past it (config-ceiling.ts). */
  ceiling(): PolicyCeiling {
    return policyCeiling(this.env, BUILTIN_DEFAULTS);
  }

  /** Policy keys where the persisted layers asked for more than the ceiling
   *  allows. The resolved view ignores that part; the server warns at start. */
  policyAdjustments(): string[] {
    return policyAdjustments(this.resolveUnbounded(), this.resolve());
  }

  /** The widest capability list any layer may resolve to: `BROWX_CAPABILITIES`
   *  when set, else the built-in default set. A saved or session `capabilities`
   *  list can only narrow it. The operator sets the ceiling in the server's
   *  environment; `set_config` is agent-reachable, so it must never widen what
   *  the next server start enables. */
  capabilityCeiling(): string[] {
    return [...(this.env.capabilities ?? BUILTIN_DEFAULTS.capabilities)];
  }

  /** Capabilities a persisted or session layer names that the ceiling does not allow.
   *  They are dropped from the resolved view; the server warns once at start. */
  droppedCapabilities(): string[] {
    const ceiling = new Set(this.capabilityCeiling());
    const named = new Set<string>();
    for (const scope of ["user", "project"] as const) {
      for (const c of this.persisted[scope]?.capabilities ?? []) named.add(c);
    }
    for (const c of this.sessionPatch?.capabilities ?? []) named.add(c);
    return [...named].filter((c) => !ceiling.has(c));
  }

  /** The inputs to the start-time capability set, for a refusal that says why a
   *  capability is off. The saved list that wins is the highest persisted layer
   *  that sets `capabilities` (project over user); the merge replaces the
   *  start-time list with it and the ceiling then drops what the start-time list
   *  does not hold, so the effective set is saved list AND ceiling. */
  capabilitySources(): CapabilitySources {
    const scope = (["project", "user"] as const).find(
      (s) => this.persisted[s]?.capabilities !== undefined,
    );
    const list = scope ? this.persisted[scope]?.capabilities : undefined;
    return {
      ceiling: this.capabilityCeiling(),
      ceilingFromEnv: this.env.capabilities !== undefined,
      ...(scope && list ? { saved: { scope, list: [...list] } } : {}),
      configFile: workspaceFileLabel(this.workspaceRoot, CONFIG_FILE),
    };
  }

  /** The layer the effective `chromiumSandbox` came from: the highest layer that
   *  names the value the resolved config holds. `default` when no layer does. */
  chromiumSandboxSource(): ChromiumSandboxSource {
    const effective = this.resolve().chromiumSandbox;
    if (this.persisted.project?.chromiumSandbox === effective) return "project";
    if (this.persisted.user?.chromiumSandbox === effective) return "user";
    if (this.env.chromiumSandbox === effective) return "env";
    return "default";
  }

  /** Inspect one layer (raw, pre-merge) — for `get_config({ scope })`. Reads the
   *  same `PRECEDENCE` array `resolve()` iterates, so the inspected layer and the
   *  applied layer can never diverge. `defaults` returns the base directly (it is
   *  not an override layer); `session` is never held here, so its raw view is
   *  `{}` — both preserved exactly. */
  getLayer(scope: ConfigScope): ConfigLayer | ResolvedConfig {
    if (scope === "defaults") return BUILTIN_DEFAULTS;
    const entry = ConfigStore.PRECEDENCE.find((l) => l.scope === scope);
    // every scope returns its stored layer (or `{}` when unset).
    return entry?.read(this) ?? {};
  }

  /** Persist a patch into `user` or `project`. The file gets the patch merged
   *  onto what it holds now; this store's copy gets it merged onto what the
   *  copy held. The copy never takes in another writer's change, so nothing read
   *  from disk after start reaches what this server resolves. The live
   *  capability set is fixed at start in any case (server.ts). */
  setLayer(scope: PersistentScope, patch: ConfigLayer): void {
    this.assertWritable();
    this.write((file) => {
      file[scope] = mergeLayer(file[scope] as ConfigLayer | undefined, patch);
    });
    this.persisted[scope] = mergeLayer(this.persisted[scope], patch);
    log.info(`config: set scope="${scope}"`, { keys: Object.keys(patch) });
  }

  private assertWritable(): void {
    if (this.readonly)
      throw new Error(
        "config-readonly: BROWX_CONFIG_READONLY is set, so the config store refuses writes. Unset it and restart the server to change saved config.",
      );
  }

  /** Clear a persistent layer entirely. */
  resetLayer(scope: PersistentScope): void {
    this.assertWritable();
    this.write((file) => {
      delete file[scope];
    });
    delete this.persisted[scope];
    log.info(`config: reset scope="${scope}"`);
  }
}

/**
 * Adapter: render a `ResolvedConfig` as an env-shaped record so the existing
 * env-driven resolvers (`resolveCapabilities` / `resolveOriginPolicy` /
 * `resolveConfirmHooks` / `resolveConfig`) can consume the *fully resolved*
 * precedence chain without each being rewritten. Precedence is already applied
 * in `ConfigStore.resolve()`; this just re-expresses the result in the shape
 * those functions parse.
 */
export function resolvedToEnv(c: ResolvedConfig): NodeJS.ProcessEnv {
  return {
    BROWX_TEST_ATTRIBUTES: c.testAttributes.join(","),
    // A lone comma parses as the empty list.
    BROWX_CAPABILITIES: c.capabilities.join(",") || ",",
    BROWX_CONFIRM_REQUIRED: c.confirmRequired.join(","),
    BROWX_ALLOWED_ORIGINS: c.allowedOrigins.join(","),
    BROWX_BLOCKED_ORIGINS: c.blockedOrigins.join(","),
    BROWX_HEADLESS: c.headless ? "1" : "",
  };
}
