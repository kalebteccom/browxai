import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EN } from "../i18n/catalog-en.js";
import { ES } from "../i18n/catalog-es.js";
import {
  actOnChoice,
  completedOnceFrom,
  keyChoice,
  menuDefault,
  readKey,
  runMenu,
  type KeyInput,
  type MenuDeps,
} from "./menu.js";
import { resetStdoutLockForTests } from "./ui/stdio-guard.js";

/** A terminal stdin stand-in that hands out the keys it was given, one per read. */
function fakeStdin(keys: string[]): KeyInput & { raw: boolean[]; paused: boolean } {
  const emitter = new EventEmitter();
  const state = { raw: [] as boolean[], paused: true };
  return Object.assign(state, {
    isTTY: true,
    setRawMode: (mode: boolean) => state.raw.push(mode),
    on: (event: string, l: (...a: any[]) => void) => emitter.on(event, l),
    removeListener: (event: string, l: (...a: any[]) => void) => emitter.removeListener(event, l),
    resume: () => {
      state.paused = false;
      const key = keys.shift();
      queueMicrotask(() =>
        key === undefined ? emitter.emit("end") : emitter.emit("data", Buffer.from(key)),
      );
    },
    pause: () => {
      state.paused = true;
    },
  });
}

function fakeStdout(): MenuDeps["stdout"] & { text: () => string } {
  const chunks: string[] = [];
  return {
    isTTY: true,
    columns: 80,
    write: (c: string) => chunks.push(c),
    text: () => chunks.join(""),
  };
}

const ENV = { LANG: "en_US.UTF-8", TERM: "xterm-256color", NO_COLOR: "1" };

function deps(keys: string[], over: Partial<MenuDeps> = {}) {
  const stdout = fakeStdout();
  const stdin = fakeStdin(keys);
  return {
    stdout,
    stdin,
    menu: {
      stdin,
      stdout,
      env: ENV,
      lang: "en" as const,
      version: "9.9.9",
      completedOnce: false,
      ...over,
    },
  };
}

afterEach(() => resetStdoutLockForTests());

describe("menuDefault", () => {
  it("is setup until setup completed once, then the check, while setup exists", () => {
    expect(menuDefault(false)).toBe("setup");
    expect(menuDefault(true)).toBe("check");
  });

  it("is the check when setup is explicitly unavailable", () => {
    expect(menuDefault(false, false)).toBe("check");
    expect(menuDefault(true, false)).toBe("check");
  });
});

describe("keyChoice", () => {
  it("maps the numbers to the four actions", () => {
    expect(["1", "2", "3", "4"].map((k) => keyChoice(k, "check"))).toEqual([
      "setup",
      "check",
      "serve",
      "help",
    ]);
  });

  it("takes the default on Enter in every spelling", () => {
    for (const k of ["\r", "\n", "\r\n"]) expect(keyChoice(k, "serve")).toBe("serve");
  });

  it("quits on q, Q, Escape, Ctrl+C and Ctrl+D", () => {
    for (const k of ["q", "Q", "\u001b", "\u0003", "\u0004"])
      expect(keyChoice(k, "check")).toBe("quit");
  });

  it("ignores any other key, an arrow key included", () => {
    for (const k of ["x", "5", "0", " ", "\u001b[A", "12"])
      expect(keyChoice(k, "check")).toBeUndefined();
  });
});

describe("readKey", () => {
  it("reads one key in raw mode, then restores the terminal and pauses", async () => {
    const stdin = fakeStdin(["2"]);
    await expect(readKey(stdin)).resolves.toBe("2");
    expect(stdin.raw).toEqual([true, false]);
    expect(stdin.paused).toBe(true);
  });

  it("reads the end of input as Ctrl+D", async () => {
    await expect(readKey(fakeStdin([]))).resolves.toBe("\u0004");
  });
});

