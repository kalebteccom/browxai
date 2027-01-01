import { engineDeclares, requireCdp, requirePlaywright } from "../engine/index.js";
import {
  engineEntry,
  engineStartTimeoutMs,
  type SubstrateDeps,
  type PostWireDeps,
} from "../engine/registry.js";
import "../engine/register-engines.js";
import { newEmulationState } from "../session/emulation.js";
import { SessionRegistry, type SessionEntry } from "../session/registry.js";
import { hostFreeSubstrateDeps } from "../session/substrate-deps.js";
import { newExtensionRegistry } from "../session/extensions.js";
import { WedgeTracker } from "../session/wedge.js";
import { SessionMetrics } from "../session/metrics.js";
import { DialogPolicyState } from "../session/dialog.js";
import { PermissionPolicyState } from "../session/permission.js";
import { NotificationPolicyState } from "../session/notification.js";
import { FsPickerPolicyState } from "../session/fs-picker.js";
import { DeviceEmulationState as WebDeviceEmulationState } from "../session/device-emu.js";
import { RefRegistry } from "../page/refs.js";
import { FrameRegistry } from "../page/frames.js";
import { WsInteractiveRegistry } from "../page/ws-interactive.js";
import { WorkersRegistry } from "../page/workers.js";
import { EmulationRegistry } from "../page/emulation.js";
import { ClockRegistry } from "../page/clock.js";
import { SeededRandomRegistry } from "../page/seed-random.js";
import { PerfTracingState } from "../page/perf.js";
import { CoverageTrackerState } from "../page/coverage.js";
import { RegionRegistry } from "../page/regions.js";
import { DownloadsRegistry } from "../page/downloads.js";
import { ArtifactsRegistry } from "../session/artifacts.js";
import { SecretRegistry } from "../util/secrets.js";
import { ClipboardBuffer } from "../page/clipboard.js";
import { ConsoleBuffer } from "../page/console.js";
import {
  newHarRecorderState,
  applyHarReplay,
  startSessionHar,
  closeWithHar,
  drainHarWarnings,
} from "../page/har.js";
import { sessionHarFinalizer } from "../page/har-scrub.js";
import { NativeVideoRefusalError, newVideoRecorderState } from "../page/video.js";
import { startNativeVideo } from "../page/native-video.js";
import type { CaptureSubstrate } from "../page/capture-substrate.js";
import { BrowxBridge } from "../helper/bridge.js";
import { cdpViewSource } from "../helper/operator-screencast.js";
import { Recorder } from "../page/recording.js";
import { ReplaySession } from "../replay/session.js";
import { FeedbackMemory } from "../page/learning.js";
import { log } from "../util/logging.js";
import { DesktopPolicyRuntime } from "../engine/adapters/desktop/desktop-prompt-cooldown.js";
import { wireOperatorDesktopLists } from "../engine/adapters/desktop/desktop-live-lists.js";
import { capabilityMissing } from "../util/capabilities.js";
import { bestEffort, closeGuarded } from "../session/guarded-close.js";
import { teardownCall } from "../util/deadline.js";
import { BASE_EGRESS_POLICY, describeEgressPolicy } from "../policy/egress-policy.js";
import { EgressLog } from "../policy/egress-log.js";
import { openSessionForRegistry, type SessionRegistryDeps } from "./session-registry-helpers.js";

export { defaultModeForEngine, type SessionRegistryDeps } from "./session-registry-helpers.js";

/**
 * Build the per-session `SessionRegistry`, the composition root's session
 * factory + teardown pair. Moved out of `createServer` verbatim: the "default"
 * session is still created lazily on the first browser-touching tool call, and
 * every factory/teardown body is byte-identical to the inline version. The
 * createServer locals each callback references (config, caps, workspace, ...)
 * arrive through `deps`.
 */
