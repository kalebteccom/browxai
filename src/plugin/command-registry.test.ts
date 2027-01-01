import { describe, expect, it } from "vitest";
import { pluginCommandFor, registerPluginCommand } from "./command-registry.js";

describe("command-registry", () => {
  it("registers and resolves a new command handler", () => {
    const handler = () => 0;
    registerPluginCommand("reg-test-ok", handler);
    expect(pluginCommandFor("reg-test-ok")).toBe(handler);
  });

  it.each(["", "   ", " lead", "trail ", "help", "--help", "-h"])(
    "rejects invalid or reserved command name %j",
    (name) => {
      expect(() => registerPluginCommand(name, () => 0)).toThrow();
    },
  );

  it("rejects duplicate registration to enforce the add-only contract", () => {
    registerPluginCommand("reg-test-dup", () => 0);
    expect(() => registerPluginCommand("reg-test-dup", () => 1)).toThrow(/already registered/);
  });
});
