import { describe, expect, it } from "vitest";
import { linuxTarballInstall, linuxTarballRuntimeMessage } from "./linux-tarball.js";

const INSTALL = "/home/ana/.local/share/browxai";
const CLI = `${INSTALL}/versions/0.28.0/app/dist/cli.js`;
const marked = (p: string): boolean => p === `${INSTALL}/.browxai-managed`;

describe("linuxTarballInstall", () => {
  it("finds the install from the real path of cli.js", () => {
    expect(linuxTarballInstall({ env: {}, selfCli: CLI, exists: marked })).toEqual({
      installDir: INSTALL,
      versionDir: "0.28.0",
    });
  });

  it("needs the installer's marker next to versions/", () => {
    expect(linuxTarballInstall({ env: {}, selfCli: CLI, exists: () => false })).toBeUndefined();
  });

  it("finds the install from the wrapper's variables", () => {
    const env = { BROWX_INSTALL_KIND: "linux-tarball", BROWX_INSTALL_DIR: INSTALL };
    expect(linuxTarballInstall({ env, selfCli: "/x/cli.js", exists: marked })).toEqual({
      installDir: INSTALL,
      versionDir: undefined,
    });
  });

  it("ignores the variables on another kind, a relative dir or a missing marker", () => {
    const base = { BROWX_INSTALL_KIND: "linux-tarball", BROWX_INSTALL_DIR: INSTALL };
    const at = (env: NodeJS.ProcessEnv, exists = marked) =>
      linuxTarballInstall({ env, selfCli: "/x/cli.js", exists });
    expect(at({ ...base, BROWX_INSTALL_KIND: "other" })).toBeUndefined();
    expect(at({ ...base, BROWX_INSTALL_DIR: "relative/browxai" }, () => true)).toBeUndefined();
    expect(at(base, () => false)).toBeUndefined();
  });

  it("does not take an npm package that inherited the variables for a tarball", () => {
    const env = { BROWX_INSTALL_KIND: "linux-tarball", BROWX_INSTALL_DIR: INSTALL };
    const selfCli = "/usr/lib/node_modules/browxai/dist/cli.js";
    expect(linuxTarballInstall({ env, selfCli, exists: marked })).toBeUndefined();
  });
});

describe("linuxTarballRuntimeMessage", () => {
  it("names the install, the installer and the escape hatch on one line", () => {
    const text = linuxTarballRuntimeMessage({ installDir: INSTALL, versionDir: "0.28.0" });
    expect(text).toMatch(/^browxai runtime: this copy is a Linux release tarball install/);
    expect(text).toContain(INSTALL);
    expect(text).toContain("re-running install.sh");
    expect(text).toContain("BROWX_RUNTIME_NODE");
    expect(text.trimEnd().split("\n")).toHaveLength(1);
  });
});
