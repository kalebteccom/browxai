// Runs testbed exercises against scripted tool answers: one set from a tool that
// works, and one from a tool that answers ok and does nothing.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EXERCISES } from "../../packages/capability-testbed/src/harness/exercises/index.js";
import type {
  BrowxaiResult,
  ExerciseCtx,
  ExerciseResult,
} from "../../packages/capability-testbed/src/harness/types.js";

type Args = Record<string, unknown>;
type Answers = Record<string, (args: Args) => unknown>;

const OK = { ok: true };
const BOX = { x: 10, y: 20, width: 30, height: 40 };

/** Run an exercise with `answers` per tool. A tool with none answers `{ok: true}`. */
function run(tool: string, answers: Answers): Promise<ExerciseResult> {
  const callTool = async (name: string, args: Args = {}): Promise<BrowxaiResult> => ({
    content: [],
    data: answers[name]?.(args) ?? OK,
  });
  const ctx: ExerciseCtx = {
    client: {
      callTool,
      open_session: (args) => callTool("open_session", args),
      close_session: (args) => callTool("close_session", args),
      close_sessions: (args) => callTool("close_sessions", args),
      list_sessions: (args) => callTool("list_sessions", args),
      close: async () => undefined,
    },
    session: "s",
    baseUrl: "http://localhost:1",
    workspace: "/ws",
    goto: (path) => callTool("navigate", { path }),
    call: callTool,
    log: () => undefined,
  };
  const exercise = EXERCISES[tool];
  if (!exercise) throw new Error(`no exercise for ${tool}`);
  return exercise(ctx);
}

const pageSaw = (changes: string[]): Answers => ({
  tab_visibility: () => ({ ok: true, state: "foreground" }),
  eval_js: () => ({ ok: true, value: { state: "visible", hidden: false, changes } }),
});

const waits = (late: boolean): Answers => ({
  wait_for: (args) => ({ ok: String(args.text).startsWith("late") ? late : false }),
  text_search: () => ({ count: 0 }),
  eval_js: () => ({ ok: true, value: { armed: true, shown: true } }),
});

const PING = { candidates: [{ testId: "ping", ref: "e1", bbox: BOX }] };
const namedRegion = (box: object): Answers => ({
  find: () => PING,
  region: () => ({ ok: true, box, center: { x: 25, y: 40 } }),
});

const watched = (regions: object[]): Answers => ({
  watch: () => ({ samples: 5, regions, console: {}, network: {} }),
});

const covered = (jsCoverage: object[]): Answers => ({
  coverage_start: () => ({ ok: true, running: true }),
  coverage_stop: () => ({ ok: true, jsCoverage, cssCoverage: [], durationMs: 5 }),
});
const USED = { url: "http://localhost:1/perf", usedBytes: 12 };

/** A profile whose localStorage `profile_restore` puts back only when `restores`. */
function profiles(restores: boolean): Answers {
  let value: unknown;
  let saved: unknown;
  return {
    localstorage_set: (args) => {
      value = args.value;
      return OK;
    },
    localstorage_get: () => ({ ok: true, value }),
    profile_snapshot: () => {
      saved = value;
      return { ok: true, action: "snapshot" };
    },
    profile_restore: () => {
      if (restores) value = saved;
      return { ok: true, action: "restore" };
    },
  };
}

it.each<[string, Answers, Answers]>([
  ["tab_visibility", pageSaw(["hidden", "visible"]), pageSaw([])],
  ["wait_for", waits(true), waits(false)],
  ["profile_restore", profiles(true), profiles(false)],
  ["name_region", namedRegion(BOX), namedRegion({ ...BOX, x: 0 })],
  ["region", namedRegion(BOX), namedRegion({ ...BOX, x: 0 })],
  ["watch", watched([{ role: "alert", appearedAtMs: 5, disappearedAtMs: 9 }]), watched([])],
  ["coverage_start", covered([USED]), covered([])],
  ["coverage_stop", covered([USED]), covered([{ ...USED, usedBytes: 0 }])],
])("the %s exercise passes on a working tool only", async (tool, working, idle) => {
  expect(await run(tool, working)).toMatchObject({ outcome: "pass" });
  expect(await run(tool, idle)).toMatchObject({ outcome: "fail" });
});

