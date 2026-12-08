import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DoctorFacts } from "../doctor/findings-from.js";
import { EN } from "../i18n/catalog-en.js";
import { ES } from "../i18n/catalog-es.js";
import type { CommandLinkOutcome } from "../setup/command-link.js";
import {
  readSetupRecord,
  setupRecordPath,
  SetupRecordWriteError,
} from "../setup/setup-record-file.js";
import { mergeSetupRecord, type SetupRecordUpdate } from "../setup/setup-record-merge.js";
import type { SetupRecord } from "../setup/setup-record-schema.js";
import type { ClientSystem } from "./init-clients.js";
import { BROWXAI_CODESIGN_REQUIREMENT } from "./setup-detect.js";
import { probeWorkspaceReadOnly } from "./setup-probe.js";
import type { PromptAction, SetupPrompter } from "./setup-prompt.js";
import { runSetup, SETUP_USAGE, type SetupDeps } from "./setup.js";
import { resetStdoutLockForTests } from "./ui/stdio-guard.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-setup-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  resetStdoutLockForTests();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function bufferStream(isTTY = false) {
  const chunks: string[] = [];
  return {
    isTTY,
    columns: 80,
    write: (s: string) => {
      chunks.push(s);
    },
    text: () => chunks.join(""),
  };
}

interface FakePrompterScript {
  yesNo?: Array<PromptAction<boolean>>;
  choose?: Array<PromptAction<number>>;
  multiSelect?: Array<PromptAction<number[]>>;
  retryOrSkip?: Array<PromptAction<"retry" | "skip">>;
}

function scriptedPrompter(script: FakePrompterScript): SetupPrompter & { calls: string[] } {
  const calls: string[] = [];
  const next = <T>(queue: Array<PromptAction<T>> | undefined, label: string): PromptAction<T> => {
    calls.push(label);
    const item = queue?.shift();
    if (!item) throw new Error(`unexpected prompt: ${label}`);
    return item;
  };
  return {
    calls,
    yesNo: async (q) => next(script.yesNo, `yesNo:${q}`),
    choose: async (q) => next(script.choose, `choose:${q}`),
    multiSelect: async (q) => next(script.multiSelect, `multiSelect:${q}`),
    retryOrSkip: async (q) => next(script.retryOrSkip, `retryOrSkip:${q}`),
  };
}

function fakeClientSystem(detected: readonly string[] = []): ClientSystem {
  const set = new Set(detected);
  return {
    platform: "linux",
    home: "/tmp/fake-home",
    env: { PATH: "/usr/bin" },
    exists: (p) => {
      if (p === "/usr/bin/claude") return set.has("claude-code");
      if (p.endsWith("/.cursor")) return set.has("cursor");
      if (p.endsWith("/.codex")) return set.has("codex");
      return false;
    },
  };
}

function alreadyLinkedOutcome(): CommandLinkOutcome {
  return {
    decision: { result: "alreadyLinked", reason: "already-linked", dir: "/usr/local/bin" },
    entries: [],
  };
}

function baseHarness(over: Partial<SetupDeps> = {}) {
  const stdout = bufferStream(false);
  const stderr = bufferStream(false);
  const updates: SetupRecordUpdate[] = [];
  let stored: SetupRecord | null = over.snapshot?.record ?? null;
  const facts: DoctorFacts = {
    platform: "linux",
    "install.kind": "npm",
    "node.major": 22,
    "install.cliBuilt": true,
    "command.onPath": true,
    "command.shadowed": false,
    "browser.available": true,
    "workspace.writable": true,
    "clients.connected": [],
    "capabilities.effective": ["read", "navigation", "action", "human"],
    "consent.recordedVersion": null,
    "consent.currentVersion": 1,
    ...(over.snapshot?.facts ?? {}),
  };

  const deps: SetupDeps = {
    platform: "linux",
    env: { LANG: "en_US.UTF-8", NO_COLOR: "1", PATH: "/usr/local/bin:/usr/bin" },
    home: "/tmp/fake-home",
    version: "0.28.1",
    stdinIsTTY: false,
    stderrIsTTY: false,
    stdout,
    stderr,
    now: () => new Date("2026-12-08T12:00:00Z"),
    readRecord: () => (stored ? { state: "ok", record: stored } : { state: "absent" }),
    writeRecord: (u) => {
      updates.push(u);
      stored = mergeSetupRecord(stored, u);
      return stored;
    },
    clientSystem: fakeClientSystem(),
    evaluateLink: () => alreadyLinkedOutcome(),
    runSmokeCheck: async () => ({ ok: true, message: "✓ first snapshot in 42 ms" }),
    runCommand: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
    lookupBinary: () => undefined,
    ...over,
    snapshot: {
      detectedDevice: "server",
      ...over.snapshot,
      facts,
      record: stored,
    },
  };

  return {
    stdout,
    stderr,
    updates,
    getRecord: () => stored,
    deps,
  };
}