describe("runMenu", () => {
  it("prints the banner, the five rows and the default, then returns the key's action", async () => {
    const d = deps(["3"]);
    await expect(runMenu(d.menu)).resolves.toBe("serve");
    const text = d.stdout.text();
    expect(text).toContain("browxai 9.9.9");
    for (const key of ["menu.setup", "menu.check", "menu.serve", "menu.help", "menu.quit"] as const)
      expect(text).toContain(EN[key]);
    expect(text).toContain(`Enter picks ${EN["menu.setup"]}.`);
  });

  it("skips keys it does not know and waits for one it does", async () => {
    const d = deps(["x", "\u001b[B", "4"]);
    await expect(runMenu(d.menu)).resolves.toBe("help");
  });

  it("returns quit on Ctrl+C, Escape and q and prints nothing after the menu", async () => {
    for (const key of ["\u0003", "\u001b", "q"]) {
      const d = deps([key]);
      const choice = await runMenu(d.menu);
      const text = d.stdout.text();
      expect(choice).toBe("quit");
      const outcome = await actOnChoice(choice, d.menu, {
        doctor: () => Promise.reject(new Error("not called")),
        help: () => {
          throw new Error("not called");
        },
      });
      expect(outcome).toEqual({ exit: 0 });
      expect(d.stdout.text()).toBe(text);
    }
  });

  it("speaks Spanish when asked", async () => {
    const d = deps(["\r"], { lang: "es" });
    await expect(runMenu(d.menu)).resolves.toBe("setup");
    expect(d.stdout.text()).toContain(ES["menu.setup"]);
    expect(d.stdout.text()).toContain(ES["menu.choose"].replace("{default}", ES["menu.setup"]));
  });
});

describe("actOnChoice", () => {
  const actions = () => ({
    setup: vi.fn(async () => 0),
    doctor: vi.fn(async () => 1),
    help: vi.fn(),
  });

  it("runs setup and passes its exit code on", async () => {
    const a = actions();
    a.setup.mockResolvedValueOnce(2);
    await expect(actOnChoice("setup", deps([]).menu, a)).resolves.toEqual({ exit: 2 });
    expect(a.setup).toHaveBeenCalledOnce();
  });

  it("runs the doctor and passes its exit code on", async () => {
    const a = actions();
    await expect(actOnChoice("check", deps([]).menu, a)).resolves.toEqual({ exit: 1 });
    expect(a.doctor).toHaveBeenCalledOnce();
  });

  it("prints the help and exits 0", async () => {
    const a = actions();
    await expect(actOnChoice("help", deps([]).menu, a)).resolves.toEqual({ exit: 0 });
    expect(a.help).toHaveBeenCalledOnce();
  });

  it("hands the server start back to the caller", async () => {
    await expect(actOnChoice("serve", deps([]).menu, actions())).resolves.toEqual({ serve: true });
  });

  it("falls back to the unavailable message when no setup handler is passed", async () => {
    const d = deps([]);
    const a = { doctor: vi.fn(async () => 1), help: vi.fn() };
    await expect(actOnChoice("setup", d.menu, a)).resolves.toEqual({ exit: 0 });
    expect(d.stdout.text().replace(/\s+/g, " ").trim()).toBe(EN["menu.setup-unavailable"]);
    expect(EN["menu.setup-unavailable"]).toContain("browxai doctor");
    expect(a.doctor).not.toHaveBeenCalled();
  });
});

describe("completedOnceFrom", () => {
  it("is true only for a valid record with completedOnce", () => {
    const at = "2026-12-06T10:07:30Z";
    expect(
      completedOnceFrom(() => ({
        state: "ok",
        record: { version: 1, completedOnce: { by: "app", at } },
      })),
    ).toBe(true);
    expect(completedOnceFrom(() => ({ state: "ok", record: { version: 1 } }))).toBe(false);
    expect(completedOnceFrom(() => ({ state: "absent" }))).toBe(false);
    expect(completedOnceFrom(() => ({ state: "ignored", reason: "malformed", detail: "x" }))).toBe(
      false,
    );
    expect(
      completedOnceFrom(() => {
        throw new Error("EACCES");
      }),
    ).toBe(false);
  });
});