it("the frames_list exercise fails when the tool finds no frame", async () => {
  const result = await run("frames_list", { frames_list: () => ({ ok: true, frames: [] }) });
  expect(result.outcome).toBe("fail");
});

it("the get_video exercise needs the recording on disk after the session closed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "browx-testbed-video-"));
  try {
    const path = join(dir, "recording.webm");
    writeFileSync(path, "webm");
    const video = (afterClose: object): Answers => {
      let closed = false;
      return {
        close_session: () => {
          closed = true;
          return OK;
        },
        get_video: () => (closed ? afterClose : { ok: false, error: "not yet on disk" }),
      };
    };
    expect(await run("get_video", video({ ok: true, path, bytes: 4 }))).toMatchObject({
      outcome: "pass",
    });
    expect(
      await run("get_video", video({ ok: false, error: "the .webm is not yet on disk" })),
    ).toMatchObject({ outcome: "fail" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("the sw_* exercises", () => {
  /** A controlled page. An interceptor answers the page's own request for sw-upstream,
   *  and the one the worker makes for sw-ping only when `reachesWorker`. */
  const site = (tool: { arms?: boolean; disarms?: boolean; reachesWorker?: boolean }): Answers => {
    const canned = new Map<string, string>();
    let printed = "sw-registered";
    return {
      eval_js: () => ({ ok: true, value: true }),
      workers_list: () => ({ ok: true, workers: [{ type: "service", workerId: "sw-1" }] }),
      sw_intercept_fetch: (args) => {
        const { body } = args.response as { body: string };
        if (tool.arms !== false) canned.set(String(args.pattern), body);
        return OK;
      },
      sw_unintercept_fetch: (args) => {
        if (tool.disarms !== false) canned.delete(String(args.pattern));
        return OK;
      },
      click: (args) => {
        const network = '{"source":"network"}';
        const answer = canned.get("**/workers/sw-upstream") ?? network;
        if (String(args.selector).includes("sw-upstream")) printed = `sw-upstream:${answer}`;
        if (String(args.selector).includes("sw-fetch")) {
          const upstream = tool.reachesWorker ? answer : network;
          printed = `sw-ping:{"fromServiceWorker":true,"upstream":${upstream}}`;
        }
        return OK;
      },
      verify_text: (args) => ({ ok: printed.includes(String(args.text)) }),
    };
  };

  it.each(["sw_intercept_fetch", "sw_unintercept_fetch"])(
    "%s passes when only the page's own request is answered",
    async (tool) => {
      expect(await run(tool, site({}))).toMatchObject({ outcome: "pass" });
      expect(await run(tool, site({ arms: false }))).toMatchObject({ outcome: "fail" });
    },
  );

  it("sw_intercept_fetch fails when the worker's own request is answered", async () => {
    const result = await run("sw_intercept_fetch", site({ reachesWorker: true }));
    expect(result.outcome).toBe("fail");
  });

  it("sw_unintercept_fetch fails when the interceptor stays", async () => {
    const result = await run("sw_unintercept_fetch", site({ disarms: false }));
    expect(result.outcome).toBe("fail");
  });
});

it("the watch_* exercises follow one status change through start, read and stop", async () => {
  const site = (capturing: boolean): Answers => {
    let active = false;
    const events: object[] = [];
    return {
      watch_start: () => {
        active = true;
        return { ok: true, watchId: "w1" };
      },
      click: () => {
        if (active && capturing)
          events.push({ seq: events.length + 1, kind: "text", text: "pong" });
        return OK;
      },
      watch_stop: () => {
        active = false;
        return { ok: true, stopped: ["w1"] };
      },
      watch_read: (args) =>
        args.watchId === undefined
          ? { ok: true, watches: [{ watchId: "w1", active, selector: '[data-testid="status"]' }] }
          : {
              ok: true,
              active,
              events: events.slice(Number(args.afterSeq ?? 0)),
              nextSeq: events.length + 1,
            },
    };
  };
  for (const tool of ["watch_start", "watch_read", "watch_stop"]) {
    expect(await run(tool, site(true)), tool).toMatchObject({ outcome: "pass" });
    expect(await run(tool, site(false)), tool).toMatchObject({ outcome: "fail" });
  }
});
