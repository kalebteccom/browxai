// The release of a held mouse button on a desktop session: which of the daemon's
// checks it passes, and what reaches the helper.

import { describe, expect, it } from "vitest";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { DesktopError } from "../engine/adapters/desktop/desktop-errors.js";
import { SessionWindowLock } from "../engine/adapters/desktop/desktop-lease.js";
import { defaultDesktop, fakeHelper } from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import type { DesktopSessionHandle } from "../engine/index.js";
import { DesktopActionSubstrate } from "./action-substrate-desktop.js";
import { DesktopScreen } from "./desktop-screen.js";
import { RefRegistry } from "./refs.js";

const INSIDE = { x: 50, y: 50 };
const OUTSIDE = { x: 5_000, y: 50 };

function session() {
  const desktop = defaultDesktop();
  const { helper, transport } = fakeHelper(desktop);
  const driver = new DesktopHelperClient(transport);
  const limit = { reached: false };
  const handle: DesktopSessionHandle = {
    engine: "linux-app",
    platform: "linux",
    target: { identity: "exe:/usr/bin/fixture-app", pid: 100, name: "Fixture" },
    driver,
    guard: {
      canonical: (s) => s,
      listed: () => true,
      verdict: (_v, id) => ({ kind: "allow", identity: id }),
      take: () => {
        if (limit.reached) throw new DesktopError("desktop-rate-limit", "over the limit");
      },
    },
    windowLock: new SessionWindowLock(),
    close: () => driver.close(),
  };
  // Each tool call builds its own substrate.
  const actions = () =>
    new DesktopActionSubstrate(handle, new DesktopScreen(handle), new RefRegistry(), undefined, {});
  const sent = () =>
    helper.calls
      .filter((c) => c.method === "pointer")
      .map((c) => (c.params as { event: { kind: string } }).event.kind);
  return { desktop, helper, handle, limit, actions, sent };
}
type Session = ReturnType<typeof session>;

const REFUSALS: ReadonlyArray<[string, (s: Session) => void, { x: number; y: number }, string]> = [
  ["the person is active", (s) => void (s.desktop.idleMs = 10), INSIDE, "desktop-human-active"],
  [
    "another app is frontmost",
    (s) => void (s.desktop.frontmost = { pid: 200, identity: "exe:/usr/bin/other" }),
    INSIDE,
    "desktop-target-not-frontmost",
  ],
  [
    "another process is at the point",
    (s) => void (s.desktop.hit = { pid: 200 }),
    INSIDE,
    "desktop-point-not-in-target",
  ],
  ["the point is outside the window", () => undefined, OUTSIDE, "desktop-point-not-in-target"],
];

describe("mouse_up on a desktop session", () => {
  it.each(REFUSALS)("sends the release of its own button while %s", async (_l, change, at) => {
    const s = session();
    await s.actions().mouse("down", INSIDE);
    change(s);
    await expect(s.actions().mouse("up", at)).resolves.toMatchObject({ ok: true });
    expect(s.sent()).toEqual(["down", "up"]);
  });

  it.each(REFUSALS)(
    "keeps every check with no button held, when %s",
    async (_l, change, at, code) => {
      const s = session();
      await s.actions().mouse("move", INSIDE);
      change(s);
      await expect(s.actions().mouse("up", at)).rejects.toMatchObject({ code });
      expect(s.sent()).toEqual(["move"]);
    },
  );

  it("keeps every check once the button was released, by an up or by a click", async () => {
    for (const release of [
      (s: Session) => s.actions().mouse("up"),
      (s: Session) => s.actions().click({ target: { coords: INSIDE } }),
    ]) {
      const s = session();
      await s.actions().mouse("down", INSIDE);
      await release(s);
      s.desktop.idleMs = 10;
      await expect(s.actions().mouse("up")).rejects.toMatchObject({ code: "desktop-human-active" });
    }
  });

  it("does not count another session's button, or a refused press", async () => {
    const other = session();
    await other.actions().mouse("down", INSIDE);
    const s = session();
    s.helper.refuse("pointer", "desktop-human-active", "busy");
    await expect(s.actions().mouse("down", INSIDE)).rejects.toThrow();
    s.desktop.hit = { pid: 200 };
    await expect(s.actions().mouse("up", INSIDE)).rejects.toMatchObject({
      code: "desktop-point-not-in-target",
    });
  });

  it("still holds the button when the helper refused the release, and sends it again", async () => {
    const s = session();
    await s.actions().mouse("down", INSIDE);
    s.desktop.idleMs = 10;
    s.helper.refuse("pointer", "desktop-target-not-frontmost", "not frontmost");
    for (let i = 0; i < 2; i += 1) {
      await expect(s.actions().mouse("up")).rejects.toMatchObject({
        code: "desktop-target-not-frontmost",
      });
    }
    expect(s.sent()).toEqual(["down", "up", "up"]);
  });

  it("keeps the window lock on a release and leaves it out of the input limit", async () => {
    const limited = session();
    await limited.actions().mouse("down", INSIDE);
    limited.limit.reached = true;
    await expect(limited.actions().mouse("up")).resolves.toMatchObject({ ok: true });
    await expect(limited.actions().mouse("up")).rejects.toMatchObject({
      code: "desktop-rate-limit",
    });
    const closed = session();
    await closed.actions().mouse("down", INSIDE);
    closed.desktop.windows = [];
    await expect(closed.actions().mouse("up")).rejects.toThrow(/^desktop-window-not-found/);
    expect([limited.sent(), closed.sent()]).toEqual([["down", "up"], ["down"]]);
  });
});
