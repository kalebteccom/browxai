// DesktopCaptureSubstrate: window-scoped PNG capture and lossless region/element
// cropping via `native-png-crop.ts` (RFC 0016 section 10, D14).
//
// Full-screen capture is never performed. `jpeg` is refused with a hint to use
// `format: "png"`, matching the phone native engines.

import type { DesktopWindow } from "../engine/index.js";
import type {
  CaptureResult,
  CaptureSubstrate,
  PdfResult,
  ScreenshotRequest,
  VideoSave,
} from "./capture-substrate-types.js";
import type { DesktopScreen } from "./desktop-screen.js";
import type { ElementSubstrate, Rect } from "./element-substrate-types.js";
import { cropPng, pngSize } from "./native-png-crop.js";
import type { ScreenshotSaveResult } from "./screenshot-save.js";

export interface DesktopCaptureDeps {
  save: (
    buf: Buffer,
    args: { path: string; format: "png" | "jpeg"; fullPage: boolean },
  ) => ScreenshotSaveResult;
}

function refusal(error: string, hint: string): CaptureResult {
  return { kind: "refusal", error, hint };
}

/** Convert an element's screen-space rect into pixel coordinates within the captured PNG. */
function toWindowImageRect(elementRect: Rect, window: DesktopWindow, png: Buffer): Rect {
  const relX = elementRect.x - window.frame.x;
  const relY = elementRect.y - window.frame.y;
  let scaleX = 1;
  let scaleY = 1;
  if (window.frame.width > 0 && window.frame.height > 0) {
    try {
      const size = pngSize(png);
      scaleX = size.width / window.frame.width;
      scaleY = size.height / window.frame.height;
    } catch {
      /* fallback to 1:1 */
    }
  }
  return {
    x: relX * scaleX,
    y: relY * scaleY,
    width: elementRect.width * scaleX,
    height: elementRect.height * scaleY,
  };
}

export class DesktopCaptureSubstrate implements CaptureSubstrate {
  readonly engine: string;

  constructor(
    private readonly screen: DesktopScreen,
    private readonly elements: ElementSubstrate,
    private readonly deps: DesktopCaptureDeps,
    engine: string,
  ) {
    this.engine = engine;
  }

  async screenshot(req: ScreenshotRequest): Promise<CaptureResult> {
    if (req.format === "jpeg") {
      return refusal(
        `the "${this.engine}" engine captures PNG only`,
        'Desktop window capture emits PNG, and browxai bundles no image encoder to transcode it. Request `format: "png"`.',
      );
    }
    const { capture, window } = await this.screen.captureWindow();
    const cropped = req.clip
      ? this.cropBuffer(capture.png, req.clip)
      : await this.cropIfTargeted(req, capture.png, window);
    if ("refusal" in cropped) return cropped.refusal;
    if (req.path !== undefined) {
      return this.saveTo(req.path, cropped.buf);
    }
    return { kind: "image", data: cropped.buf.toString("base64"), mimeType: "image/png" };
  }

  private async cropIfTargeted(
    req: ScreenshotRequest,
    png: Buffer,
    window: DesktopWindow,
  ): Promise<{ buf: Buffer } | { refusal: CaptureResult }> {
    if (!req.resolveTarget) return { buf: png };
    const target = req.resolveTarget();
    const query =
      "ref" in target
        ? ({ kind: "ref", ref: target.ref } as const)
        : ({ kind: "selector", selector: target.selector } as const);
    const resolved = await this.elements.resolve(query);
    if (resolved.kind === "refusal") {
      return { refusal: refusal(resolved.error, resolved.hint ?? "") };
    }
    const bounds = await this.elements.bounds(resolved.el);
    if (bounds.kind === "refusal") {
      return { refusal: refusal(bounds.error, bounds.hint ?? "") };
    }
    if (!bounds.rect || bounds.rect.width <= 0 || bounds.rect.height <= 0) {
      return {
        refusal: refusal(
          "the element has no rendered box, so there is nothing to capture",
          "Omit the target to capture the whole window.",
        ),
      };
    }
    return this.cropBuffer(png, toWindowImageRect(bounds.rect, window, png));
  }

  private cropBuffer(png: Buffer, rect: Rect): { buf: Buffer } | { refusal: CaptureResult } {
    try {
      return { buf: cropPng(png, rect) };
    } catch (err) {
      return {
        refusal: refusal(
          `the window screenshot could not be cropped: ${err instanceof Error ? err.message : String(err)}`,
          "Verify the region lies inside the target window or capture the whole window instead.",
        ),
      };
    }
  }

  private saveTo(path: string, buf: Buffer): CaptureResult {
    try {
      return {
        kind: "saved",
        result: this.deps.save(buf, { path, format: "png", fullPage: false }),
      };
    } catch (err) {
      return { kind: "save-error", error: err instanceof Error ? err.message : String(err) };
    }
  }

  pdf(): Promise<PdfResult> {
    return Promise.resolve({
      kind: "refusal",
      error: `pdf_save is not supported on the ${this.engine} engine: desktop apps have no browser print surface.`,
      hint: "Use `screenshot` for a visual record of the target window.",
    });
  }

  prepareVideoSave(): Promise<VideoSave | null> {
    return Promise.resolve(null);
  }
}
