import { describe, expect, it } from "vitest";
import { DesktopHelperClient } from "../engine/adapters/desktop/desktop-client.js";
import { defaultDesktop, fakeHelper } from "../engine/adapters/desktop/__fixtures__/fake-helper.js";
import { runDesktop } from "./desktop.js";

describe("browxai desktop permissions", () => {
  it("returns 2 on invalid arguments", async () => {
    let err = "";
    const code = await runDesktop(["unknown"], { stderr: (s) => (err += s) });
    expect(code).toBe(2);
    expect(err).toContain("usage: browxai desktop <permissions|helper>");
  });

  it("dispatches desktop helper status --json through runDesktop", async () => {
    let out = "";
    const code = await runDesktop(["helper", "status", "--json"], {
      stdout: (s) => (out += s),
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(out) as { source: string; digestState: string };
    expect(["override", "installed", "missing"]).toContain(parsed.source);
  });

  it("reports not-applicable off macOS", async () => {
    let out = "";
    const code = await runDesktop(["permissions", "--json"], {
      platform: "linux",
      stdout: (s) => (out += s),
    });
    expect(code).toBe(0);
    expect(JSON.parse(out)).toMatchObject({
      ok: true,
      platform: "linux",
      permissions: { accessibility: "not-applicable", screenRecording: "not-applicable" },
    });
  });

  it("calls requestPermissions on macOS and exits 0 when both grants are present", async () => {
    const desk = defaultDesktop();
    desk.hello.platform = "macos";
    desk.hello.permissions = { accessibility: true, screenRecording: true };
    const { helper, transport } = fakeHelper(desk);

    let out = "";
    const code = await runDesktop(["permissions"], {
      platform: "darwin",
      connect: async () => new DesktopHelperClient(transport),
      stdout: (s) => (out += s),
    });
    expect(code).toBe(0);
    expect(helper.methods()).toEqual(["hello", "requestPermissions", "close"]);
    expect(out).toContain("Accessibility: granted");
    expect(out).toContain("Screen Recording: granted");
  });

  it("exits 1 and prints System Settings guidance when a grant is missing", async () => {
    const desk = defaultDesktop();
    desk.hello.platform = "macos";
    desk.hello.permissions = { accessibility: true, screenRecording: false };
    const { transport } = fakeHelper(desk);

    let out = "";
    const code = await runDesktop(["permissions", "--json"], {
      platform: "darwin",
      connect: async () => new DesktopHelperClient(transport),
      stdout: (s) => (out += s),
    });
    expect(code).toBe(1);
    expect(JSON.parse(out)).toMatchObject({
      ok: false,
      permissions: { accessibility: true, screenRecording: false },
    });
  });
});
