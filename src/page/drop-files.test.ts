// Unit tests for drop_files. Covers both file modes (`path` + `contents`),
// workspace escape rejection, target resolution (ref / selector / coords),
// multiple files in one drop, and a focused jsdom-style page-side keystone
// that drives `dropFilesPageScript` directly so we prove the
// DataTransfer + dragenter/dragover/drop sequence lands without standing
// up a real Chromium.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { writeFileSync, mkdirSync, rmSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  DROP_FILES_MAX_FILES,
  dropFiles,
  dropFilesPageScript,
  type DropPayload,
} from "./drop-files.js";

const WS = join(tmpdir(), "browx-drop-files-test");

beforeEach(() => {
  if (existsSync(WS)) rmSync(WS, { recursive: true, force: true });
  mkdirSync(WS, { recursive: true });
});
afterEach(() => {
  if (existsSync(WS)) rmSync(WS, { recursive: true, force: true });
});

interface LocatorCallSpy {
  evaluate: ReturnType<typeof vi.fn>;
  boundingBox: ReturnType<typeof vi.fn>;
}

interface RefRegistryShape {
  locatorOf: (ref: string) => unknown;
  frameOf: (ref: string) => unknown;
}

function fakePage(
  opts: {
    withRef?: boolean;
    boundingBox?: { x: number; y: number; width: number; height: number } | null;
  } = {},
) {
  const hasBoxOverride = "boundingBox" in opts;
  const boundingBox = vi.fn(async () =>
    hasBoxOverride ? opts.boundingBox : { x: 100, y: 50, width: 200, height: 80 },
  );
  const locEvaluate = vi.fn(async (_fn: unknown, _arg: unknown) => ({
    eventsFired: ["dragenter", "dragover", "drop"],
    dropDispatched: true,
    hitTag: "div",
  }));
  const pageEvaluate = vi.fn(async (_fn: unknown, _arg: unknown) => ({
    eventsFired: ["dragenter", "dragover", "drop"],
    dropDispatched: true,
    hitTag: "div",
  }));
  const loc: LocatorCallSpy = { evaluate: locEvaluate, boundingBox };
  const page = {
    locator: () => ({ first: () => loc }),
    getByRole: () => ({ first: () => loc }),
    evaluate: pageEvaluate,
  };
  const refs: RefRegistryShape = opts.withRef
    ? {
        locatorOf: () => ({ role: "button", source: "a11y", cssPath: "div[data-testid='zone']" }),
        frameOf: () => undefined,
      }
    : { locatorOf: () => undefined, frameOf: () => undefined };
  return { page, refs, locEvaluate, pageEvaluate, boundingBox };
}

