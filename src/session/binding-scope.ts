// Who is calling a page binding, as the browser reports it.

import type { Frame, Page } from "playwright-core";
import type { BindingSource } from "./binding-guard.js";

/** An `about:` frame runs with its parent's origin. */
function originFrame(frame: Frame): Frame {
  let f = frame;
  while (f.url().startsWith("about:")) {
    const parent = f.parentFrame();
    if (!parent) break;
    f = parent;
  }
  return f;
}

function frameOrigin(frame: Frame): string | undefined {
  try {
    const origin = new URL(originFrame(frame).url()).origin;
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
}

/** The calling frame's origin as the browser reports it. The page's own claim is
 *  used only when the engine names no calling frame. */
export function callerOrigin(source: unknown, claimed: unknown): unknown {
  const frame = (source as { frame?: Frame } | null)?.frame;
  return frame ? frameOrigin(frame) : claimed;
}

/** True for a call from a frame whose origin differs from its tab's. */
export function isCrossOriginCaller(source: unknown): boolean {
  const caller = (source ?? {}) as BindingSource & { frame?: Frame; page?: Page };
  const frame = caller.frame;
  if (!frame || !caller.page) return false;
  const main = caller.page.mainFrame();
  if (originFrame(frame) === main) return false;
  const origin = frameOrigin(frame);
  return origin === undefined || origin !== frameOrigin(main);
}
