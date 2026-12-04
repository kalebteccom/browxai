// One session per app instance (RFC 0016 G12). A lease keyed on the pid, in the
// shape of the `android-app` serial lease: two sessions sending input to one
// process would interleave their events, and neither could tell which result
// was its own.
//
// In-process. Two browxai servers on one desktop is a configuration the operator
// chose, and the helper's own Stop control is the arbiter across them.

import { DesktopError, DESKTOP_CODES } from "./desktop-errors.js";

export class DesktopLeaseTable {
  private readonly holders = new Map<number, string>();

  /** Claim `pid` for `sessionId`, or throw naming the holder. Returns the release. */
  claim(pid: number, sessionId: string, identity: string): () => void {
    const holder = this.holders.get(pid);
    if (holder !== undefined && holder !== sessionId) {
      throw new DesktopError(
        DESKTOP_CODES.leased,
        `"${identity}" (pid ${pid}) is already driven by session "${holder}". One session per ` +
          "app instance: close that session first.",
      );
    }
    this.holders.set(pid, sessionId);
    return () => {
      if (this.holders.get(pid) === sessionId) this.holders.delete(pid);
    };
  }

  holder(pid: number): string | undefined {
    return this.holders.get(pid);
  }
}

/** The session's window lock (RFC 0016 G5): one granted window id. Per session,
 *  never shared, so two sessions never move each other's grant. */
export class SessionWindowLock {
  private granted: string | undefined;

  get windowId(): string | undefined {
    return this.granted;
  }

  grant(windowId: string): void {
    this.granted = windowId;
  }
}

/** The process-wide table every desktop engine shares: a pid is one process
 *  whichever engine kind names it. */
export const DESKTOP_LEASES = new DesktopLeaseTable();
