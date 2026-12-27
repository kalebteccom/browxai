// Releasing input that a compound gesture still holds when a later step fails
// (a mouse button after its `down`, touch points after `touchStart`). One
// release attempt. The first error is the one reported; a release that fails
// too is named beside it, with what the caller can do about the held input.

export const MOUSE_STILL_HELD =
  "The left mouse button may still be held down: call `mouse_up` to release it, or click once " +
  "in the window by hand.";

export const MOUSE_RELEASED_EARLY =
  "The mouse button was released at the last point reached, which may have clicked or dropped " +
  "there: check the window before retrying.";

export const TOUCH_STILL_HELD =
  "Touch points may still be down: call `touch_end` without `coords` to lift them.";

function textOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The error for a release that failed with nothing failing before it. */
export function stillHeldError(err: unknown, stillHeld: string): Error {
  return new Error(`${textOf(err)} ${stillHeld}`, { cause: err });
}

/** Release, then rethrow `err`. `released` is added to the message when the
 *  release is itself something the app can act on. */
export async function releaseAndRethrow(
  err: unknown,
  release: () => Promise<unknown>,
  stillHeld: string,
  released?: string,
): Promise<never> {
  try {
    await release();
  } catch (releaseErr) {
    throw new Error(`${textOf(err)} ${stillHeld} The release failed too: ${textOf(releaseErr)}`, {
      cause: err,
    });
  }
  if (released === undefined) throw err;
  throw new Error(`${textOf(err)} ${released}`, { cause: err });
}
