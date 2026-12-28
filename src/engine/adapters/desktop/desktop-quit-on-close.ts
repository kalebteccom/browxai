// What a desktop session launched, and the polite quit of it at close
// (BROWX_DESKTOP_QUIT_ON_CLOSE=1). Only a launch the helper reports as
// `started` is recorded. Closing cannot ask a person, so anything short of a
// plain allow leaves the app running, and no outcome fails the close.

import type {
  DesktopApp,
  DesktopDriver,
  DesktopGuard,
  DesktopLaunchRecords,
  DesktopPlatform,
} from "../../desktop-types.js";
import { log } from "../../../util/logging.js";
import { DesktopError, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import { parseIdentity, sameIdentity } from "./desktop-identity.js";
import type { DesktopLeaseTable } from "./desktop-lease.js";

/** The longest a close waits on launches in flight and on quits, together. */
export const QUIT_ON_CLOSE_BUDGET_MS = 10_000;

export interface QuitOnCloseDeps {
  driver: DesktopDriver;
  guard: DesktopGuard;
  leases: DesktopLeaseTable;
  sessionId: string;
  budgetMs?: number;
}

export class DesktopLaunchLedger implements DesktopLaunchRecords {
  private readonly started = new Map<number, string>();
  private readonly pending = new Set<Promise<void>>();
  private closing = false;
  private done = false;

  constructor(private readonly platform: DesktopPlatform) {}

  begin(): (launched?: { identity: string; app: DesktopApp }) => void {
    if (this.closing) {
      throw new DesktopError(
        DESKTOP_EXTRA_CODES.helperClosed,
        "the session is closing, so nothing is launched.",
      );
    }
    let settle!: () => void;
    const inFlight = new Promise<void>((resolve) => (settle = resolve));
    this.pending.add(inFlight);
    return (launched) => {
      if (launched?.app.started === true && launched.app.pid > 0) {
        this.started.set(launched.app.pid, launched.identity);
        if (this.done) {
          log.warn("desktop: quit on close: launched after close, left running", {
            app: launched.identity,
          });
        }
      }
      this.pending.delete(inFlight);
      settle();
    };
  }

  forget(identity: string): void {
    for (const [pid, recorded] of this.started) {
      if (this.same(recorded, identity)) this.started.delete(pid);
    }
  }

  /** Quit what this session started. Resolves within the budget. */
  async quitStarted(deps: QuitOnCloseDeps): Promise<void> {
    this.closing = true;
    let expired = false;
    const work = async (): Promise<void> => {
      await Promise.all(this.pending);
      for (const [pid, identity] of this.started) {
        if (expired) return;
        await this.quitOne(pid, identity, deps, () => expired);
      }
    };
    const budgetMs = deps.budgetMs ?? QUIT_ON_CLOSE_BUDGET_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      work(),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          expired = true;
          log.warn(`desktop: quit on close: gave up after ${budgetMs} ms, apps left running`);
          resolve();
        }, budgetMs);
      }),
    ]);
    clearTimeout(timer);
    this.done = true;
  }

  private async quitOne(
    pid: number,
    identity: string,
    deps: QuitOnCloseDeps,
    expired: () => boolean,
  ): Promise<void> {
    const skip = (reason: string): void =>
      log.warn("desktop: quit on close skipped", { app: identity, pid, reason });
    let release: (() => void) | undefined;
    try {
      // Held across the read and the quit, so no other session attaches between.
      release = deps.leases.claim(pid, `${deps.sessionId} (closing)`, identity);
      const running = (await deps.driver.apps()).filter((a) => this.same(a.identity, identity));
      if (expired()) return;
      if (running.length !== 1 || running[0]!.pid !== pid) {
        skip("the running instances are not exactly the one this session started");
        return;
      }
      const verdict = deps.guard.verdict("quit", identity);
      if (verdict.kind !== "allow") {
        skip("quitting it is not allowed without asking a person");
        return;
      }
      await deps.driver.quit(identity, pid);
      log.info("desktop: quit on close", { app: identity, pid });
    } catch (err) {
      skip(err instanceof Error ? err.message : String(err));
    } finally {
      release?.();
    }
  }

  private same(a: string, b: string): boolean {
    try {
      return sameIdentity(parseIdentity(this.platform, a), parseIdentity(this.platform, b));
    } catch {
      return false;
    }
  }
}
