// The SubstrateBundle for the three desktop-app engines (RFC 0016), as it
// stands before any helper ships.
//
// No desktop session can open in this build: the session open refuses at the
// helper step on every OS (`<kind>-helper-missing`). So no port here is ever
// reached on the shipped path, and every one is a proxy that throws on first
// access, naming the port and the engine. A port that answered an empty tree or
// an empty screenshot would be a plausible value for a question the session
// cannot answer, which is the failure `sub-interface-conformance` exists to
// catch. The slices that ship a helper replace these one port at a time:
// snapshot, element and capture first (S2), then actions (S3).

import type { SubstrateBundle } from "../engine/registry.js";
import type { SnapshotSubstrate } from "./snapshot-substrate-types.js";
import type { ElementSubstrate } from "./element-substrate-types.js";
import type { CaptureSubstrate } from "./capture-substrate-types.js";
import type { ActionSubstrate } from "./action-substrate-types.js";
import type { TargetSubstrate } from "./target-substrate-types.js";
import type { NetworkSubstrate } from "./network-substrate-types.js";
import type { StorageSubstrate } from "./storage-substrate-types.js";
import type { ScriptSubstrate } from "./script-substrate-types.js";
import type { EmulationSubstrate } from "./emulation-substrate-types.js";

/** The greppable reason. */
export const DESKTOP_PORT_NOT_BUILT = "desktop-port-not-built";

function notBuilt<T extends object>(engine: string, port: string): T {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        throw new Error(
          `${DESKTOP_PORT_NOT_BUILT}: the ${engine} engine has no ${port} substrate in this ` +
            `build, and no ${engine} session can open without its helper. Reached ` +
            `${port}.${String(prop)}, which means a session opened that should have refused.`,
        );
      },
    },
  ) as T;
}

/** The desktop bundle for one engine kind. */
export function desktopSubstrateBundle(engine: string): SubstrateBundle {
  return {
    actions: () => notBuilt<ActionSubstrate>(engine, "actions"),
    capture: () => notBuilt<CaptureSubstrate>(engine, "capture"),
    storage: () => notBuilt<StorageSubstrate>(engine, "storage"),
    script: () => notBuilt<ScriptSubstrate>(engine, "script"),
    emulation: () => notBuilt<EmulationSubstrate>(engine, "emulation"),
    snapshot: () => notBuilt<SnapshotSubstrate>(engine, "snapshot"),
    network: () => notBuilt<NetworkSubstrate>(engine, "network"),
    target: () => notBuilt<TargetSubstrate>(engine, "target"),
    element: () => notBuilt<ElementSubstrate>(engine, "element"),
  };
}
