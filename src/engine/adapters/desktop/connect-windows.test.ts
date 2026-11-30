import { describe, expect, it } from "vitest";
import {
  connectWindowsHelper,
  validateWindowsPipePath,
  windowsHelperPipePath,
  windowsPipeNameForUser,
} from "./connect-windows.js";
import { DESKTOP_CODES, DESKTOP_EXTRA_CODES } from "./desktop-errors.js";
import { defaultDesktop, fakeHelper } from "./__fixtures__/fake-helper.js";

describe("connect-windows", () => {
  it("derives safe Windows named pipe paths and validates traversal", () => {
    expect(windowsPipeNameForUser("Alice.Dev")).toBe("\\\\.\\pipe\\browxai-desktop-alice.dev");
    expect(windowsPipeNameForUser("CORP\\Bob")).toBe("\\\\.\\pipe\\browxai-desktop-corp_bob");
    expect(() => windowsPipeNameForUser("")).toThrow(/^windows-app-pipe-error: /);
    expect(() => windowsPipeNameForUser("...")).toThrow(/^windows-app-pipe-error: /);

    expect(() => validateWindowsPipePath("\\\\server\\pipe\\browxai-desktop-x")).toThrow(
      /^windows-app-pipe-error: /,
    );
    expect(() => validateWindowsPipePath("\\\\.\\pipe\\a\\b")).toThrow(/^windows-app-pipe-error: /);
    expect(() => validateWindowsPipePath("\\\\.\\pipe\\..")).toThrow(/^windows-app-pipe-error: /);
  });

  it("honours BROWX_DESKTOP_HELPER_PIPE override and falls back to USERNAME", () => {
    expect(windowsHelperPipePath({ BROWX_DESKTOP_HELPER_PIPE: "\\\\.\\pipe\\browxai-test" })).toBe(
      "\\\\.\\pipe\\browxai-test",
    );
    expect(windowsHelperPipePath({ USERNAME: "Tester" })).toBe(
      "\\\\.\\pipe\\browxai-desktop-tester",
    );
  });

  it("connects over an injected fake pipe and exchanges hello / refusal codes", async () => {
    const desk = defaultDesktop();
    desk.hello.platform = "windows";
    desk.hello.osVersion = "10.0.22631";
    const { helper, transport } = fakeHelper(desk);
    helper.refuse("pointer", DESKTOP_EXTRA_CODES.inputNotBuilt, "read-only Windows helper");
    helper.refuse("captureWindow", DESKTOP_EXTRA_CODES.captureNotBuilt, "capture lands later");
    helper.refuse("windows", DESKTOP_CODES.windowsElevatedTarget, "target runs elevated");

    const seenPipes: string[] = [];
    const driver = await connectWindowsHelper({
      pipePath: "\\\\.\\pipe\\browxai-desktop-tester",
      connectPipe: async (pipePath) => {
        seenPipes.push(pipePath);
        return transport;
      },
    });
    try {
      expect(seenPipes).toEqual(["\\\\.\\pipe\\browxai-desktop-tester"]);
      const hello = await driver.hello();
      expect(hello.platform).toBe("windows");
      expect(hello.osVersion).toBe("10.0.22631");
      await expect(
        driver.pointer(
          { pid: 100, windowId: "9001" },
          { kind: "click", at: { x: 1, y: 1 }, button: "left" },
        ),
      ).rejects.toThrow(/^desktop-input-not-built: /);
      await expect(driver.captureWindow("9001")).rejects.toThrow(/^desktop-capture-not-built: /);
      await expect(driver.windows(100)).rejects.toThrow(/^windows-app-elevated-target: /);
    } finally {
      await driver.close();
    }
  });

  it("refuses with windows-app-helper-missing when the pipe cannot be reached", async () => {
    await expect(
      connectWindowsHelper({
        pipePath: "\\\\.\\pipe\\browxai-desktop-missing",
        connectPipe: async () => {
          const err = new Error("ENOENT") as NodeJS.ErrnoException;
          err.code = "ENOENT";
          throw err;
        },
      }),
    ).rejects.toThrow(/^windows-app-helper-missing: /);
  });
});
