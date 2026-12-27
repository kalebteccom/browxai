// android-app `fill` replaces the value: the real `AndroidDevice` over a faked
// adb, so the assertions are on the argv that would reach the device.

import { describe, expect, it } from "vitest";
import { AndroidDevice } from "../engine/adapters/android-app/device.js";
import { RefRegistry } from "./refs.js";
import { ACTION_MAX_AGE_MS, NativeScreen } from "./native-screen.js";
import { NativeElementSubstrate } from "./element-substrate-android-app.js";
import { NativeActionSubstrate } from "./action-substrate-android-app.js";
import { ANDROID_CLEAR_MAX_CHARS } from "./android-fill.js";

interface Field {
  id?: string;
  className?: string;
  text?: string;
  focused?: boolean;
  enabled?: boolean;
  top?: number;
  width?: number;
  hint?: string;
}

function node(f: Field): string {
  const top = f.top ?? 200;
  return (
    `<node index="0" class="${f.className ?? "android.widget.EditText"}" ` +
    `resource-id="com.acme.app:id/${f.id ?? "name"}" text="${f.text ?? ""}" ` +
    `focused="${f.focused ?? false}" enabled="${f.enabled ?? true}" hint="${f.hint ?? ""}" ` +
    `bounds="[100,${top}][${100 + (f.width ?? 200)},${top + 80}]" />`
  );
}

const screenOf = (...fields: Field[]): string =>
  `<hierarchy rotation='0'>${fields.map(node).join("")}</hierarchy>`;

const dumpWith = (text: string, focused = true): string => screenOf({ text, focused });

/** `after` is what the screen shows once the tap is sent, and `cleared` once
 *  the delete keys are. */
function rig(before: string, failOn?: string, after = before, cleared = after) {
  const calls: string[] = [];
  const dump = (): string => {
    if (calls.some((c) => c.startsWith("input keyevent"))) return cleared;
    return calls.length ? after : before;
  };
  const device = new AndroidDevice("emulator-5554", {
    text: async (args) => {
      const command = args.slice(3).join(" ");
      if (failOn && command.startsWith(failOn)) throw new Error("adb-failed: refused");
      calls.push(command);
      return "";
    },
    binary: async () => Buffer.from(dump(), "utf8"),
  });
  const screen = new NativeScreen({ dump: async () => dump() });
  const refs = new RefRegistry();
  const roots = async () =>
    (await screen.read(refs, { maxAgeMs: ACTION_MAX_AGE_MS, prune: false })).roots;
  const sub = new NativeActionSubstrate(
    device,
    new NativeElementSubstrate(screen, refs),
    "android-app",
    {
      read: async () =>
        (await screen.read(refs, { maxAgeMs: ACTION_MAX_AGE_MS, prune: false })).root,
      peek: () => screen.peek()?.root,
      peekRoots: () => screen.peek()?.roots,
      readRoots: roots,
    },
  );
  return { calls, sub, device };
}

const keys = (command: string, code: string): number => command.split(`'${code}'`).length - 1;

const TARGETS = [
  ["element", { selector: "~name" }],
  ["coords", { coords: { x: 200, y: 240 } }],
] as const;

