// Pure pinch coordinate geometry, display/window bounds enforcement (G6/D7),
// and system-gesture edge exclusion strips (G7/D8) for the Android multi-touch
// pinch helper (RFC 0018 D6-D8).

export interface PinchDisplaySize {
  readonly width: number;
  readonly height: number;
}

export interface PinchBoundsRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PinchPoint {
  readonly x: number;
  readonly y: number;
}

export interface PinchEdgeMargins {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

export interface PinchGeometryInput {
  readonly coords: PinchPoint;
  readonly scale: number;
  readonly steps?: number;
  readonly startOffset?: number;
  readonly displaySize: PinchDisplaySize;
  /** Frontmost allowlisted app root window bounds (enforced on physical devices). */
  readonly appBounds?: PinchBoundsRect;
}

export type PinchHelperArgTuple = readonly [
  p0StartX: number,
  p0StartY: number,
  p0EndX: number,
  p0EndY: number,
  p1StartX: number,
  p1StartY: number,
  p1EndX: number,
  p1EndY: number,
  durationMs: number,
  steps: number,
];

export interface PinchGeometryPlan {
  readonly center: PinchPoint;
  readonly p0Start: PinchPoint;
  readonly p0End: PinchPoint;
  readonly p1Start: PinchPoint;
  readonly p1End: PinchPoint;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly steps: number;
  readonly durationMs: number;
  readonly helperArgs: PinchHelperArgTuple;
}

export const DEFAULT_PINCH_STEPS = 12;
export const MIN_PINCH_STEPS = 1;
export const MAX_PINCH_STEPS = 100;
export const DEFAULT_PINCH_START_OFFSET = 40;
export const MIN_PINCH_DURATION_MS = 180;
export const MAX_PINCH_DURATION_MS = 2000;
export const MS_PER_PINCH_STEP = 20;

export const MIN_HORIZONTAL_EDGE_PX = 48;
export const HORIZONTAL_EDGE_RATIO = 0.05;
export const MIN_VERTICAL_EDGE_PX = 96;
export const VERTICAL_EDGE_RATIO = 0.06;

/** Compute conservative Android system-gesture exclusion strips (RFC 0018 D8). */
export function computeSystemEdgeMargins(displaySize: PinchDisplaySize): PinchEdgeMargins {
  const horizontal = Math.max(
    MIN_HORIZONTAL_EDGE_PX,
    Math.round(displaySize.width * HORIZONTAL_EDGE_RATIO),
  );
  const vertical = Math.max(
    MIN_VERTICAL_EDGE_PX,
    Math.round(displaySize.height * VERTICAL_EDGE_RATIO),
  );
  return {
    left: horizontal,
    right: horizontal,
    top: vertical,
    bottom: vertical,
  };
}

function assertPositiveFinite(value: number, label: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`android-pinch-invalid-args: ${label} must be a positive finite number.`);
  }
}

function assertInsideRect(
  point: PinchPoint,
  rect: PinchBoundsRect,
  name: string,
  label: string,
): void {
  const maxX = rect.x + rect.width;
  const maxY = rect.y + rect.height;
  if (point.x < rect.x || point.x >= maxX || point.y < rect.y || point.y >= maxY) {
    throw new Error(
      `android-pinch-out-of-bounds: ${name} (${point.x}, ${point.y}) lies outside ${label} [${rect.x}..${maxX - 1}, ${rect.y}..${maxY - 1}].`,
    );
  }
}

function assertOutsideSystemEdges(
  point: PinchPoint,
  displaySize: PinchDisplaySize,
  margins: PinchEdgeMargins,
  name: string,
): void {
  const minX = margins.left;
  const maxX = displaySize.width - margins.right;
  const minY = margins.top;
  const maxY = displaySize.height - margins.bottom;
  if (point.x < minX || point.x >= maxX || point.y < minY || point.y >= maxY) {
    throw new Error(
      `android-pinch-system-edge-refused: ${name} (${point.x}, ${point.y}) enters system-gesture edge strip (safe region x=[${minX}..${maxX - 1}], y=[${minY}..${maxY - 1}]).`,
    );
  }
}

/**
 * Convert `gesture_pinch` tool inputs into rounded integer two-pointer
 * coordinates, validate display + optional app bounds (D7) and system-gesture
 * edge strips (D8), and return the fixed 10-integer helper argv tuple (D6).
 *
 * Out-of-bounds and system-edge endpoints are refused rather than clamped.
 */
