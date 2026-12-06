// The events an interactive command emits. A command says what happened; the
// renderer the process picked decides how it looks.

/** A numbered step: `[2/6] Command on your PATH`. The counter is the progress
 *  display, so the layer has no spinner and never rewrites a line. */
export interface StepEvent {
  readonly kind: "step";
  /** 1-based position among the steps that apply. */
  readonly index: number;
  readonly total: number;
  readonly title: string;
}

/** A result line under a step. `next` is the one thing to do about it. */
export interface StatusEvent {
  readonly kind: "ok" | "warn" | "fail";
  readonly text: string;
  readonly next?: string;
}

/** A plain line under a step with no status. */
export interface NoteEvent {
  readonly kind: "note";
  readonly text: string;
}

/** Paths, dumps, diffs, errno: printed only with `--verbose`. */
export interface DetailEvent {
  readonly kind: "detail";
  readonly text: string;
}

export type UiEvent = StepEvent | StatusEvent | NoteEvent | DetailEvent;
