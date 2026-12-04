import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPid, chromeStatus, recordedPort, type ChromeProbes } from "./chrome-record.js";

const PID = 39560;
let root: string;
let profileDir: string;
const chromeOn = (dir: string, port = 9222): string =>
  `/opt/google/chrome/chrome --remote-debugging-port=${port} --user-data-dir=${dir}`;

/** Probes that answer from fixed values and record which ports were asked. */
function probes(opts: {
  alive: boolean;
  commandLine?: string;
  open?: number[];
}): ChromeProbes & { asked: number[] } {
  const asked: number[] = [];
  return {
    asked,
    alive: (pid) => pid === PID && opts.alive,
    commandLine: () => opts.commandLine,
    portAnswers: (port) => {
      asked.push(port);
      return Promise.resolve((opts.open ?? []).includes(port));
    },
  };
}

const record = (port?: number): void => {
  writeFileSync(join(root, "chrome.pid"), String(PID));
  writeFileSync(join(root, "chrome.profile"), profileDir);
  if (port !== undefined) writeFileSync(join(root, "chrome.port"), String(port));
};
const recordExists = (): boolean => existsSync(join(root, "chrome.pid"));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browxai-chrome-record-"));
  profileDir = join(root, "profile");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("chromeStatus", () => {
  it("reports no Chrome when there is no record", async () => {
    const r = await chromeStatus(root, profileDir, probes({ alive: false }), "linux");
    expect(r.code).toBe(0);
    expect(r.text).toContain("no chrome.pid");
  });

  it("reports running only when the pid is that Chrome and the port answers", async () => {
    record(9333);
    const p = probes({ alive: true, commandLine: chromeOn(profileDir, 9333), open: [9333] });
    const r = await chromeStatus(root, profileDir, p, "linux");
    expect(r.code).toBe(0);
    expect(r.text).toBe(`browxai chrome running (pid ${PID}, port 9333)\n`);
    expect(p.asked).toEqual([9333]);
    expect(recordExists()).toBe(true);
  });

  it("clears a record whose pid is dead and says it was stale", async () => {
    record();
    const p = probes({ alive: false, open: [9222] });
    const r = await chromeStatus(root, profileDir, p, "linux");
    expect(r.code).toBe(1);
    expect(r.text).toContain("not running");
    expect(r.text).toContain(`pid ${PID} is no longer alive`);
    expect(r.text).toContain("stale");
    expect(recordExists()).toBe(false);
    expect(existsSync(join(root, "chrome.profile"))).toBe(false);
    expect(p.asked).toEqual([]);
  });

  it("clears a record whose pid another process now holds, without probing the port", async () => {
    record();
    const p = probes({ alive: true, commandLine: "/usr/bin/vim notes.txt", open: [9222] });
    const r = await chromeStatus(root, profileDir, p, "linux");
    expect(r.code).toBe(1);
    expect(r.text).toContain("now belongs to another process");
    expect(recordExists()).toBe(false);
    expect(p.asked).toEqual([]);
  });

  it("treats a Chrome on another profile directory as another process", async () => {
    record();
    const p = probes({ alive: true, commandLine: chromeOn(join(root, "elsewhere")) });
    const r = await chromeStatus(root, profileDir, p, "linux");
    expect(r.code).toBe(1);
    expect(recordExists()).toBe(false);
  });

  it("reports not running and keeps the record when that Chrome's port is closed", async () => {
    record();
    const p = probes({ alive: true, commandLine: chromeOn(profileDir), open: [] });
    const r = await chromeStatus(root, profileDir, p, "linux");
    expect(r.code).toBe(1);
    expect(r.text).toContain("nothing answers on 127.0.0.1:9222");
    expect(r.text).toContain("browxai chrome stop");
    expect(recordExists()).toBe(true);
  });

  it("keeps the record when the command line cannot be read and the port is closed", async () => {
    record();
    const p = probes({ alive: true, commandLine: undefined, open: [] });
    const r = await chromeStatus(root, profileDir, p, "linux");
    expect(r.code).toBe(1);
    expect(r.text).toContain("could not be read");
    expect(recordExists()).toBe(true);
  });

  it("clears a record that holds no number", async () => {
    writeFileSync(join(root, "chrome.pid"), "garbage");
    const r = await chromeStatus(root, profileDir, probes({ alive: true }), "linux");
    expect(r.code).toBe(1);
    expect(r.text).toContain("stale");
    expect(recordExists()).toBe(false);
  });
});

describe("checkPid", () => {
  it("names each state", () => {
    expect(checkPid(PID, profileDir, probes({ alive: false }), "linux")).toEqual({ kind: "dead" });
    expect(checkPid(PID, profileDir, probes({ alive: true }), "linux")).toEqual({
      kind: "unreadable",
    });
    expect(
      checkPid(PID, profileDir, probes({ alive: true, commandLine: "sleep 60" }), "linux").kind,
    ).toBe("other");
    expect(
      checkPid(PID, profileDir, probes({ alive: true, commandLine: chromeOn(profileDir) }), "linux")
        .kind,
    ).toBe("ours");
  });
});

describe("recordedPort", () => {
  it("prefers chrome.port, then the command line flag, then 9222", () => {
    expect(recordedPort(root)).toBe(9222);
    expect(recordedPort(root, chromeOn(profileDir, 9444))).toBe(9444);
    writeFileSync(join(root, "chrome.port"), "9555");
    expect(recordedPort(root, chromeOn(profileDir, 9444))).toBe(9555);
    writeFileSync(join(root, "chrome.port"), "not-a-port");
    expect(recordedPort(root)).toBe(9222);
  });
});