export function buildSessionRegistry(deps: SessionRegistryDeps): SessionRegistry {
  const { configStore, caps, workspace, serverEngine, operator, approvals, egressPolicy } = deps;
  // This server's OWN post-wire deps (caps / configStore / workspace), threaded
  // explicitly into `engineEntry(...).postWire(entry, serverPostWireDeps)` per
  // session, never a module-global. A module-global would let a SECOND server in
  // the same process (the in-process SDK transport composes one server per
  // transport) overwrite this server's caps gate + workspace sandbox-root, so its
  // post-wire could install another server's action-gated wrappers / stealth
  // scripts on THIS server's sessions. The closure-owned local makes that
  // impossible: every session this registry opens wires with exactly these deps.
  const serverPostWireDeps: PostWireDeps = { caps, configStore, workspace, egressPolicy };
  if (egressPolicy) log.info("egress guard", { policy: describeEgressPolicy(egressPolicy) });
  const desktopRuntime = new DesktopPolicyRuntime();
  wireOperatorDesktopLists(operator, desktopRuntime);
  // The substrate deps the registry resolves its substrates with. It holds none
  // of the server's host config (`ctxFor` / `describeTarget` / `save` are
  // host-build's), so each of those throws if reached, lazily, when called. The
  // registry drives `snapshot` and `network` at session creation and the capture
  // port's video flush at teardown; `screenshot` on that same capture object
  // still refuses. Shared with the extension-context rebuild.
  const registrySubstrateDeps: SubstrateDeps = hostFreeSubstrateDeps("session-registry");
  /** The capture port for a session, from the engine's own bundle.
   *
   *  Teardown-only, and only for `prepareVideoSave`. Flushing a recording is the
   *  one capture member that needs no host closure, and routing it through the
   *  port is what takes the last Playwright-`Page` read out of the teardown path:
   *  an engine with no `Page` answers `null` instead of throwing at
   *  `requirePage`, and RFC 0008 §5's segmented native writer has somewhere to
   *  land. (RFC 0009 P3.) */
  const captureFor = (e: SessionEntry): CaptureSubstrate =>
    engineEntry(e.session.engine).makeSubstrates(registrySubstrateDeps).capture(e);
  const registry: SessionRegistry = new SessionRegistry(
    async (id, spec): Promise<SessionEntry> => {
      const {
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
      } = await openSessionForRegistry(id, spec, deps, registry, desktopRuntime);
      // HAR recorder state; `open_session({har})` starts its recording below.
      const harState = newHarRecorderState();
      // The per-engine substrate bundle: the EngineRegistry resolves it once per
      // session (RFC 0004 D1). The seven selectors (actions/capture/storage/script/
      // emulation/snapshot/network) are the engine's own concern; here we use the
      // snapshot/network pair to wire the session's substrates. A `{ session }`
      // partial is enough for those two (they read only `e.session`); the substrate
      // deps are this server's own (action/capture deps unreachable on this path).
      const substrates = engineEntry(sess.engine).makeSubstrates(registrySubstrateDeps);
      const substrateSeed = { session: sess, mode } as SessionEntry;
      // safari is the first non-Playwright engine: it has no Playwright Page, no
      // Playwright BrowserContext. The few creation-config steps below that need
      // the per-session creation locals (HAR/video state init, HAR replay) stay in
      // the factory, keyed on the engine's Playwright-Page capability (`!sess.safari`,
      // a capability check, not an engine-name branch). The full post-creation
      // attach set (console / bridge / dialog / permission / notification /
      // fs-picker / downloads / overlay / stealth / device-emulation / ws-interactive
      // / workers) has been RELOCATED into the engine's `postWire` (called after the
      // entry is assembled), so the 17 scattered `!== "safari"` guards collapse into
      // one engine-agnostic call: byte-identical, only owned by the engine now.
      const hasPlaywrightPage = engineDeclares(sess.engine, "page");
      // Initialise video recorder state. Playwright wires `recordVideo` at
      // context creation and finalizes on close; native engines (`android-app`,
      // `ios-app` simulator) start a child recorder right here and finalize on
      // `stop_video` or `close_session`. Any refusal or start failure closes
      // `sess` first so no device lease or driver session is leaked.
      const videoState = newVideoRecorderState();
      let unsubConsole: (() => void) | undefined;
      let createdEntry: SessionEntry | undefined;
      try {
        if (creationRecordVideoResolved && hasPlaywrightPage) {
          videoState.active = true;
          videoState.targetPath = creationRecordVideoResolved.targetPath;
          videoState.stagingDir = creationRecordVideoResolved.stagingDir;
          videoState.size = creationRecordVideoResolved.size;
          videoState.startedAt = Date.now();
        } else if (spec?.recordVideo && !hasPlaywrightPage) {
          const nativeHandle = sess.native?.();
          if (!nativeHandle) {
            throw new NativeVideoRefusalError(
              "native-video-unsupported",
              `native-video-unsupported: video recording is not supported on the "${sess.engine}" engine.`,
              "Use `screenshot` for still captures.",
            );
          }
          await startNativeVideo(nativeHandle, videoState, {
            workspaceRoot: workspace.root,
            sessionId: id,
            cfg: spec.recordVideo,
            ...(nativeVideoBasePath ? { preResolvedBasePath: nativeVideoBasePath } : {}),
          });
        }
        // Apply HAR replay file(s) post-create. `routeFromHAR` is wired with
        // `notFound:"fallback"` so a request not in the archive falls through
        // to live network, the safer default. Never on an attached session: the
        // routes would cover every tab of a context browxai does not own.
        // One handle for both HAR steps below: the replay routes and, once the
        // secrets exist, the `open_session({har})` recording.
        // Fetched only when a HAR step needs it: fake and native pages in the
        // architecture fixtures have no `context()`.
        const replayHars = mode === "attached" ? undefined : creationReplayHars;
        const needsHarContext =
          hasPlaywrightPage && (!!replayHars?.length || !!creationRecordHarResolved);
        const harContext = needsHarContext ? requirePlaywright(sess).context : null;
        if (replayHars?.length && harContext) {
          await applyHarReplay(harContext, replayHars, spec?.harsFulfils);
        }
        // per-session console buffer subscribed through the engine's
        // EventSubstrate (RFC 0009 P4), so Playwright, Safari BiDi, and
        // synthetic engines all feed `console_read` through one port.
        const consoleBuf = new ConsoleBuffer();
        const eventSub = substrates.events(substrateSeed);
        unsubConsole = consoleBuf.attachEvents(eventSub);
        // The network/WS substrate is selected by engine capability via the bundle:
        // chromium (CDP present) gets the verbatim CDP NetworkBuffer/WsBuffer/tap;
        // firefox/webkit get the Playwright context-event buffers; safari the no-op.
        // The session-wide rings attach once here; the action window mints its
        // per-action tap from the substrate and `network_body` fetches through it,
        // so the network tools + the envelope's network slice run on every engine.
        const networkSub = substrates.network(substrateSeed);
        await networkSub.attach();
        // per-session secrets registry. Empty until `register_secret` is
        // called; the egress sinks below all reference this same instance so
        // a later register-call lights up masking globally for the session.
        const secretsReg = new SecretRegistry();
        consoleBuf.setSecrets(secretsReg);
        networkSub.setSecrets(secretsReg);
        // A finished HAR is scrubbed with this session's secrets, or deleted
        // when it cannot be (fail closed). Used by `stop_har`, the recording
        // budget and teardown alike.
        harState.finalize = sessionHarFinalizer(
          workspace.root,
          capabilityMissing("secrets", caps) ? null : secretsReg,
          !capabilityMissing("network-body", caps),
          harState,
        );
        // `open_session({har})`: record from the start through the same
        // recorder `start_har` uses, so the budget and `stop_har` apply.
        if (creationRecordHarResolved && harContext) {
          await startSessionHar(harContext, harState, {
            ...creationRecordHarResolved,
            ...(creationRecordHar?.urlFilter !== undefined
              ? { urlFilter: creationRecordHar.urlFilter }
              : {}),
          });
        }
        const br = new BrowxBridge({
          operator,
          sessionId: id,
          mask: (v) => secretsReg.applyMaskDeep(v),
        });
        const downloadsReg = new DownloadsRegistry(
          workspace.sub(`.downloads/${id}`),
          workspace.root,
        );
        downloadsReg.setSecrets(secretsReg);
        const entry: SessionEntry = {
          id,
          mode,
          session: sess,
          refs: new RefRegistry(secretsReg),
          snapshotSubstrate: substrates.snapshot(substrateSeed),
          networkSubstrate: networkSub,
          eventSubstrate: eventSub,
          unwire: unsubConsole,
          frames: new FrameRegistry(),
          console: consoleBuf,
          network: networkSub.http,
          ws: networkSub.ws,
          bridge: br,
          recorder: new Recorder(),
          feedback: new FeedbackMemory(),
          clipboard: new ClipboardBuffer(),
          wsInteractive: new WsInteractiveRegistry(),
          workers: new WorkersRegistry(),
          regions: new RegionRegistry(),
          emulation: new EmulationRegistry(),
          clock: new ClockRegistry(),
          seededRandom: new SeededRandomRegistry(),
          perf: new PerfTracingState(),
          coverage: new CoverageTrackerState(secretsReg),
          wedge: new WedgeTracker(),
          metrics: new SessionMetrics(),
          dialog: new DialogPolicyState(spec?.dialogPolicy ?? { mode: "raise" }),
          permission: new PermissionPolicyState(spec?.permissionPolicy ?? { mode: "raise" }),
          notification: new NotificationPolicyState(spec?.notificationPolicy ?? { mode: "allow" }),
          fsPicker: new FsPickerPolicyState(spec?.fsPickerPolicy ?? { mode: "raise" }),
          deviceEmulation: newEmulationState(),
          webDeviceEmulation: new WebDeviceEmulationState(caps.enabled.has("device-emulation")),
          har: harState,
          video: videoState,
          secrets: secretsReg,
          extensions: newExtensionRegistry(),
          downloads: downloadsReg,
          egress: new EgressLog(egressPolicy ?? BASE_EGRESS_POLICY),
          artifacts: new ArtifactsRegistry(workspace.sub(`.artifacts/${id}`), workspace.root),
          ...(mode === "persistent" && usesBrowserProfile && spec?.profile
            ? { launchProfile: spec.profile }
            : {}),
          ...(mode === "persistent" && channel ? { launchChannel: channel } : {}),
          launchHeadless: headless,
          ...(device ? { launchDevice: device } : {}),
          openedAt: Date.now(),
          openWarnings,
          lastActivityAt: Date.now(),
          // Fresh replay orchestrator per session (capability `replay`). Inactive
          // until `start_recording({replay})` engages it; assigned after the
          // literal because it captures `entry` by reference.
          replay: null as unknown as ReplaySession,
        };
        entry.replay = new ReplaySession(entry);
        createdEntry = entry;
        // Post-creation wiring: the engine owns its own bookkeeping (RFC 0004 D1).
        // The four Playwright engines attach the full console/bridge/policy/download/
        // stealth/device-emulation/ws-interactive/workers set + await it; safari
        // attaches only its BiDi console bridge; a no-Page engine attaches nothing.
        // This is the one call the 17 scattered `!== "safari"` guards collapsed into.
        // The per-server deps are passed explicitly (never a module-global) so a
        // second server in this process can never wire THIS session with its caps or
        // sandbox root.
        await engineEntry(sess.engine).postWire(entry, serverPostWireDeps);
        // With live-view on, the daemon may ask for this session's frames. An
        // engine with no CDP handle has no frame source and is refused by name.
        operator?.liveView?.register(
          id,
          entry.session.cdp ? cdpViewSource(() => entry.session.cdp?.()) : null,
        );
        return entry;
      } catch (err) {
        if (createdEntry) {
          const failed = createdEntry;
          bestEffort(() => failed.workers.dispose());
          await failed.bridge.detach().catch(() => undefined);
          if (operator?.liveView) {
            try {
              await teardownCall(operator.liveView.unregister(id));
            } catch {
              // Best-effort cleanup on failed open.
            }
          }
          // Close through `closeGuarded` so any egress guard installed during
          // postWire stays on until a launched browser closes (and comes off
          // before detaching an attached tab). Stop/scrub HAR first.
          await closeWithHar(harState, () => closeGuarded(failed));
          if (failed.mode !== "attached") bestEffort(() => failed.unwire?.());
          else bestEffort(() => unsubConsole?.());
        } else {
          bestEffort(() => unsubConsole?.());
          // An `open_session({har})` recording may be running: closing the browser
          // under it would leave Playwright's raw file, cookies included.
          await closeWithHar(harState, () => sess.close());
        }
        for (const w of drainHarWarnings(harState)) log.warn(`open_session: ${w}`);
        throw err;
      }
    },
    async (e): Promise<void> => {
      // Stop any in-flight perf trace BEFORE closing CDP; otherwise the
      // attached Chrome (BYOB) keeps the trace buffer pinned. Best-effort:
      // a stuck Tracing.end holds teardown for 1 second at most, and the close
      // that follows ends the trace. Longer would delay the HAR scrub below.
      // Keyed on capability (no Safari, a live CDP connection), with no
      // engine-name branch. Safari and the native engines have no CDP, so
      // `requireCdp` would refuse and abort teardown before the session closes.
      const teardownHasCdp = !e.session.safari && typeof e.session.cdp === "function";
      if (teardownHasCdp) {
        let cdp: ReturnType<typeof requireCdp> | undefined;
        try {
          cdp = requireCdp(e.session);
        } catch {
          cdp = undefined;
        }
        if (cdp) {
          const handle = cdp;
          await teardownCall(Promise.resolve().then(() => e.perf.closeIfRunning(handle)));
          // also release any in-flight Profiler/CSS coverage on
          // the attached target so a BYOB Chrome doesn't keep coverage state
          // pinned past detach.
          await teardownCall(Promise.resolve().then(() => e.coverage.closeIfRunning(handle)));
        }
      }
      // workers registry CDP listeners. Detach before CDP closes
      // so we don't race the parent session shutdown.
      bestEffort(() => e.workers.dispose());
      // Replay session teardown BEFORE the CDP/page handle goes away, so the
      // subscription off() calls the abort path issues still land on a live
      // context. Never runs the artifact writer: an abandoned recording
      // becomes a no-trace unlink of the intermediate JSONL, so a
      // `close_session` on an active recording never leaves plaintext page
      // data on disk. `abort()` is a no-op when nothing is recording.
      await e.replay.abort().catch(() => undefined);
      await e.persistentWatch?.dispose().catch(() => undefined);
      await e.bridge.detach().catch(() => undefined);
      // Stop the session's live view before its browser goes away.
      if (operator?.liveView) {
        try {
          await teardownCall(operator.liveView.unregister(e.id));
        } catch {
          // Best-effort: never block HAR scrub or browser close.
        }
      }
      bestEffort(() => approvals?.revokeSession(e.id));
      // Take the video flush BEFORE close, run it after. The engine handle the
      // flush needs has to be resolved while the session is live, but the bytes
      // only exist once `e.session.close()` has closed the underlying context:
      // `video.saveAs()` blocks until the page is closed AND the recording is
      // fully written. So the order is: take the flush -> close -> flush to the
      // deterministic target path.
      //
      // Through the capture port (RFC 0009 P3). This was `requirePage(e.session)`
      // handed to `finalizeVideoOnClose`, the last Playwright-`Page` read in the
      // teardown path and the whole of the RFC's `video` bypass cluster. An
      // engine with no `Page` answers `null` and the teardown skips the flush,
      // which is what it already did for a session with no recorder.
      let flushVideo: (() => Promise<unknown>) | null = null;
      if (e.video.active) {
        try {
          flushVideo = await captureFor(e).prepareVideoSave(e.video);
        } catch (err) {
          log.warn(`close_session: failed to prepare video save for "${e.id}"`, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // Stop a running HAR recording and scrub its file before the context
      // closes; a close with the recorder registered writes the raw file late.
      const harWarnings = await closeWithHar(e.har, async () => {
        await closeGuarded(e);
        if (flushVideo) await flushVideo().catch(() => undefined);
      });
      // A HAR still recording is on disk now: scrub it, or delete it and warn
      // through `e.har.warnings` (the `close_session` result).
      for (const w of harWarnings) log.warn(`close_session: ${w}`);
      // Clear session-scoped artifacts on teardown. Best-effort: a stuck
      // rm won't block teardown. Sessions that never wrote an artifact
      // never create the dir, so this is a no-op for them.
      bestEffort(() => e.artifacts.clear());
    },
    { startTimeoutMs: (spec) => engineStartTimeoutMs(spec?.engine ?? serverEngine) },
  );
  return registry;
}
