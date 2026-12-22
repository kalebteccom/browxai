// Per-session clipboard model (capability `clipboard`, off by default).
//
// The OS clipboard is a single shared resource; concurrent browxai sessions
// must not clobber each other through it. So each session owns its OWN
// clipboard buffer (the source of truth for what *this* session copied/cut),
// and the real OS clipboard is touched **only transactionally, at the exact
// moment of an explicit copy / cut / paste shortcut command** — never polled,
// never synced in the background, and left exactly as the user left it
// between commands. We never *read* the OS clipboard into a session (that
// would import another session's or the human's content — clipboard bleed).

import { spawn } from "node:child_process";
import { windowsSystemToolPath } from "../util/win32-fs.js";

export type ClipOp = "copy" | "cut";

export interface ClipEntry {
  text: string;
  op: ClipOp;
  ts: number;
}

/** One per SessionEntry. In-memory; nothing persisted. */
export class ClipboardBuffer {
  private entry: ClipEntry | null = null;

  set(text: string, op: ClipOp): void {
    this.entry = { text, op, ts: Date.now() };
  }
  get(): ClipEntry | null {
    return this.entry;
  }
}

export interface OsClipboardDeps {
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly spawn?: typeof spawn;
}

/** Encode text as UTF-16LE with a leading BOM so Windows `clip.exe` decodes
 *  non-ASCII Unicode (accents, CJK, emoji) without OEM code-page corruption. */
export function encodeWin32ClipboardUtf16Le(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

/**
 * Best-effort, zero-dependency, **write-only** OS clipboard set. Fixed argv
 * (no shell, content via stdin — no injection surface). Called ONLY as part
 * of an explicit copy/cut/paste command. Degrades gracefully when the
 * platform tool is absent (e.g. CI without `xclip`): the per-session buffer
 * still works for same-session paste reasoning; the result just notes
 * `osSync:false`.
 */
export async function osClipboardWrite(
  text: string,
  deps: OsClipboardDeps = {},
): Promise<{ ok: boolean; tool: string; error?: string }> {
  const plat = deps.platform ?? process.platform;
  const spawnFn = deps.spawn ?? spawn;
  const argv =
    plat === "darwin"
      ? ["pbcopy"]
      : plat === "win32"
        ? [windowsSystemToolPath("clip.exe", deps.env ?? process.env)]
        : ["xclip", "-selection", "clipboard"];
  return new Promise((resolve) => {
    try {
      const cp = spawnFn(argv[0]!, argv.slice(1), {
        stdio: ["pipe", "ignore", "ignore"],
        ...(plat === "win32" ? { windowsHide: true } : {}),
      });
      cp.on("error", (e) => resolve({ ok: false, tool: argv[0]!, error: e.message }));
      cp.on("close", (code) =>
        resolve(
          code === 0
            ? { ok: true, tool: argv[0]! }
            : { ok: false, tool: argv[0]!, error: `exit ${code}` },
        ),
      );
      // A tool that exits before it read everything (no display, a small pipe) makes this
      // write fail with EPIPE. With no listener that ends the daemon; `close` reports it.
      cp.stdin.on("error", () => undefined);
      cp.stdin.end(plat === "win32" ? encodeWin32ClipboardUtf16Le(text) : text);
    } catch (e) {
      resolve({ ok: false, tool: argv[0]!, error: e instanceof Error ? e.message : String(e) });
    }
  });
}
