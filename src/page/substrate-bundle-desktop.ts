// The SubstrateBundle for the three desktop-app engines (RFC 0016).
//
// Real substrates:
//   - actions: `DesktopActionSubstrate` with daemon + helper guard rails,
//     `observeStructure` region diffs, and `nativeAliasRefusal` when `secrets` is on.
//   - snapshot, element, capture (window PNG + region crop via native-png-crop),
//     target (`app://<identity>` and window title).
// Clean no-protocol wiring:
//   - network: `NoProtocolNetworkSubstrate` so session creation's `attach()` and
//     `setSecrets()` work while `subInterfaceGate` refuses network tools upstream.
// Unreachable omitted sub-interfaces:
//   - storage, script, emulation stay throwing proxies behind `subInterfaceGate`.

import type { DesktopSessionHandle } from "../engine/index.js";
import type { SubstrateBundle, SubstrateDeps } from "../engine/registry.js";
import type { SessionEntry } from "../session/registry.js";
import type { ActionSubstrate } from "./action-substrate-types.js";
import { DesktopActionSubstrate } from "./action-substrate-desktop.js";
import type { CaptureSubstrate } from "./capture-substrate-types.js";
import { DesktopCaptureSubstrate } from "./capture-substrate-desktop.js";
import { DesktopScreen } from "./desktop-screen.js";
import type { ElementSubstrate } from "./element-substrate-types.js";
import { DesktopElementSubstrate } from "./element-substrate-desktop.js";
import type { EmulationSubstrate } from "./emulation-substrate-types.js";
import type { NetworkSubstrate } from "./network-substrate-types.js";
import { NoProtocolNetworkSubstrate } from "./network-substrate-none.js";
import type { ScriptSubstrate } from "./script-substrate-types.js";
import type { SnapshotSubstrate } from "./snapshot-substrate-types.js";
import { DesktopSnapshotSubstrate } from "./snapshot-substrate-desktop.js";
import type { StorageSubstrate } from "./storage-substrate-types.js";
import type { TargetSubstrate } from "./target-substrate-types.js";
import { DesktopTargetSubstrate } from "./target-substrate-desktop.js";
import type { EventSubstrate } from "./event-substrate-types.js";
import { NoopEventSubstrate } from "./event-substrate-none.js";

/** The greppable reason for omitted sub-interface proxies. */
export const DESKTOP_PORT_NOT_BUILT = "desktop-port-not-built";

const NO_NETWORK =
  "a desktop session has no protocol-level network tap without a system proxy, and browxai never installs one.";

function notBuilt<T extends object>(engine: string, port: string): T {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        throw new Error(
          `${DESKTOP_PORT_NOT_BUILT}: the ${engine} engine declares no "${port}" sub-interface, ` +
            `so subInterfaceGate refuses its tools first. Reached ${port}.${String(prop)}.`,
        );
      },
    },
  ) as T;
}

const DEFAULT_SAVE: SubstrateDeps["save"] = () => {
  throw new Error("screenshot save sink is not wired on this substrate bundle");
};

// `host-build.ts` invokes `makeSubstrates` per tool call; keying `DesktopScreen`
// on the session's `DesktopSessionHandle` lets its short read cache and
// in-flight deduplication span calls within one session and drop when it closes.
const screensByHandle = new WeakMap<DesktopSessionHandle, DesktopScreen>();

/** The desktop bundle for one engine kind. */
export function desktopSubstrateBundle(
  engine: string,
  deps?: Pick<SubstrateDeps, "save" | "secretsFor">,
): SubstrateBundle {
  const handleOf = (e: SessionEntry): DesktopSessionHandle => e.session.desktop!();
  const screenOf = (e: SessionEntry): DesktopScreen => {
    const handle = handleOf(e);
    let screen = screensByHandle.get(handle);
    if (!screen) {
      screen = new DesktopScreen(handle);
      screensByHandle.set(handle, screen);
    }
    return screen;
  };
  const elementsOf = (e: SessionEntry): ElementSubstrate =>
    new DesktopElementSubstrate(screenOf(e), e.refs, engine);

  return {
    actions: (e: SessionEntry): ActionSubstrate =>
      new DesktopActionSubstrate(handleOf(e), screenOf(e), e.refs, deps?.secretsFor?.(e)),
    capture: (e: SessionEntry): CaptureSubstrate =>
      new DesktopCaptureSubstrate(
        screenOf(e),
        elementsOf(e),
        { save: deps?.save ?? DEFAULT_SAVE },
        engine,
      ),
    snapshot: (e: SessionEntry): SnapshotSubstrate =>
      new DesktopSnapshotSubstrate(screenOf(e), engine, handleOf(e).openWarnings ?? []),
    element: elementsOf,
    target: (e: SessionEntry): TargetSubstrate => new DesktopTargetSubstrate(handleOf(e)),
    events: (): EventSubstrate => new NoopEventSubstrate(engine),
    network: (): NetworkSubstrate => new NoProtocolNetworkSubstrate(engine, NO_NETWORK),
    storage: (): StorageSubstrate => notBuilt<StorageSubstrate>(engine, "storage"),
    script: (): ScriptSubstrate => notBuilt<ScriptSubstrate>(engine, "script"),
    emulation: (): EmulationSubstrate => notBuilt<EmulationSubstrate>(engine, "emulation"),
  };
}
