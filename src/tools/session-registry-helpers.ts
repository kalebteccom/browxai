// Session-open mode selection, capability/profile preconditions, and browser
// launch dispatch for `buildSessionRegistry`. Kept separate from the entry
// assembly and teardown wiring in `session-registry.ts`.

import { openManagedSession } from "../session/managed.js";
import { openByobSession } from "../session/byob.js";
import { attachedIgnoredWarnings } from "./attached-ignored-options.js";
import type { EngineKind } from "../engine/index.js";
import {
  engineEntry,
  byobAttachNeedsEndpoint,
  engineIsAttachOnly,
  engineRequiresCapability,
  engineUsesBrowserProfile,
  engineVideoUnsupported,
} from "../engine/registry.js";
import { openIncognitoSession } from "../session/incognito.js";
import { resolveDevice } from "../session/device.js";
import type { BrowserSession, DeviceConfig } from "../session/types.js";
import type { OpenSpec, SessionMode, SessionRegistry } from "../session/registry.js";
import { NativeVideoRefusalError } from "../page/video.js";
import { resolveNativeVideoBasePath } from "../page/native-video.js";
import {
  resolveCreationOptions,
  type ResolvedCreationOptions,
} from "./session-creation-options.js";
import type { OperatorChannel } from "../helper/operator-channel.js";
import type { ApprovalStore } from "../policy/confirm.js";
import { log } from "../util/logging.js";
import type { DesktopPolicyRuntime } from "../engine/adapters/desktop/desktop-prompt-cooldown.js";
import {
  capabilitiesAssignment,
  capabilityMissing,
  type CapabilityConfig,
} from "../util/capabilities.js";
import { refuseHeldProfile } from "./ask-human-gate.js";
import { refuseAttachWithoutCapability } from "./byob-attach-gate.js";
import { EngineCapabilityRefused } from "./engine-capability-gate.js";
import {
  refuseLiveProfile,
  refuseLockedProfile,
  resolveProfileDir,
} from "../session/profile-guard.js";
import type { ConfigStore, ResolvedConfig } from "../util/config-store.js";
import { assertValidProfileName } from "../util/profile-name.js";
import type { Workspace } from "../util/workspace.js";
import type { StartOptions } from "./start-options.js";
import { docsUrl } from "../util/docs-links.js";
import type { EgressPolicy } from "../policy/egress-policy.js";

/** The createServer-owned locals the SessionRegistry factory + teardown close
 *  over. Bundled here so the construction expression moves verbatim: every
 *  callback body references these exactly as it did inline in `createServer`. */
export interface SessionRegistryDeps {
  opts: StartOptions;
  resolvedConfig: ResolvedConfig;
  configStore: ConfigStore;
  caps: CapabilityConfig;
  workspace: Workspace;
  serverEngine: EngineKind;
  serverDefaultMode: SessionMode;
  /** The operator channel, when the capability is on and the channel opened.
   *  Every session's bridge routes its human prompts through it. */
  operator?: OperatorChannel | null;
  /** Server-level grants. Closing a session drops the grants it held. */
  approvals?: ApprovalStore;
  /** The egress guard policy from the server's environment. Absent: the base
   *  policy, which still refuses metadata and link-local addresses. */
  egressPolicy?: EgressPolicy;
}

/** Default launch mode for a session given its (effective, per-session) engine
 *  and whether the server was started with a CDP attach endpoint. Mirrors the
 *  server-level `serverDefaultMode` (createServer) but keys on the PER-SESSION
 *  engine, so an explicit `open_session({engine:"android"})` defaults to
 *  `attached` even on a chromium-default server (android is attach-only). For
 *  any non-android engine the result is byte-identical to the legacy server
 *  default, so omitting `engine` changes nothing. */
export function defaultModeForEngine(
  engine: EngineKind,
  attachCdp: string | undefined,
): SessionMode {
  if (engineIsAttachOnly(engine)) return "attached";
  return attachCdp ? "attached" : "persistent";
}

