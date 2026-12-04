// DesktopTargetSubstrate: structural identity for a desktop-app session.
//
// `url()` returns `app://<identity>` (RFC 0016 section 9 / D17), matching the
// `SecretRegistry.materialize` scope rule. `title()` returns the session's window's
// title when reachable, falling back to the app's name.

import type { DesktopSessionHandle } from "../engine/index.js";
import { lockedTargetWindow } from "./desktop-screen.js";
import type { TargetSubstrate } from "./target-substrate-types.js";

export class DesktopTargetSubstrate implements TargetSubstrate {
  readonly engine: string;

  constructor(private readonly handle: DesktopSessionHandle) {
    this.engine = handle.engine;
  }

  url(): Promise<string> {
    return Promise.resolve(`app://${this.handle.target.identity}`);
  }

  async title(): Promise<string> {
    try {
      const windows = await this.handle.driver.windows(this.handle.target.pid);
      const win = lockedTargetWindow(
        windows,
        this.handle.windowLock,
        this.handle.target.identity,
        this.handle.platform,
      );
      return win.title || this.handle.target.name;
    } catch {
      return this.handle.target.name;
    }
  }
}