describe("drop_files — Node-side argument handling", () => {
  it.each([
    { name: "an empty files array", files: [], err: /non-empty array/ },
    {
      name: "both `path` and `contents` on one file entry",
      files: [{ path: "x", contents: "AA==", name: "x" }],
      err: /exactly one of `path` or `contents`/,
    },
    {
      name: "neither `path` nor `contents` on a file entry",
      files: [{ name: "x" }],
      err: /requires `path` or `contents`/,
    },
    {
      name: "contents-mode without a `name`",
      files: [{ contents: "AA==" }],
      err: /`name` is required in contents-mode/,
    },
    {
      name: "a workspace path that doesn't exist",
      files: [{ path: "missing.bin" }],
      err: /files\[0\]\.path/,
    },
    {
      name: "a target element with no rendered box (ref/selector mode)",
      box: null,
      files: [{ contents: "AAAA", name: "a.txt" }],
      err: /no rendered box/,
    },
  ])("dropFiles rejects $name", async ({ files, err, box }) => {
    const { page, refs } = box === null ? fakePage({ boundingBox: null }) : fakePage();
    await expect(
      dropFiles(page as never, refs as never, WS, {
        target: { selector: "#zone" },
        files: files as never,
      }),
    ).rejects.toThrow(err);
  });

  it("rejects a path that escapes the workspace (relative)", async () => {
    const { page, refs } = fakePage();
    await expect(
      dropFiles(page as never, refs as never, WS, {
        target: { selector: "#zone" },
        files: [{ path: "../../etc/passwd" }],
      }),
    ).rejects.toThrow(/inside \$BROWX_WORKSPACE/);
  });

  it.skipIf(process.platform === "win32")(
    "rejects a symlink file path inside the workspace",
    async () => {
      const { page, refs } = fakePage();
      writeFileSync(join(WS, "real.txt"), "abc", "utf8");
      symlinkSync(join(WS, "real.txt"), join(WS, "link.txt"));
      await expect(
        dropFiles(page as never, refs as never, WS, {
          target: { selector: "#zone" },
          files: [{ path: "link.txt" }],
        }),
      ).rejects.toThrow(/symbolic link/);
    },
  );

  it("rejects more than DROP_FILES_MAX_FILES entries", async () => {
    const { page, refs } = fakePage();
    const tooMany = Array.from({ length: DROP_FILES_MAX_FILES + 1 }, (_, i) => ({
      contents: "AA==",
      name: `f${i}.bin`,
    }));
    await expect(
      dropFiles(page as never, refs as never, WS, {
        target: { selector: "#zone" },
        files: tooMany,
      }),
    ).rejects.toThrow(/cannot contain more than 64 entries/);
  });

  it("rejects non-regular files (directories) before reading", async () => {
    const dir = join(WS, "subdir");
    mkdirSync(dir, { recursive: true });
    const { page, refs } = fakePage();
    await expect(
      dropFiles(page as never, refs as never, WS, {
        target: { selector: "#zone" },
        files: [{ path: "subdir" }],
      }),
    ).rejects.toThrow(/must be a regular file/);
  });

  it("enforces per-file and cumulative byte limits on both path and contents entries", async () => {
    writeFileSync(join(WS, "six.bin"), "123456");
    writeFileSync(join(WS, "seven.bin"), "1234567");
    const { page, refs } = fakePage();

    // Per-file path cap
    await expect(
      dropFiles(
        page as never,
        refs as never,
        WS,
        { target: { selector: "#zone" }, files: [{ path: "seven.bin" }] },
        6,
      ),
    ).rejects.toThrow(/per-file limit/);

    // Cumulative cap across two path files (6 + 6 > 10)
    await expect(
      dropFiles(
        page as never,
        refs as never,
        WS,
        {
          target: { selector: "#zone" },
          files: [{ path: "six.bin" }, { path: "six.bin" }],
        },
        10,
      ),
    ).rejects.toThrow(/cumulative limit/);

    // Per-file inline contents cap
    await expect(
      dropFiles(
        page as never,
        refs as never,
        WS,
        {
          target: { selector: "#zone" },
          files: [{ contents: Buffer.from("1234567").toString("base64"), name: "big.bin" }],
        },
        6,
      ),
    ).rejects.toThrow(/per-file limit/);

    // Cumulative inline contents cap
    await expect(
      dropFiles(
        page as never,
        refs as never,
        WS,
        {
          target: { selector: "#zone" },
          files: [
            { contents: Buffer.from("123456").toString("base64"), name: "a.bin" },
            { contents: Buffer.from("123456").toString("base64"), name: "b.bin" },
          ],
        },
        10,
      ),
    ).rejects.toThrow(/cumulative limit/);
  });
});

describe("drop_files — happy paths dispatch the expected payload", () => {
  it("contents-mode → single file → Locator.evaluate with the expected payload", async () => {
    const { page, refs, locEvaluate, boundingBox } = fakePage();
    const r = await dropFiles(page as never, refs as never, WS, {
      target: { selector: "#zone" },
      files: [
        {
          contents: Buffer.from("hello").toString("base64"),
          name: "hi.txt",
          mimeType: "text/plain",
        },
      ],
    });

    expect(r.ok).toBe(true);
    expect(r.target).toBe("selector #zone");
    expect(r.fileCount).toBe(1);
    expect(r.totalBytes).toBe(5);
    expect(r.files[0]).toEqual({
      name: "hi.txt",
      mode: "contents",
      bytes: 5,
      mimeType: "text/plain",
    });
    expect(r.eventsFired).toEqual(["dragenter", "dragover", "drop"]);
    expect(r.dropDispatched).toBe(true);

    expect(boundingBox).toHaveBeenCalled();
    expect(locEvaluate).toHaveBeenCalledOnce();
    const [, arg] = locEvaluate.mock.calls[0]!;
    const a = arg as { payload: DropPayload; src: string };
    expect(a.payload.byCoords).toBe(false);
    expect(a.payload.clientX).toBe(200); // 100 + 200/2
    expect(a.payload.clientY).toBe(90); // 50 + 80/2
    expect(a.payload.files.length).toBe(1);
    expect(a.payload.files[0]!.base64).toBe(Buffer.from("hello").toString("base64"));
    expect(a.src).toContain("PAGE_DROP_FILES_FN");
  });

  it("ref-mode → routes through the registry's locator", async () => {
    writeFileSync(join(WS, "a.txt"), "abc");
    const { page, refs, locEvaluate } = fakePage({ withRef: true });
    const r = await dropFiles(page as never, refs as never, WS, {
      target: { ref: "e1" },
      files: [{ path: "a.txt" }],
    });
    expect(r.target).toBe("ref e1");
    expect(locEvaluate).toHaveBeenCalledOnce();
  });

  it("coords-mode → page.evaluate with byCoords:true and the literal coords", async () => {
    const { page, refs, locEvaluate, pageEvaluate } = fakePage();
    const r = await dropFiles(page as never, refs as never, WS, {
      target: { coords: { x: 42, y: 99 } },
      files: [{ contents: "AAAA", name: "x.bin" }],
    });
    expect(r.target).toBe("coords 42,99");
    expect(locEvaluate).not.toHaveBeenCalled();
    expect(pageEvaluate).toHaveBeenCalledOnce();
    const [, arg] = pageEvaluate.mock.calls[0]!;
    const a = arg as { payload: DropPayload };
    expect(a.payload.byCoords).toBe(true);
    expect(a.payload.clientX).toBe(42);
    expect(a.payload.clientY).toBe(99);
  });
});

