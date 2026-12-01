// `IosCaptureSubstrate`: PNG screenshots for the ios-app engine, through
// `xcrun simctl io <udid> screenshot` (simulator) or WebDriverAgent `/screenshot`
// (real iPhone), plus lossless element and region cropping via `native-png-crop.ts`.
//
// Full-screen and region (`clip`) captures need no WebDriverAgent hierarchy read,
// so a simulator whose XCUITest driver is down can still be photographed.
// Element-scoped captures re-resolve the target through `ElementSubstrate` and
// map its XCUITest point bounds into PNG pixels using the root application frame.
// `jpeg` stays refused: browxai bundles no image encoder to transcode PNG.
//
// Dependency direction (architecture doctrine section 1): tool handler ->
// CaptureSubstrate (port in `capture-substrate-types.ts`) -> this implementation
// -> native driver + `native-png-crop.ts`. Never imports back from the barrel.

import type { IosNativeHandle } from "../engine/native-types.js";
import type { ScreenshotSaveResult } from "./screenshot-save.js";
import type {
  CaptureResult,
  CaptureSubstrate,
  PdfResult,
  ScreenshotRequest,
  VideoSave,
} from "./capture-substrate-types.js";
import type { ElementSubstrate, Rect } from "./element-substrate-types.js";
import { cropPng, scaleRectToPng } from "./native-png-crop.js";
import { stopNativeVideo } from "./native-video.js";
import type { VideoRecorderState } from "./video-types.js";

/** The workspace-rooted write the handler already gated on `file-io`. Taken as a
 *  dependency rather than reached for, so this file performs no path resolution
 *  of its own; `resolveWorkspacePath` stays the one chokepoint. */
export type SaveScreenshot = (
  buf: Buffer,
  args: { path: string; format: "png" | "jpeg"; fullPage: boolean },
) => ScreenshotSaveResult;

export class IosCaptureSubstrate implements CaptureSubstrate {
  readonly engine = "ios-app";

  constructor(
    private readonly handle: IosNativeHandle,
    private readonly elements: ElementSubstrate,
    private readonly save: SaveScreenshot,
  ) {}

  async screenshot(req: ScreenshotRequest): Promise<CaptureResult> {
    if (req.format === "jpeg") {
      return {
        kind: "refusal",
        error:
          'the "ios-app" engine captures PNG only: `simctl` and WebDriverAgent emit PNG, ' +
          "and browxai bundles no image encoder to transcode it.",
        hint: 'Request `format: "png"`, which is the default.',
      };
    }

    let elementBounds: Rect | undefined;
    if (!req.clip && req.resolveTarget) {
      const targetBounds = await this.resolveElementRect(req.resolveTarget);
      if ("refusal" in targetBounds) return targetBounds.refusal;
      elementBounds = targetBounds.rect;
    }

    const fullPng = await this.handle.driver.screenshot();
    const cropped = await this.applyCrop(fullPng, req.clip, elementBounds);
    if ("refusal" in cropped) return cropped.refusal;

    if (req.path !== undefined) {
      return this.saveTo(req.path, cropped.buf, !req.clip && !elementBounds);
    }
    // No `pageText`: there is no page to read text off, and offering an empty
    // string would tell the handler's secrets sweep it had swept something.
    return { kind: "image", data: cropped.buf.toString("base64"), mimeType: "image/png" };
  }

  private async resolveElementRect(
    resolveTarget: NonNullable<ScreenshotRequest["resolveTarget"]>,
  ): Promise<{ rect: Rect } | { refusal: CaptureResult }> {
    const target = resolveTarget();
    const query =
      "ref" in target
        ? ({ kind: "ref", ref: target.ref } as const)
        : ({ kind: "selector", selector: target.selector } as const);
    const resolved = await this.elements.resolve(query);
    if (resolved.kind === "refusal") {
      return {
        refusal: {
          kind: "refusal",
          error: resolved.error,
          ...(resolved.hint ? { hint: resolved.hint } : {}),
        },
      };
    }
    const measured = await this.elements.bounds(resolved.el);
    if (measured.kind === "refusal") {
      return {
        refusal: {
          kind: "refusal",
          error: measured.error,
          ...(measured.hint ? { hint: measured.hint } : {}),
        },
      };
    }
    if (!measured.rect || measured.rect.width <= 0 || measured.rect.height <= 0) {
      return {
        refusal: {
          kind: "refusal",
          error: "the element has no rendered box, so there is nothing to capture",
          hint: "It may be off-screen or collapsed. Scroll it into view, or omit the target for the full screen.",
        },
      };
    }
    return { rect: measured.rect };
  }

  private async applyCrop(
    fullPng: Buffer,
    clip: Rect | undefined,
    elementBounds: Rect | undefined,
  ): Promise<{ buf: Buffer } | { refusal: CaptureResult }> {
    if (!clip && !elementBounds) return { buf: fullPng };
    const cropRect =
      clip ?? scaleRectToPng(elementBounds!, (await this.handle.driver.hierarchy()).rect, fullPng);
    try {
      return { buf: cropPng(fullPng, cropRect) };
    } catch (err) {
      return {
        refusal: {
          kind: "refusal",
          error: `the iOS screenshot could not be cropped: ${err instanceof Error ? err.message : String(err)}`,
          hint: "Verify the region lies inside the screen bounds or omit the target to capture the full screen.",
        },
      };
    }
  }

  private saveTo(path: string, buf: Buffer, fullPage: boolean): CaptureResult {
    try {
      return {
        kind: "saved",
        result: this.save(buf, { path, format: "png", fullPage }),
      };
    } catch (err) {
      return { kind: "save-error", error: err instanceof Error ? err.message : String(err) };
    }
  }

  async pdf(): Promise<PdfResult> {
    return {
      kind: "refusal",
      error: "pdf_save is not supported on the ios-app engine: a native app has no print surface.",
      hint: "Open a chromium session to print a page to PDF.",
    };
  }

  /** Finalize any active iOS Simulator `recordVideo` child via SIGINT BEFORE
   *  `e.session.close()` tears down WebDriverAgent or terminates the app. Returns
   *  `null` because no post-close flush remains. */
  async prepareVideoSave(state?: VideoRecorderState): Promise<VideoSave | null> {
    if (!state?.active || !state.native) return null;
    await stopNativeVideo(this.handle, state);
    return null;
  }
}
