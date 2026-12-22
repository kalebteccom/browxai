import { describe, expect, it } from "vitest";
import {
  CaptureBytesInFlight,
  MAX_CAPTURE_LIMITS_MB,
  captureLimitsFrom,
  mebibytesFrom,
} from "./capture-limits.js";

const MIB = 1024 * 1024;

describe("capture limits", () => {
  it("cuts a value over the documented maximum to it", () => {
    const l = captureLimitsFrom({
      BROWX_HEAP_SNAPSHOT_MAX_MB: "4096",
      BROWX_PERF_TRACE_MAX_MB: "9000",
      BROWX_HAR_RECORD_MAX_MB: "2048",
      BROWX_DOWNLOAD_MAX_MB: "9999999",
    });
    expect(l.heapSnapshotBytes).toBe(MAX_CAPTURE_LIMITS_MB.heapSnapshot * MIB);
    expect(l.perfTraceBytes).toBe(MAX_CAPTURE_LIMITS_MB.perfTrace * MIB);
    expect(l.harRecordBytes).toBe(MAX_CAPTURE_LIMITS_MB.harRecord * MIB);
    expect(l.downloadBytes).toBe(MAX_CAPTURE_LIMITS_MB.download * MIB);
  });

  it("keeps every string-bound limit under V8's longest string", () => {
    const v8MaxChars = 2 ** 29 - 24;
    for (const mb of [
      MAX_CAPTURE_LIMITS_MB.heapSnapshot,
      MAX_CAPTURE_LIMITS_MB.perfTrace,
      MAX_CAPTURE_LIMITS_MB.harRecord,
    ]) {
      expect(mb * MIB).toBeLessThan(v8MaxChars);
    }
  });

  it("ignores a value that is not a positive whole number", () => {
    expect(mebibytesFrom({ X: "abc" }, "X", 7, 10)).toBe(7);
    expect(mebibytesFrom({ X: "0" }, "X", 7, 10)).toBe(7);
    expect(mebibytesFrom({ X: "20" }, "X", 7, 10)).toBe(10);
  });

  it("the daemon-wide budget refuses a reservation past its max and frees on release", () => {
    const b = new CaptureBytesInFlight(100);
    expect(b.reserve(60)).toBe(true);
    expect(b.reserve(50)).toBe(false);
    expect(b.current()).toBe(60);
    b.release(60);
    expect(b.reserve(100)).toBe(true);
  });
});