// ---- Direct page-side script test (jsdom-style fake DOM) ----------------
//
// Drives `dropFilesPageScript` directly so we cover the DataTransfer +
// dragenter/dragover/drop synthesis without standing up a real Chromium.
// The full Chromium round-trip lives in the keystone.

describe("dropFilesPageScript — DataTransfer + event synthesis", () => {
  interface CapturedEvent {
    type: string;
    clientX: number;
    clientY: number;
    bubbles: boolean;
    cancelable: boolean;
    fileCount: number;
    fileNames: string[];
  }

  function fakeWindow(): {
    window: Record<string, unknown>;
    document: Record<string, unknown>;
    capturedTarget: { events: CapturedEvent[] };
  } {
    const events: CapturedEvent[] = [];
    const target = {
      tagName: "DIV",

      dispatchEvent(ev: any) {
        events.push({
          type: ev.type,
          clientX: ev.clientX,
          clientY: ev.clientY,
          bubbles: ev.bubbles,
          cancelable: ev.cancelable,
          fileCount: ev.dataTransfer?.files?.length ?? 0,
          fileNames: ev.dataTransfer?.files
            ? Array.from(ev.dataTransfer.files as ArrayLike<{ name: string }>).map((f) => f.name)
            : [],
        });
        return true;
      },
    };
    // Minimal File / DataTransfer / DragEvent shims that mirror Chromium's
    // public surface enough for the script to populate them.
    class FakeFile {
      name: string;
      type: string;
      bytes: Uint8Array;
      constructor(parts: Uint8Array[], name: string, opts?: { type?: string }) {
        this.name = name;
        this.type = opts?.type ?? "";
        this.bytes = parts[0] ?? new Uint8Array(0);
      }
    }
    class FakeDataTransfer {
      files: FakeFile[] = [];
      items = {
        add: (file: FakeFile) => {
          this.files.push(file);
        },
      };
      types: string[] = [];
    }
    class FakeDragEvent {
      type: string;
      bubbles: boolean;
      cancelable: boolean;
      composed: boolean;
      clientX: number;
      clientY: number;
      dataTransfer: FakeDataTransfer | null;
      constructor(type: string, init: Record<string, unknown>) {
        this.type = type;
        this.bubbles = (init.bubbles as boolean) ?? false;
        this.cancelable = (init.cancelable as boolean) ?? false;
        this.composed = (init.composed as boolean) ?? false;
        this.clientX = (init.clientX as number) ?? 0;
        this.clientY = (init.clientY as number) ?? 0;
        this.dataTransfer = (init.dataTransfer as FakeDataTransfer) ?? null;
      }
    }
    const document = {
      elementFromPoint: (_x: number, _y: number): any => target,
    };
    const window = {
      atob: (b64: string) => Buffer.from(b64, "base64").toString("binary"),
      Uint8Array,
      File: FakeFile,
      DataTransfer: FakeDataTransfer,
      DragEvent: FakeDragEvent,
      Event: class FakeEvent {
        type: string;
        bubbles: boolean;
        cancelable: boolean;
        constructor(type: string, init: Record<string, unknown> = {}) {
          this.type = type;
          this.bubbles = (init.bubbles as boolean) ?? false;
          this.cancelable = (init.cancelable as boolean) ?? false;
        }
      },
      document,
    };
    return { window, document, capturedTarget: { events } };
  }

  it("byCoords:true → re-resolves target via elementFromPoint", () => {
    const { window, capturedTarget } = fakeWindow();
    const savedGlobals = {
      window: (globalThis as Record<string, unknown>).window,
      document: (globalThis as Record<string, unknown>).document,
    };
    try {
      (globalThis as Record<string, unknown>).window = window;
      (globalThis as Record<string, unknown>).document = window.document;
      const result = dropFilesPageScript({
        el: null,
        payload: {
          clientX: 10,
          clientY: 20,
          byCoords: true,
          files: [{ base64: "AAAA", name: "a.bin", mimeType: "application/octet-stream" }],
        },
      });
      expect(result.eventsFired).toEqual(["dragenter", "dragover", "drop"]);
      expect(capturedTarget.events.length).toBe(3);
    } finally {
      (globalThis as Record<string, unknown>).window = savedGlobals.window;
      (globalThis as Record<string, unknown>).document = savedGlobals.document;
    }
  });
});