describe("runSetup: flags & non-interactive guard", () => {
  it("exits 2 with usage on bad flags", async () => {
    const h = baseHarness();
    await expect(runSetup(["--bogus"], h.deps)).resolves.toBe(2);
    expect(h.stderr.text()).toBe(SETUP_USAGE);
    expect(h.stdout.text()).toBe("");
  });

  it("exits 2 with setup.no-terminal when stdin is not a TTY and neither --yes nor --json is set", async () => {
    const h = baseHarness({ stdinIsTTY: false });
    await expect(runSetup([], h.deps)).resolves.toBe(2);
    expect(h.stderr.text().trim()).toBe(
      EN["setup.no-terminal"].replace("{command}", "browxai setup"),
    );

    const hEs = baseHarness({ stdinIsTTY: false });
    await expect(runSetup(["--lang", "es"], hEs.deps)).resolves.toBe(2);
    expect(hEs.stderr.text().trim()).toBe(
      ES["setup.no-terminal"].replace("{command}", "browxai setup"),
    );
  });
});

describe("runSetup: --yes, --json, and --lang", () => {
  it("completes all 6 Linux server steps with --yes, writes completedOnce, and exits 0", async () => {
    const h = baseHarness();
    await expect(runSetup(["--yes"], h.deps)).resolves.toBe(0);
    const out = h.stdout.text();
    expect(out).toContain("[1/6] Personal computer or server");
    expect(out).toContain("[6/6] Check");
    expect(out).toContain(EN["setup.done.all-set"]);
    expect(out).toContain("browxai doctor");
    expect(h.getRecord()?.deviceKind?.value).toBe("server");
    expect(h.getRecord()?.consent?.defaultsVersion).toBe(1);
    expect(h.getRecord()?.completedOnce?.by).toBe("cli");
    expect(h.getRecord()?.drafts).toBeUndefined();
  });

  it("emits valid NDJSON plan with zero writes and zero prompts for --json alone, and writes for --json --yes", async () => {
    const prompter = scriptedPrompter({}); // throws if ANY prompt is called
    const writeLink = vi.fn();
    const writeFallbackLink = vi.fn();
    const appendProfile = vi.fn();
    const applyUser = vi.fn();
    const runCommand = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
    const runInteractive = vi.fn(() => ({ status: 0 }));
    const runSmokeCheck = vi.fn(async () => ({ ok: true, message: "✓ first snapshot in 10 ms" }));
    const hPlan = baseHarness({
      prompter,
      clientSystem: fakeClientSystem(["cursor"]),
      planUser: () => ({
        kind: "add",
        path: "/tmp/fake-home/.cursor/mcp.json",
        before: "",
        after: '{"mcpServers":{"browxai":{"command":"browxai","args":[]}}}\n',
      }),
      evaluateLink: () => ({
        decision: {
          result: "link",
          reason: "link-home-directory",
          dir: "/tmp/fake-home/.local/bin",
        },
        entries: [],
      }),
      writeLink,
      writeFallbackLink,
      appendProfile,
      applyUser,
      runCommand,
      runInteractive,
      runSmokeCheck,
      snapshot: {
        facts: {
          platform: "linux",
          "command.onPath": false,
          "browser.available": false,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup(["--json"], hPlan.deps)).resolves.toBe(0);
    const lines = hPlan.stdout.text().trim().split("\n");
    expect(lines.length).toBeGreaterThan(5);
    const events = lines.map((l) => JSON.parse(l) as { event: string });
    expect(events.filter((e) => e.event === "step").length).toBe(6);
    expect(prompter.calls).toEqual([]);
    expect(hPlan.updates).toEqual([]);
    expect(hPlan.getRecord()).toBeNull();
    expect(writeLink).not.toHaveBeenCalled();
    expect(writeFallbackLink).not.toHaveBeenCalled();
    expect(appendProfile).not.toHaveBeenCalled();
    expect(applyUser).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
    expect(runInteractive).not.toHaveBeenCalled();
    expect(runSmokeCheck).not.toHaveBeenCalled();

    // Now with `--json --yes`: mutating handlers and setup record writes run.
    const writeLinkYes = vi.fn(() => ({
      ok: true as const,
      outcome: "created" as const,
      path: "/tmp/fake-home/.local/bin/browxai",
    }));
    const applyUserYes = vi.fn();
    const hYes = baseHarness({
      prompter,
      clientSystem: fakeClientSystem(["cursor"]),
      planUser: () => ({
        kind: "add",
        path: "/tmp/fake-home/.cursor/mcp.json",
        before: "",
        after: '{"mcpServers":{"browxai":{"command":"browxai","args":[]}}}\n',
      }),
      evaluateLink: () => ({
        decision: {
          result: "link",
          reason: "link-home-directory",
          dir: "/tmp/fake-home/.local/bin",
        },
        entries: [],
      }),
      writeLink: writeLinkYes,
      applyUser: applyUserYes,
    });
    await expect(runSetup(["--json", "--yes"], hYes.deps)).resolves.toBe(0);
    expect(writeLinkYes).toHaveBeenCalledOnce();
    expect(applyUserYes).toHaveBeenCalledOnce();
    expect(hYes.getRecord()?.completedOnce?.by).toBe("cli");
  });

  it("renders Spanish throughout with --lang es and records language", async () => {
    const h = baseHarness();
    await expect(runSetup(["--yes", "--lang", "es"], h.deps)).resolves.toBe(0);
    const out = h.stdout.text();
    expect(out).toContain(ES["setup.welcome.language"]);
    expect(out).toContain(ES["setup.device.title"]);
    expect(out).toContain(ES["setup.done.all-set"]);
    expect(h.getRecord()?.language?.value).toBe("es");
  });

  it("exits 1 without setting completedOnce when a required step (browser) is missing", async () => {
    const h = baseHarness({
      snapshot: {
        facts: {
          platform: "linux",
          "command.onPath": true,
          "browser.available": false,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup(["--yes"], h.deps)).resolves.toBe(1);
    expect(h.stdout.text()).toContain(EN["setup.done.almost"]);
    expect(h.stdout.text()).toContain(EN["setup.browser.title"]);
    expect(h.getRecord()?.completedOnce).toBeUndefined();
    expect(h.getRecord()?.drafts?.cli?.step).toBe("browser");
  });
});

describe("runSetup: Back, Leave, Resume, and Review", () => {
  it("supports Back across steps, preserves draft, and finishes cleanly", async () => {
    const prompter = scriptedPrompter({
      // 1. device -> server
      // 2. command -> alreadyLinked (auto)
      // 3. browser -> found (auto)
      // 4. clients -> pick cursor, then on show-changes press Back -> returns to browser -> found -> clients again -> write
      // 5. consent -> confirm
      choose: [{ kind: "value", value: 1 }],
      multiSelect: [
        { kind: "value", value: [0] },
        { kind: "value", value: [0] },
      ],
      yesNo: [
        { kind: "back" }, // back on show-changes
        { kind: "value", value: true }, // show-changes yes
        { kind: "value", value: true }, // write-confirm yes
        { kind: "value", value: true }, // consent confirm yes
      ],
    });
    const applyUser = vi.fn();
    const h = baseHarness({
      stdinIsTTY: true,
      prompter,
      clientSystem: fakeClientSystem(["cursor"]),
      planUser: () => ({
        kind: "add",
        path: "/tmp/fake-home/.cursor/mcp.json",
        before: "",
        after: '{"mcpServers":{"browxai":{"command":"browxai","args":[]}}}\n',
      }),
      applyUser,
    });

    await expect(runSetup([], h.deps)).resolves.toBe(0);
    expect(applyUser).toHaveBeenCalledOnce();
    expect(h.stdout.text()).toContain("Cursor is connected");
    expect(h.getRecord()?.completedOnce?.by).toBe("cli");
  });

  it("saves draft and prints paused message on Leave (q)", async () => {
    const prompter = scriptedPrompter({
      choose: [{ kind: "value", value: 1 }],
      retryOrSkip: [{ kind: "leave" }],
    });
    const h = baseHarness({
      stdinIsTTY: true,
      prompter,
      snapshot: {
        facts: {
          platform: "linux",
          "command.onPath": true,
          "browser.available": false,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup([], h.deps)).resolves.toBe(0);
    expect(h.stdout.text()).toContain(EN["setup.paused"].replace("{command}", "browxai setup"));
    expect(h.getRecord()?.drafts?.cli?.step).toBe("browser");
    expect(h.getRecord()?.completedOnce).toBeUndefined();
  });

  it("resumes at the first pending step from reality and reports prior done steps", async () => {
    const record: SetupRecord = {
      version: 1,
      deviceKind: { value: "server", by: "cli", at: "2026-12-06T10:02:11Z" },
      drafts: { cli: { step: "device" } },
    };
    const prompter = scriptedPrompter({
      yesNo: [{ kind: "value", value: true }], // consent
    });
    const h = baseHarness({
      stdinIsTTY: true,
      prompter,
      snapshot: {
        record,
        facts: {
          platform: "linux",
          "command.onPath": true,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup([], h.deps)).resolves.toBe(0);
    expect(h.stdout.text()).toContain("Picked up at step 4. Steps 1 to 3 are done.");
    expect(h.getRecord()?.completedOnce?.by).toBe("cli");
  });

  it("shows app provenance when reviewing setup completed in Browxai.app", async () => {
    const record: SetupRecord = {
      version: 1,
      deviceKind: { value: "personal", by: "app", at: "2026-12-06T10:02:11Z" },
      consent: { defaultsVersion: 1, desktopApps: false, by: "app", at: "2026-12-06T10:06:02Z" },
      completedOnce: { by: "app", at: "2026-12-06T10:07:30Z" },
    };
    const prompter = scriptedPrompter({
      choose: [{ kind: "value", value: 0 }], // confirm device review
    });
    const h = baseHarness({
      stdinIsTTY: true,
      prompter,
      snapshot: {
        record,
        detectedDevice: "personal",
        facts: {
          platform: "linux",
          "command.onPath": true,
          "browser.available": true,
          "clients.connected": ["cursor"],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": 1,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup([], h.deps)).resolves.toBe(0);
    expect(h.stdout.text()).toContain(EN["setup.step.done-in-app"]);
  });
});

describe("runSetup: macOS app offer, handoff, service, command link, and permissions", () => {
  it("hands off to verified Browxai.app by exact path (never -b) and exits 0 on macOS personal", async () => {
    const app = "/Applications/Browxai.app";
    const run = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
    const prompter = scriptedPrompter({
      choose: [
        { kind: "value", value: 0 }, // personal
        { kind: "value", value: 0 }, // Open Browxai
      ],
    });
    const h = baseHarness({
      platform: "darwin",
      stdinIsTTY: true,
      prompter,
      runCommand: run,
      snapshot: {
        detectedDevice: "personal",
        appBundle: app,
        facts: {
          platform: "macos",
          "app.installed": true,
          "command.onPath": true,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup([], h.deps)).resolves.toBe(0);
    expect(run).toHaveBeenCalledWith("/usr/bin/codesign", [
      "--verify",
      "--strict",
      `-R=${BROWXAI_CODESIGN_REQUIREMENT}`,
      app,
    ]);
    expect(run).toHaveBeenCalledWith("/usr/bin/open", [app]);
    expect(run).not.toHaveBeenCalledWith("/usr/bin/open", ["-b", expect.anything()]);
    expect(h.stdout.text()).toContain(EN["setup.app-offer.open"]);
  });

  it("offers Homebrew install via runInteractive on explicit yes, handles failure, and never runs under --yes", async () => {
    const runYes = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
    const runInteractiveYes = vi.fn(() => ({ status: 0 }));
    const hAuto = baseHarness({
      platform: "darwin",
      env: { PATH: "/opt/homebrew/bin:/usr/bin", NO_COLOR: "1" },
      lookupBinary: (p) => (p.endsWith("/brew") ? p : undefined),
      runCommand: runYes,
      runInteractive: runInteractiveYes,
      snapshot: {
        detectedDevice: "personal",
        facts: {
          platform: "macos",
          "command.onPath": true,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup(["--yes"], hAuto.deps)).resolves.toBe(0);
    expect(runYes).not.toHaveBeenCalledWith("brew", expect.anything());
    expect(runInteractiveYes).not.toHaveBeenCalled();

    const runOpen = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
    const runBrewOk = vi.fn(() => ({ status: 0 }));
    const prompter = scriptedPrompter({
      choose: [{ kind: "value", value: 0 }], // personal
      yesNo: [{ kind: "value", value: true }], // install with brew
    });
    const hManual = baseHarness({
      platform: "darwin",
      stdinIsTTY: true,
      env: { PATH: "/opt/homebrew/bin:/usr/bin", NO_COLOR: "1" },
      lookupBinary: (p) => (p.endsWith("/brew") ? p : undefined),
      runCommand: runOpen,
      runInteractive: runBrewOk,
      probeMacosApp: () => "/Applications/Browxai.app",
      prompter,
      snapshot: {
        detectedDevice: "personal",
        facts: {
          platform: "macos",
          "command.onPath": true,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup([], hManual.deps)).resolves.toBe(0);
    expect(runBrewOk).toHaveBeenCalledWith("brew", [
      "install",
      "--cask",
      "kalebteccom/tap/browxai",
    ]);
    expect(runOpen).not.toHaveBeenCalledWith("brew", expect.anything());
    expect(runOpen).toHaveBeenCalledWith("/usr/bin/open", ["/Applications/Browxai.app"]);
    expect(runOpen).not.toHaveBeenCalledWith("/usr/bin/open", ["-b", expect.anything()]);

    // Non-zero brew exit prints friendly failure copy and continues in CLI without calling open.
    const runOpenFail = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
    const runBrewFail = vi.fn(() => ({ status: 1 }));
    const prompterFail = scriptedPrompter({
      choose: [{ kind: "value", value: 0 }], // personal
      yesNo: [
        { kind: "value", value: true }, // install with brew
        { kind: "value", value: true }, // consent confirm
      ],
    });
    const hFail = baseHarness({
      platform: "darwin",
      stdinIsTTY: true,
      env: { PATH: "/opt/homebrew/bin:/usr/bin", NO_COLOR: "1" },
      lookupBinary: (p) => (p.endsWith("/brew") ? p : undefined),
      runCommand: runOpenFail,
      runInteractive: runBrewFail,
      prompter: prompterFail,
      snapshot: {
        detectedDevice: "personal",
        facts: {
          platform: "macos",
          "command.onPath": true,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup([], hFail.deps)).resolves.toBe(0);
    expect(runBrewFail).toHaveBeenCalledOnce();
    expect(runOpenFail).not.toHaveBeenCalled();
    expect(hFail.stdout.text()).toContain(EN["setup.app-offer.install-failed"]);
  });

  it("handles shadowed command without writing anything", async () => {
    const writeLink = vi.fn();
    const h = baseHarness({
      evaluateLink: () => ({
        decision: { result: "shadowed", dir: "/usr/local/bin", reason: "shadowed-by-file" },
        entries: [],
      }),
      writeLink,
      snapshot: {
        facts: {
          platform: "linux",
          "command.onPath": false,
          "command.shadowed": true,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup(["--yes"], h.deps)).resolves.toBe(1);
    expect(writeLink).not.toHaveBeenCalled();
    expect(h.stdout.text()).toContain(EN["setup.command.shadowed"]);
  });

  it("handles noSafeDirectory fallback, prints paste line, and only edits profile on interactive yes", async () => {
    const appendProfile = vi.fn(() => ({
      ok: true as const,
      status: "added" as const,
      path: "/tmp/fake-home/.bashrc",
    }));
    const writeFallbackLink = vi.fn(() => ({
      ok: true as const,
      outcome: "created" as const,
      path: "/tmp/fake-home/.local/bin/browxai",
    }));
    const hYes = baseHarness({
      evaluateLink: () => ({
        decision: {
          result: "noSafeDirectory",
          reason: "no-safe-directory",
          fallback: "/tmp/fake-home/.local/bin",
          exportLine: 'export PATH="$HOME/.local/bin:$PATH"',
        },
        entries: [],
      }),
      writeFallbackLink,
      appendProfile,
      snapshot: {
        facts: {
          platform: "linux",
          "command.onPath": false,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await runSetup(["--yes"], hYes.deps);
    expect(writeFallbackLink).toHaveBeenCalledOnce();
    expect(appendProfile).not.toHaveBeenCalled();
    expect(hYes.stdout.text()).toContain('export PATH="$HOME/.local/bin:$PATH"');
  });

  it("includes desktop permissions step only when native-desktop is enabled", async () => {
    const h = baseHarness({
      snapshot: {
        facts: {
          platform: "linux",
          "command.onPath": true,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human", "native-desktop"],
          "desktop.atspiReachable": false,
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup(["--yes"], h.deps)).resolves.toBe(1);
    expect(h.stdout.text()).toContain(EN["setup.permissions.title"]);
    expect(h.stdout.text()).toContain(EN["doctor.desktop.linux-atspi-off.body"]);
  });

  it("warns and continues if setup record write fails", async () => {
    const h = baseHarness({
      writeRecord: () => {
        throw new SetupRecordWriteError("untrusted-directory", "not trusted");
      },
    });
    await expect(runSetup(["--yes"], h.deps)).resolves.toBe(0);
    expect(h.stdout.text()).toContain(EN["setup.record.write-failed"]);
    expect(h.stdout.text()).toContain(EN["setup.done.all-set"]);
  });

  it("registers and starts macOS background service when continuing in CLI", async () => {
    const run = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
    const prompter = scriptedPrompter({
      choose: [
        { kind: "value", value: 0 }, // personal
        { kind: "value", value: 1 }, // Continue in CLI
      ],
      yesNo: [
        { kind: "value", value: true }, // start service
        { kind: "value", value: true }, // consent
      ],
    });
    const h = baseHarness({
      platform: "darwin",
      stdinIsTTY: true,
      prompter,
      runCommand: run,
      probeService: async () => ({
        registered: true,
        needsApproval: false,
        running: true,
        answering: true,
        launcher: "/Applications/Browxai.app/Contents/MacOS/Browxai",
      }),
      snapshot: {
        detectedDevice: "personal",
        appBundle: "/Applications/Browxai.app",
        appLauncher: "/Applications/Browxai.app/Contents/MacOS/Browxai",
        facts: {
          platform: "macos",
          "app.installed": true,
          "service.registered": false,
          "service.running": false,
          "service.answering": false,
          "command.onPath": true,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup([], h.deps)).resolves.toBe(0);
    expect(run).toHaveBeenCalledWith("/usr/bin/codesign", [
      "--verify",
      "--strict",
      `-R=${BROWXAI_CODESIGN_REQUIREMENT}`,
      "/Applications/Browxai.app",
    ]);
    expect(run).toHaveBeenCalledWith("/Applications/Browxai.app/Contents/MacOS/Browxai", [
      "login-item",
      "register",
    ]);
    expect(run).toHaveBeenCalledWith("/Applications/Browxai.app/Contents/MacOS/Browxai", [
      "login-item",
      "start",
    ]);
    expect(h.stdout.text()).toContain(EN["setup.service.started"]);
  });

  it("refuses to execute launcher in stepService when TOCTOU re-verification fails", async () => {
    const run = vi.fn((file: string) => {
      if (file === "/usr/bin/codesign") {
        return { status: 3, stdout: "", stderr: "requirement failed" };
      }
      return { status: 0, stdout: "", stderr: "" };
    });
    const prompter = scriptedPrompter({
      choose: [
        { kind: "value", value: 0 }, // personal
        { kind: "value", value: 1 }, // Continue in CLI
      ],
      yesNo: [
        { kind: "value", value: true }, // start service
        { kind: "value", value: true }, // consent
      ],
    });
    const launcher = "/Applications/Browxai.app/Contents/MacOS/Browxai";
    const h = baseHarness({
      platform: "darwin",
      stdinIsTTY: true,
      prompter,
      runCommand: run,
      snapshot: {
        detectedDevice: "personal",
        appBundle: "/Applications/Browxai.app",
        appLauncher: launcher,
        facts: {
          platform: "macos",
          "app.installed": true,
          "service.registered": false,
          "service.running": false,
          "service.answering": false,
          "command.onPath": true,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup([], h.deps)).resolves.toBe(1);
    expect(run).not.toHaveBeenCalledWith(launcher, expect.anything());
    expect(h.stdout.text()).toContain(EN["doctor.install.app-signature-invalid.body"]);
  });

  it("replaces an older browxai link after confirmation and prints hash -r hint", async () => {
    const writeLink = vi.fn(() => ({
      ok: true as const,
      outcome: "replaced" as const,
      path: "/tmp/fake-home/.local/bin/browxai",
    }));
    const prompter = scriptedPrompter({
      choose: [{ kind: "value", value: 1 }], // server
      yesNo: [
        { kind: "value", value: true }, // replace confirm
        { kind: "value", value: true }, // consent
      ],
    });
    const h = baseHarness({
      stdinIsTTY: true,
      prompter,
      evaluateLink: () => ({
        decision: {
          result: "replace",
          reason: "replace-browxai",
          dir: "/tmp/fake-home/.local/bin",
          oldTarget: "/old/browxai/dist/cli.js",
        },
        entries: [],
      }),
      writeLink,
      snapshot: {
        facts: {
          platform: "linux",
          "command.onPath": false,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await expect(runSetup([], h.deps)).resolves.toBe(0);
    expect(writeLink).toHaveBeenCalledOnce();
    expect(h.stdout.text()).toContain(EN["doctor.fix-run.hash-refresh"]);
  });

  it("appends PATH export line to shell profile on explicit interactive confirmation", async () => {
    const appendProfile = vi.fn(() => ({
      ok: true as const,
      status: "added" as const,
      path: "/tmp/fake-home/.bashrc",
    }));
    const prompter = scriptedPrompter({
      choose: [{ kind: "value", value: 1 }], // server
      yesNo: [
        { kind: "value", value: true }, // profile offer
        { kind: "value", value: true }, // consent
      ],
    });
    const h = baseHarness({
      stdinIsTTY: true,
      prompter,
      env: { SHELL: "/bin/bash", LANG: "en_US.UTF-8", NO_COLOR: "1", PATH: "/usr/bin" },
      evaluateLink: () => ({
        decision: {
          result: "noSafeDirectory",
          reason: "no-safe-directory",
          fallback: "/tmp/fake-home/.local/bin",
          exportLine: 'export PATH="$HOME/.local/bin:$PATH"',
        },
        entries: [],
      }),
      writeFallbackLink: () => ({
        ok: true as const,
        outcome: "created" as const,
        path: "/tmp/fake-home/.local/bin/browxai",
      }),
      appendProfile,
      snapshot: {
        facts: {
          platform: "linux",
          "command.onPath": false,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });
    await runSetup([], h.deps);
    expect(appendProfile).toHaveBeenCalledWith(
      "/tmp/fake-home/.bashrc",
      'export PATH="$HOME/.local/bin:$PATH"',
    );
    expect(h.stdout.text()).toContain(EN["setup.command.profile-added"]);
  });

  it("prints Claude Code command and respects --clients none", async () => {
    const h = baseHarness({
      clientSystem: fakeClientSystem(["claude-code"]),
    });
    await expect(runSetup(["--yes", "--clients", "claude-code"], h.deps)).resolves.toBe(0);
    expect(h.stdout.text()).toContain("claude mcp add-json browxai");

    const hNone = baseHarness({
      clientSystem: fakeClientSystem(["cursor"]),
    });
    const applyUser = vi.fn();
    await expect(
      runSetup(["--yes", "--clients", "none"], { ...hNone.deps, applyUser }),
    ).resolves.toBe(0);
    expect(applyUser).not.toHaveBeenCalled();
    expect(hNone.getRecord()?.skipped?.clients).toBeDefined();
  });

  it("prints the documented Linux installer hint and spawns zero processes on a temporary npx server run", async () => {
    const run = vi.fn(() => ({ status: 0, stdout: "", stderr: "" }));
    const runInteractive = vi.fn(() => ({ status: 0 }));
    const prompter = scriptedPrompter({
      choose: [{ kind: "value", value: 1 }], // server
      yesNo: [{ kind: "value", value: true }], // consent confirm yes
    });
    const h = baseHarness({
      stdinIsTTY: true,
      prompter,
      runCommand: run,
      runInteractive,
      snapshot: {
        detectedDevice: "server",
        distCli: "/tmp/.npm/_npx/abc123/node_modules/browxai/dist/cli.js",
        facts: {
          platform: "linux",
          "command.onPath": true,
          "browser.available": true,
          "clients.connected": [],
          "capabilities.effective": ["read", "navigation", "action", "human"],
          "consent.recordedVersion": null,
          "consent.currentVersion": 1,
        },
      },
    });

    await expect(runSetup([], h.deps)).resolves.toBe(0);
    expect(run).not.toHaveBeenCalled();
    expect(runInteractive).not.toHaveBeenCalled();
    expect(h.stdout.text()).toContain("install.sh");
    expect(h.stdout.text()).toContain("https://browxai.com/getting-started/");
  });

  it("prints ASCII banner in tty mode and never in plain mode", async () => {
    const ttyOut = bufferStream(true);
    const hTty = baseHarness({ stdout: ttyOut, stdinIsTTY: true });
    await expect(runSetup(["--yes"], hTty.deps)).resolves.toBe(0);
    expect(ttyOut.text()).toContain("browxai 0.28.1");
    expect(ttyOut.text()).toContain(EN["ui.banner.tagline"]);

    const plainOut = bufferStream(false);
    const hPlain = baseHarness({ stdout: plainOut, stdinIsTTY: false });
    await expect(runSetup(["--yes"], hPlain.deps)).resolves.toBe(0);
    expect(plainOut.text()).not.toContain(EN["ui.banner.tagline"]);
  });
});

describe("runSetup: real setup-record filesystem persistence & resume", () => {
  it("creates zero directories on live --json dry-run even when target workspace does not exist", async () => {
    const root = makeTempDir();
    const missingWs = join(root, "does-not-exist", "nested-ws");
    const missingCfg = join(root, "does-not-exist-cfg");
    const env: NodeJS.ProcessEnv = {
      BROWX_WORKSPACE: missingWs,
      XDG_CONFIG_HOME: missingCfg,
      HOME: root,
      LANG: "en_US.UTF-8",
      NO_COLOR: "1",
      PATH: "/usr/bin",
    };

    const probed = probeWorkspaceReadOnly(env, root);
    expect(probed).toEqual({ root: missingWs, writable: true });
    expect(existsSync(missingWs)).toBe(false);
    expect(existsSync(join(root, "does-not-exist"))).toBe(false);

    const out = bufferStream(false);
    const err = bufferStream(false);
    await expect(
      runSetup(["--json"], {
        platform: "linux",
        env,
        home: root,
        version: "0.28.1",
        stdinIsTTY: false,
        stderrIsTTY: false,
        stdout: out,
        stderr: err,
        clientSystem: fakeClientSystem(),
        evaluateLink: () => alreadyLinkedOutcome(),
        runCommand: vi.fn(() => ({ status: 0, stdout: "", stderr: "" })),
        lookupBinary: () => undefined,
      }),
    ).resolves.toBe(0);

    expect(existsSync(missingWs)).toBe(false);
    expect(existsSync(join(root, "does-not-exist"))).toBe(false);
    expect(existsSync(missingCfg)).toBe(false);
    const events = out
      .text()
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { event: string });
    expect(events.some((e) => e.event === "step")).toBe(true);
  });

  it("writes a 0600 setup record in XDG_CONFIG_HOME and resumes from it cleanly", async () => {
    const root = makeTempDir();
    const env = {
      XDG_CONFIG_HOME: root,
      HOME: root,
      LANG: "en_US.UTF-8",
      NO_COLOR: "1",
      PATH: "/usr/local/bin:/usr/bin",
    };
    const common: SetupDeps = {
      platform: "linux",
      env,
      home: root,
      version: "0.28.1",
      stdinIsTTY: false,
      stderrIsTTY: false,
      clientSystem: fakeClientSystem(),
      evaluateLink: () => alreadyLinkedOutcome(),
      runSmokeCheck: async () => ({ ok: true, message: "✓ first snapshot in 15 ms" }),
      now: () => new Date("2026-12-08T12:00:00Z"),
    };

    const out1 = bufferStream(false);
    await expect(
      runSetup(["--yes", "--device", "server", "--lang", "en"], {
        ...common,
        stdout: out1,
        stderr: bufferStream(false),
        snapshot: {
          detectedDevice: "server",
          facts: {
            platform: "linux",
            "command.onPath": true,
            "browser.available": false,
            "clients.connected": [],
            "capabilities.effective": ["read", "navigation", "action", "human"],
            "consent.recordedVersion": null,
            "consent.currentVersion": 1,
          },
        },
      }),
    ).resolves.toBe(1);

    const recPath = setupRecordPath({ platform: "linux", env, home: root });
    expect(statSync(recPath).mode & 0o777).toBe(0o600);
    const firstRead = readSetupRecord(recPath);
    expect(firstRead.state).toBe("ok");
    if (firstRead.state === "ok") {
      expect(firstRead.record.deviceKind?.value).toBe("server");
      expect(firstRead.record.completedOnce).toBeUndefined();
      expect(firstRead.record.drafts?.cli?.step).toBe("browser");
    }

    // Second run: browser is now available; resumes and completes!
    const out2 = bufferStream(false);
    await expect(
      runSetup(["--yes"], {
        ...common,
        stdout: out2,
        stderr: bufferStream(false),
        snapshot: {
          detectedDevice: "server",
          facts: {
            platform: "linux",
            "command.onPath": true,
            "browser.available": true,
            "clients.connected": [],
            "capabilities.effective": ["read", "navigation", "action", "human"],
            "consent.recordedVersion": 1,
            "consent.currentVersion": 1,
          },
        },
      }),
    ).resolves.toBe(0);

    const secondRead = readSetupRecord(recPath);
    expect(secondRead.state).toBe("ok");
    if (secondRead.state === "ok") {
      expect(secondRead.record.completedOnce?.by).toBe("cli");
      expect(secondRead.record.drafts).toBeUndefined();
    }
  });
});