export function computePinchGeometry(input: PinchGeometryInput): PinchGeometryPlan {
  if (!Number.isFinite(input.coords.x) || !Number.isFinite(input.coords.y)) {
    throw new Error("android-pinch-invalid-args: coords must be finite numbers.");
  }
  assertPositiveFinite(input.scale, "scale");
  assertPositiveFinite(input.displaySize.width, "displaySize.width");
  assertPositiveFinite(input.displaySize.height, "displaySize.height");

  const rawStartOffset = input.startOffset ?? DEFAULT_PINCH_START_OFFSET;
  assertPositiveFinite(rawStartOffset, "startOffset");

  const rawSteps = input.steps ?? DEFAULT_PINCH_STEPS;
  if (!Number.isFinite(rawSteps)) {
    throw new Error("android-pinch-invalid-args: steps must be a finite number.");
  }

  // Round to integer device pixels BEFORE G6/G7 bounds and edge checks (D6).
  const cx = Math.round(input.coords.x);
  const cy = Math.round(input.coords.y);
  const startOffset = Math.max(1, Math.round(rawStartOffset));
  const endOffset = Math.max(1, Math.round(rawStartOffset * input.scale));
  const steps = Math.max(MIN_PINCH_STEPS, Math.min(MAX_PINCH_STEPS, Math.round(rawSteps)));
  const durationMs = Math.max(
    MIN_PINCH_DURATION_MS,
    Math.min(MAX_PINCH_DURATION_MS, steps * MS_PER_PINCH_STEP),
  );

  const p0Start: PinchPoint = { x: cx - startOffset, y: cy };
  const p1Start: PinchPoint = { x: cx + startOffset, y: cy };
  const p0End: PinchPoint = { x: cx - endOffset, y: cy };
  const p1End: PinchPoint = { x: cx + endOffset, y: cy };

  const displayRect: PinchBoundsRect = {
    x: 0,
    y: 0,
    width: Math.floor(input.displaySize.width),
    height: Math.floor(input.displaySize.height),
  };

  if (input.appBounds) {
    if (!Number.isFinite(input.appBounds.x) || !Number.isFinite(input.appBounds.y)) {
      throw new Error(
        "android-pinch-invalid-args: appBounds.x and appBounds.y must be finite numbers.",
      );
    }
    assertPositiveFinite(input.appBounds.width, "appBounds.width");
    assertPositiveFinite(input.appBounds.height, "appBounds.height");
  }

  const margins = computeSystemEdgeMargins(displayRect);
  const namedEndpoints: ReadonlyArray<readonly [string, PinchPoint]> = [
    ["p0Start", p0Start],
    ["p1Start", p1Start],
    ["p0End", p0End],
    ["p1End", p1End],
  ];

  // Validate G6 bounds across ALL four endpoints before G7 system-gesture
  // edge strips so an out-of-display or out-of-window endpoint always yields
  // `android-pinch-out-of-bounds` even if another endpoint sits in an edge strip.
  for (const [name, point] of namedEndpoints) {
    assertInsideRect(point, displayRect, name, "display bounds");
  }
  if (input.appBounds) {
    for (const [name, point] of namedEndpoints) {
      assertInsideRect(point, input.appBounds, name, "app window bounds");
    }
  }
  for (const [name, point] of namedEndpoints) {
    assertOutsideSystemEdges(point, displayRect, margins, name);
  }

  return {
    center: { x: cx, y: cy },
    p0Start,
    p0End,
    p1Start,
    p1End,
    startOffset,
    endOffset,
    steps,
    durationMs,
    helperArgs: [
      p0Start.x,
      p0Start.y,
      p0End.x,
      p0End.y,
      p1Start.x,
      p1Start.y,
      p1End.x,
      p1End.y,
      durationMs,
      steps,
    ],
  };
}

const NODE_TAG_RE = /<\/?node\b((?:[^>"]|"[^"]*")*?)(\/?)>/g;
const PKG_ATTR_RE = /\bpackage="([^"]*)"/;
const BOUNDS_ATTR_RE = /\bbounds="\[(-?\d+),(-?\d+)]\[(-?\d+),(-?\d+)]"/;

/**
 * Extract the bounding rectangle of the outermost `<node>` element(s) belonging
 * to `packageName` from a UiAutomator hierarchy XML dump (RFC 0018 G6).
 * Returns null if no matching node carries positive finite bounds.
 */
export function extractAppWindowBoundsFromHierarchy(
  xml: string,
  packageName: string,
): PinchBoundsRect | null {
  if (!xml || !packageName) return null;
  NODE_TAG_RE.lastIndex = 0;
  let depth = 0;
  let matchedDepth: number | null = null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let found = false;

  let m: RegExpExecArray | null;
  // L7 bound: every regex match advances lastIndex by at least 6 chars (`<node>`).
  while ((m = NODE_TAG_RE.exec(xml)) !== null) {
    const whole = m[0];
    if (whole.startsWith("</")) {
      if (matchedDepth !== null && depth === matchedDepth) matchedDepth = null;
      depth = Math.max(0, depth - 1);
      continue;
    }
    const selfClosing = m[2] === "/";
    const attrs = m[1] ?? "";
    const currentDepth = depth + 1;

    if (matchedDepth === null) {
      const pkg = PKG_ATTR_RE.exec(attrs)?.[1];
      if (pkg === packageName) {
        const b = BOUNDS_ATTR_RE.exec(attrs);
        let hasPositiveBounds = false;
        if (b) {
          const x1 = Number(b[1]);
          const y1 = Number(b[2]);
          const x2 = Number(b[3]);
          const y2 = Number(b[4]);
          if (
            Number.isFinite(x1) &&
            Number.isFinite(y1) &&
            Number.isFinite(x2) &&
            Number.isFinite(y2) &&
            x2 > x1 &&
            y2 > y1
          ) {
            minX = Math.min(minX, x1);
            minY = Math.min(minY, y1);
            maxX = Math.max(maxX, x2);
            maxY = Math.max(maxY, y2);
            found = true;
            hasPositiveBounds = true;
          }
        }
        // Only lock matchedDepth when this node produced valid positive bounds so a
        // zero-area wrapper node does not mask valid child bounds.
        if (hasPositiveBounds && !selfClosing) matchedDepth = currentDepth;
      }
    }
    if (!selfClosing) depth = currentDepth;
  }

  return found ? { x: minX, y: minY, width: maxX - minX, height: maxY - minY } : null;
}