describe.each(TARGETS)("android-app fill by %s", (_name, target) => {
  it("deletes the old value on both sides of the cursor before typing", async () => {
    const { calls, sub } = rig(dumpWith("alice"));
    const result = await sub.fill({ target, value: "bob" });
    expect(result.ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[0]).toBe("input tap 200 240");
    expect(keys(calls[1]!, "KEYCODE_DEL")).toBe(5);
    expect(keys(calls[1]!, "KEYCODE_FORWARD_DEL")).toBe(5);
    expect(calls[2]).toBe("input text 'bob'");
  });

  it("sends no keys for an empty field", async () => {
    const { calls, sub } = rig(dumpWith(""));
    await sub.fill({ target, value: "bob" });
    expect(calls).toEqual(["input tap 200 240", "input text 'bob'"]);
  });

  it("clears the field for an empty value", async () => {
    const { calls, sub } = rig(dumpWith("alice"));
    const result = await sub.fill({ target, value: "" });
    expect(result.ok).toBe(true);
    expect(calls.map((c) => c.split(" ")[1])).toEqual(["tap", "keyevent"]);
  });

  it.each([
    ["before the tap", 1, []],
    ["before the delete keys", 2, ["input tap 200 240"]],
  ])("stops %s when the inputs are not available", async (_when, failAt, sent) => {
    const { calls, sub, device } = rig(dumpWith("alice"));
    const asked: number[] = [];
    Object.assign(device, {
      assertInputCapacity: (count: number) => {
        if (asked.push(count) === failAt) throw new Error("android-device-rate-limit: cap");
      },
    });
    const result = await sub.fill({ target, value: "bob" });
    expect(result.ok).toBe(false);
    expect(asked).toEqual([2, 2].slice(0, failAt));
    expect(calls).toEqual(sent);
  });

  it("asks for no more than the tap and one input on an empty field", async () => {
    const { sub, device } = rig(dumpWith(""));
    const asked: number[] = [];
    Object.assign(device, { assertInputCapacity: (count: number) => void asked.push(count) });
    await sub.fill({ target, value: "bob" });
    expect(asked).toEqual([2]);
  });

  it("types nothing when the delete keys fail", async () => {
    const { calls, sub } = rig(dumpWith("alice"), "input keyevent");
    const result = await sub.fill({ target, value: "bob" });
    expect(result.ok).toBe(false);
    expect(calls).toEqual(["input tap 200 240"]);
  });

  it("types nothing into a field too long to delete", async () => {
    const { calls, sub } = rig(dumpWith("x".repeat(ANDROID_CLEAR_MAX_CHARS + 1)));
    const result = await sub.fill({ target, value: "bob" });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^android-fill-field-too-long:/);
    expect(calls).toEqual(["input tap 200 240"]);
  });

  it.each([
    ["a label", { className: "android.widget.TextView" }],
    ["a disabled field", { enabled: false }],
  ])("leaves the focused field alone when the tap hits %s", async (_hit, hit) => {
    const other = { id: "other", text: "keep me", focused: true, top: 400 };
    const { calls, sub } = rig(screenOf(hit, other));
    const result = await sub.fill({ target, value: "bob" });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^android-fill-wrong-field:/);
    expect(calls).toEqual(["input tap 200 240"]);
  });

  it("leaves a field alone that a tap elsewhere on the same screen focused", async () => {
    const label = { className: "android.widget.TextView" };
    const other = { id: "other", text: "keep me", top: 400 };
    const before = screenOf(label, other);
    const after = screenOf(label, { ...other, focused: true });
    const { calls, sub } = rig(before, undefined, after);
    const result = await sub.fill({ target, value: "bob" });
    expect(result.error).toMatch(/^android-fill-wrong-field:/);
    expect(calls).toEqual(["input tap 200 240"]);
  });

  it("clears the field of a screen the tap opened", async () => {
    const before = screenOf(
      { className: "android.widget.TextView" },
      { id: "other", focused: true, top: 400 },
    );
    const after = screenOf({ id: "search", text: "old", focused: true, top: 40 });
    const { calls, sub } = rig(before, undefined, after);
    const result = await sub.fill({ target, value: "bob" });
    expect(result.ok).toBe(true);
    expect(calls.at(-1)).toBe("input text 'bob'");
  });

  it("still clears a field the keyboard moved away from the tap point", async () => {
    const after = screenOf({ text: "alice", focused: true, top: 40 });
    const { calls, sub } = rig(dumpWith("alice", false), undefined, after);
    const result = await sub.fill({ target, value: "bob" });
    expect(result.ok).toBe(true);
    expect(keys(calls[1]!, "KEYCODE_DEL")).toBe(5);
    expect(calls[2]).toBe("input text 'bob'");
  });

  it("types nothing when the delete keys move focus to another box", async () => {
    const boxes = (focused: "first" | "name"): string =>
      screenOf(
        { id: "first", focused: focused === "first", top: 40 },
        { text: "Digit", focused: focused === "name" },
      );
    const { calls, sub } = rig(boxes("name"), undefined, boxes("name"), boxes("first"));
    const result = await sub.fill({ target, value: "7" });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^android-fill-field-changed:.*may already be deleted/);
    expect(calls.map((c) => c.split(" ")[1])).toEqual(["tap", "keyevent"]);
  });

  const hinted = screenOf({ text: "Name", hint: "Name", focused: true });

  it("sends no keys when the text is the field's hint, and warns", async () => {
    const { calls, sub } = rig(hinted);
    const result = await sub.fill({ target, value: "bob" });
    expect(result.warnings.join(" ")).toMatch(/matches its hint/);
    expect(calls).toEqual(["input tap 200 240", "input text 'bob'"]);
  });

  it("does not report an empty value as done when the text is the hint", async () => {
    const { calls, sub } = rig(hinted);
    const result = await sub.fill({ target, value: "" });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^android-fill-field-unconfirmed:/);
    expect(calls).toEqual(["input tap 200 240"]);
  });

  it("says the re-read failed, apart from moved focus", async () => {
    const full = dumpWith("alice");
    const { calls, sub } = rig(full, undefined, full, "");
    const result = await sub.fill({ target, value: "bob" });
    expect(result.error).toMatch(/^android-fill-reread-failed:.*may already be deleted/);
    expect(calls.map((c) => c.split(" ")[1])).toEqual(["tap", "keyevent"]);
  });

  it("types with a warning when no focused field is reported", async () => {
    const { calls, sub } = rig(dumpWith("alice", false));
    const result = await sub.fill({ target, value: "bob" });
    expect(result.ok).toBe(true);
    expect(result.warnings.join(" ")).toMatch(/old value may remain/);
    expect(calls).toEqual(["input tap 200 240", "input text 'bob'"]);
  });

  it("refuses an empty value when no focused field is reported", async () => {
    const { sub } = rig(dumpWith("alice", false));
    const result = await sub.fill({ target, value: "" });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^android-fill-field-unreadable:/);
  });
});

describe("a field whose position among its peers shifted", () => {
  const row = (f: Field): Field => ({ id: "row", ...f });
  const fillRow = async (above: Field) => {
    const before = screenOf(row({ ...above, top: 40 }), row({ text: "old" }));
    const after = screenOf(row({ text: "old", focused: true, top: 60 }));
    const { calls, sub } = rig(before, undefined, after);
    const result = await sub.fill({ target: { coords: { x: 200, y: 240 } }, value: "new" });
    return { calls, result };
  };

  it("is matched by its x, width and height when no peer shares them", async () => {
    const { calls, result } = await fillRow({ width: 150 });
    expect(result.ok).toBe(true);
    expect(calls.at(-1)).toBe("input text 'new'");
  });

  it("stays refused among identical rows", async () => {
    const { calls, result } = await fillRow({});
    expect(result.error).toMatch(/^android-fill-wrong-field:/);
    expect(calls).toEqual(["input tap 200 240"]);
  });
});

it("splits a long clear into bounded `input keyevent` calls", async () => {
  const { calls, sub } = rig(dumpWith("x".repeat(120)));
  await sub.fill({ target: { selector: "~name" }, value: "y" });
  const batches = calls.filter((c) => c.startsWith("input keyevent"));
  expect(batches.map((c) => c.split(" ").length - 2)).toEqual([100, 100, 40]);
});