export interface OpenedSessionState {
  sess: BrowserSession;
  mode: SessionMode;
  channel: string | undefined;
  headless: boolean;
  device: DeviceConfig | undefined;
  usesBrowserProfile: boolean;
  nativeVideoBasePath: string | undefined;
  creationReplayHars: ResolvedCreationOptions["creationReplayHars"];
  creationRecordHar: ResolvedCreationOptions["creationRecordHar"];
  creationRecordHarResolved: ResolvedCreationOptions["creationRecordHarResolved"];
  creationRecordVideoResolved: ResolvedCreationOptions["creationRecordVideoResolved"];
  /** Requested options that an attached session does not apply. */
  openWarnings: string[];
}

/** Validate capability, mode, profile, and creation preconditions, then open
 *  the underlying `BrowserSession` for `id`. */
export async function openSessionForRegistry(
  id: string,
  spec: OpenSpec | undefined,
  deps: SessionRegistryDeps,
  registry: SessionRegistry,
  desktopRuntime: DesktopPolicyRuntime,
): Promise<OpenedSessionState> {
  const { opts, configStore, caps, workspace, serverEngine, serverDefaultMode } = deps;
  const operator = deps.operator;
  // The id names the session's `.downloads/<id>` and `.artifacts/<id>`
  // directories, so it must be one plain name. Checked here because any tool
  // with a `session` argument creates its session lazily through this factory.
  assertValidProfileName("session id", id);
  // The engine for THIS session: an explicit `open_session({engine})`
  // overrides the server default; omitted => the server engine (legacy). One
  // server can therefore drive sessions on different engines at once.
  const effectiveEngine: EngineKind = spec?.engine ?? serverEngine;
  // The ENGINE-level capability gate (RFC 0008 §8). An engine whose session
  // broadens posture on its own (a native engine installs and launches
  // applications, drives an OS-level input pipeline and photographs the
  // screen before any tool runs) declares the capability it needs at
  // registration, and the refusal lands HERE, at session creation, because
  // that is what makes it un-reachable-around: every native tool needs a
  // native session first, so there is no second door.
  //
  // The engine->capability map is a row in the engine layer
  // (`engineRequiresCapability`), consulted generically, so this stays free
  // of the `engine === "<literal>"` branch the OCP contract forbids, and
  // adding such an engine is still one `registerEngine(...)` call.
  const engineCapability = engineRequiresCapability(effectiveEngine);
  if (engineCapability && capabilityMissing(engineCapability, caps)) {
    throw new EngineCapabilityRefused(
      `capability-required: session "${id}": the "${effectiveEngine}" engine needs the ` +
        `\`${engineCapability}\` capability, which is off by default. It launches ` +
        "applications and drives OS-level input outside the browser, so it is " +
        `opt-in. Add it to BROWX_CAPABILITIES and keep the defaults in the list ` +
        `(${capabilitiesAssignment(engineCapability)}), then restart the server. See ${docsUrl.threatModelConfiguring} ` +
        "for what it grants.",
      engineCapability,
    );
  }
  // Omitted engine keeps the exact legacy default mode (`serverDefaultMode`);
  // an explicit per-session engine resolves its own default (android =>
  // attached). Non-android explicit engines match the legacy default too.
  const mode: SessionMode =
    spec?.mode ??
    (spec?.engine !== undefined
      ? defaultModeForEngine(effectiveEngine, opts.attachCdp)
      : serverDefaultMode);
  // Every attach joins a browser browxai does not own, so `byob-attach` is
  // checked before anything else runs, including the creation-option
  // resolution below, which creates directories.
  if (mode === "attached") refuseAttachWithoutCapability(caps, id, effectiveEngine);
  // resolve the gated launch knobs *fresh* per session so a `set_config`
  // takes effect on the next open_session without a server restart.
  // `disableWebSecurity` is off by default; `channel` unset launches the
  // installed Chrome (refused when it is absent), and the per-session
  // spec wins. `chromiumSandbox` has no per-session form: it is operator policy.
  const launchConfig = configStore.resolve();
  const headless = opts.headless ?? launchConfig.headless;
  const disableWebSecurity = launchConfig.disableWebSecurity === true;
  const channel = spec?.channel ?? launchConfig.channel;
  const chromiumSandbox = launchConfig.chromiumSandbox;
  const chromiumSandboxSource = configStore.chromiumSandboxSource();
  const backgroundThrottling = spec?.backgroundThrottling;
  // resolve device/viewport: spec overrides config-store defaults.
  const device = resolveDevice({
    device: spec?.device ?? launchConfig.defaultDevice,
    viewport: spec?.viewport ?? launchConfig.defaultViewport,
  });
  const hasPageSubInterface = engineEntry(effectiveEngine).capabilities.subInterfaces.has("page");
  const usesBrowserProfile = engineUsesBrowserProfile(effectiveEngine);
  let nativeVideoBasePath: string | undefined;
  if (spec?.recordVideo) {
    const videoRefused = engineVideoUnsupported(effectiveEngine);
    if (videoRefused) {
      throw new NativeVideoRefusalError(videoRefused.code, videoRefused.error, videoRefused.hint);
    }
    if (!hasPageSubInterface) {
      // Validate workspace confinement and extension before opening a native
      // session or claiming a device lease.
      nativeVideoBasePath = resolveNativeVideoBasePath(
        workspace.root,
        id,
        spec.recordVideo.path,
        "open_session",
      );
    }
  }
  // Resolve the native context-creation primitives (creation-time
  // storageState w/ storageState/authState exclusivity, HAR recording, HAR
  // replay paths, video recording) from the spec. Pure: no browser yet.
  // Resolved EXACTLY ONCE: the helper performs the workspace-path safety
  // checks (parent-dir creation, missing-replay-file errors) as a side
  // effect, so re-calling it would double them.
  const creationOptions = resolveCreationOptions(id, workspace.root, spec, hasPageSubInterface);
  const {
    creationStorageState,
    creationReplayHars,
    creationRecordVideo,
    creationRecordVideoResolved,
  } = creationOptions;
  // `creationRecordHar*` stay mutable because the attached branch below
  // NULLS them out (BYOB Chrome is not-owned: we don't wire context-creation
  // primitives on it); everything else is read-only after resolution.
  let creationRecordHar = creationOptions.creationRecordHar;
  let creationRecordHarResolved = creationOptions.creationRecordHarResolved;
  let sess: BrowserSession;
  let openWarnings: string[] = [];
  if (mode === "attached") {
    // Only desktop CDP-attach engines (`chromium`, `electron`) require
    // BROWX_ATTACH_CDP; `android` discovers its endpoint over adb, and the
    // remaining engines handle attached mode in their own adapters. The fact
    // lives in the engine layer (`byobAttachNeedsEndpoint`) so this check
    // stays engine-agnostic (no engine literal branch).
    if (byobAttachNeedsEndpoint(effectiveEngine) && !opts.attachCdp) {
      throw new Error(
        `byob-attach-endpoint-required: session "${id}": mode "attached" on engine ` +
          `"${effectiveEngine}" requires the server to be started with BROWX_ATTACH_CDP ` +
          `(per-session attach endpoints aren't supported yet)`,
      );
    }
    openWarnings = attachedIgnoredWarnings(id, {
      seeding: !!creationStorageState,
      har: !!creationRecordHar,
      hars: !!creationReplayHars?.length,
    });
    creationRecordHar = undefined;
    creationRecordHarResolved = undefined;
    if (creationRecordVideo) {
      // Hard refusal: video has no runtime fallback (Playwright doesn't
      // expose mid-context video start), so a silent ignore would leave
      // the agent expecting a .webm that never lands. Surface it loudly.
      throw new Error(
        `session "${id}": \`recordVideo\` is not supported on attached sessions. ` +
          "Playwright can only start recording when it creates the browser context, " +
          "and browxai did not create this one. " +
          'Open a managed session (open_session({mode:"persistent"}) or {mode:"incognito"}) ' +
          "with {recordVideo:{...}} to record.",
      );
    }
    if (spec?.channel || backgroundThrottling) {
      log.warn(
        `session "${id}": ignoring \`channel\` and \`backgroundThrottling\` for an attached ` +
          "session. Both are launch-time settings, and whoever started that Chrome already " +
          "launched it. Use `browxai chrome start` (which takes " +
          "--disable-background-throttling) or your own launch flags for the attach target.",
      );
    }
    // Attached Chrome is not-owned: device emulation is best-effort
    // (viewport via Emulation in byob.ts); isMobile/touch/UA can't be
    // retro-applied to an existing context.
    sess = await openByobSession({
      attachCdp: opts.attachCdp,
      headless,
      browserType: effectiveEngine,
      sessionId: id,
    });
  } else if (mode === "incognito") {
    sess = await openIncognitoSession({
      headless,
      device,
      disableWebSecurity,
      channel,
      chromiumSandbox,
      chromiumSandboxSource,
      backgroundThrottling,
      storageState: creationStorageState,
      recordVideo: creationRecordVideo,
      browserType: effectiveEngine,
      sessionId: id,
    });
  } else {
    // persistent: an explicit `profile` names `<workspace>/profiles/<name>`;
    // otherwise every session of the workspace shares its default profile
    // (BROWX_DEFAULT_PROFILE when the operator set one). Two live sessions
    // cannot hold one profile, so the second is refused by name. An engine
    // with no browser profile (a desktop app, a phone) opens none, so no
    // profile guard applies to it and it records none for a browser
    // session to collide with. Its own lease rules still hold.
    let profileDir: string | undefined;
    if (usesBrowserProfile) {
      profileDir = resolveProfileDir(workspace, spec?.profile);
      refuseLiveProfile(registry.profiles, id, profileDir, spec?.profile);
      refuseLockedProfile(profileDir, id);
      refuseHeldProfile(registry, caps, id, profileDir, spec);
      registry.profiles.claim(profileDir, id);
    } else if (spec?.profile) {
      log.warn(
        `session "${id}": ignoring \`profile\` on the "${effectiveEngine}" engine, which ` +
          "opens no browser profile.",
      );
    }
    // first launch: no extensions registered yet (the registry is
    // mutated by the `extensions_*` tools post-creation, and a rebuild
    // path materialises the list into launch flags then).
    sess = await openManagedSession({
      headless,
      profileDir,
      device,
      disableWebSecurity,
      channel,
      chromiumSandbox,
      chromiumSandboxSource,
      backgroundThrottling,
      storageState: creationStorageState,
      recordVideo: creationRecordVideo,
      browserType: effectiveEngine,
      // Threaded on every branch, not just `attached`. It was attach-only
      // because the attach lane is the only one that FILED A LEASE, and the
      // native engine leases too, on a device serial rather than a CDP
      // target (RFC 0008, Honest limits: one UiAutomator owner per device).
      // Without it every native session claimed the lease under the same
      // fallback id, so a second session on one device was allowed through
      // and both sessions' dumps would have started failing.
      sessionId: id,
      // An engine that asks a person before its session exists (a desktop
      // app open) asks here. The session's bridge below wraps the same channel.
      operator: operator ?? null,
      desktopRuntime,
    });
  }
  return {
    sess,
    mode,
    channel,
    headless,
    device,
    usesBrowserProfile,
    nativeVideoBasePath,
    creationReplayHars,
    creationRecordHar,
    creationRecordHarResolved,
    creationRecordVideoResolved,
    openWarnings,
  };
}
