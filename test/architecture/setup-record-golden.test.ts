// Goldens for the shared setup record (RFC 0024 section 2.4). The CLI reads and
// writes the record in TypeScript, Browxai.app in Swift. Both run the same files
// under test/fixtures/setup-record/: this test holds them to the TypeScript code,
// and the app's Swift self-check (local, not in CI) holds them to the Swift
// code, so neither reader or merge drifts without a failure.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SETUP_RECORD_FILE,
  SETUP_RECORD_MAX_BYTES,
  SETUP_RECORD_VERSION,
  checkSetupRecord,
  type SetupRecord,
  type SetupStepId,
  type SetupSurface,
} from "../../src/setup/setup-record-schema.js";
import {
  draftChoices,
  legacyFlagOutcome,
  mergeSetupRecord,
  setupStepState,
  type SetupRecordUpdate,
} from "../../src/setup/setup-record-merge.js";
import { setupDirectory } from "../../src/util/setup-dir.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const GOLDEN = join(ROOT, "test", "fixtures", "setup-record");

function golden<T>(name: string): T {
  return JSON.parse(readFileSync(join(GOLDEN, name), "utf8")) as T;
}

interface RecordCase {
  name: string;
  text: string;
  bom?: boolean;
  outcome: "ok" | "invalid" | "unsupported-version" | "malformed";
  record?: unknown;
}

/** What the reader makes of a file's text, without the file checks. */
function outcomeOf(text: string): { outcome: RecordCase["outcome"]; record?: SetupRecord } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { outcome: "malformed" };
  }
  const checked = checkSetupRecord(raw);
  return checked.ok ? { outcome: "ok", record: checked.record } : { outcome: checked.reason };
}

describe("setup record goldens", () => {
  const records = golden<{ version: number; maxBytes: number; cases: RecordCase[] }>(
    "records.json",
  );

  it("pins the version and the size cap", () => {
    expect(records.version).toBe(SETUP_RECORD_VERSION);
    expect(records.maxBytes).toBe(SETUP_RECORD_MAX_BYTES);
  });

  it.each(records.cases.map((c) => [c.name, c] as const))("reads %s", (_name, c) => {
    const got = outcomeOf((c.bom ? "﻿" : "") + c.text);
    expect(got.outcome).toBe(c.outcome);
    if (c.outcome === "ok") expect(got.record).toStrictEqual(c.record);
  });

  it("covers every outcome", () => {
    expect(new Set(records.cases.map((c) => c.outcome))).toEqual(
      new Set(["ok", "invalid", "unsupported-version", "malformed"]),
    );
  });

  const merge = golden<{
    cases: {
      name: string;
      current: SetupRecord | null;
      update: SetupRecordUpdate;
      expected: SetupRecord;
    }[];
  }>("merge.json");
  it.each(merge.cases.map((c) => [c.name, c] as const))("merges: %s", (_name, c) => {
    const merged = mergeSetupRecord(c.current, c.update);
    expect(merged).toStrictEqual(c.expected);
    expect(checkSetupRecord(merged).ok).toBe(true);
  });

  const steps = golden<{
    cases: {
      name: string;
      step: SetupStepId;
      record: SetupRecord | null;
      defaultsVersion: number;
      factsDone?: boolean;
      expected: object;
    }[];
  }>("steps.json");
  it.each(steps.cases.map((c) => [c.name, c] as const))("steps: %s", (_name, c) => {
    expect(setupStepState(c.step, c)).toStrictEqual(c.expected);
  });

  const drafts = golden<{
    cases: {
      name: string;
      record: SetupRecord | null;
      surface: SetupSurface;
      defaultsVersion: number;
      expected: object | null;
    }[];
  }>("drafts.json");
  it.each(drafts.cases.map((c) => [c.name, c] as const))("drafts: %s", (_name, c) => {
    expect(draftChoices(c.record, c.surface, c.defaultsVersion) ?? null).toStrictEqual(c.expected);
  });

  const legacy = golden<{
    cases: {
      name: string;
      flagSet: boolean;
      requiredStepsDone: boolean;
      record: SetupRecord | null;
      expected: string;
    }[];
  }>("legacy-flag.json");
  it.each(legacy.cases.map((c) => [c.name, c] as const))("legacy flag: %s", (_name, c) => {
    expect(legacyFlagOutcome(c.flagSet, c.requiredStepsDone, c.record)).toBe(c.expected);
  });

  const paths = golden<{
    file: string;
    cases: {
      name: string;
      platform: NodeJS.Platform;
      env: Record<string, string>;
      home: string;
      expected: string;
    }[];
  }>("paths.json");
  it("names the record file", () => {
    expect(paths.file).toBe(SETUP_RECORD_FILE);
  });
  it.each(paths.cases.map((c) => [c.name, c] as const))("directory: %s", (_name, c) => {
    expect(setupDirectory(c)).toBe(c.expected);
  });
});
