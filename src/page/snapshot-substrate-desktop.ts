// DesktopSnapshotSubstrate: SnapshotSubstrate implementation over a desktop
// accessibility helper (RFC 0016 sections 3.1 to 3.3).
//
// `scope` and `includeHidden` stay internal defaults (`"window"` and `false`) so
// no parameter is added to the stable `snapshot` tool schema.

import type { A11yNode } from "./a11y-types.js";
import type { ComposedSnapshot, ComposeOptions } from "./compose-types.js";
import { countDesktopAddressable, desktopTreeWarnings } from "./desktop-hierarchy.js";
import { DESKTOP_READ_MAX_AGE_MS, type DesktopScreen } from "./desktop-screen.js";
import type { RefRegistry } from "./refs.js";
import type { SnapshotSubstrate } from "./snapshot-substrate-types.js";

export class DesktopSnapshotSubstrate implements SnapshotSubstrate {
  readonly engine: string;

  /** `openWarnings`: what the session open reported, such as a web
   *  accessibility tree the app could not turn on. Every snapshot repeats it. */
  constructor(
    private readonly screen: DesktopScreen,
    engine: string,
    private readonly openWarnings: readonly string[] = [],
  ) {
    this.engine = engine;
  }

  async compose(
    refs: RefRegistry,
    _testAttributes: string[],
    _opts?: ComposeOptions,
  ): Promise<ComposedSnapshot> {
    const view = await this.screen.read(refs, { maxAgeMs: DESKTOP_READ_MAX_AGE_MS, prune: true });
    const addressable = countDesktopAddressable(view.root);
    return {
      tree: view.root,
      stats: {
        tier: addressable > 0 ? "a11y" : "empty",
        a11yInteractive: addressable,
        domWalkEntries: 0,
        domWalkNew: 0,
        domWalkCombined: 0,
      },
      warnings: [...this.openWarnings, ...desktopTreeWarnings(view.tree, view.root, addressable)],
    };
  }

  async a11yTree(refs: RefRegistry, _testAttributes: string[]): Promise<A11yNode | null> {
    const view = await this.screen.read(refs, { maxAgeMs: DESKTOP_READ_MAX_AGE_MS, prune: false });
    return view.root;
  }
}
