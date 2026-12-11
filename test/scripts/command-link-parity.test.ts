// Keeps the installer's link-target check and the TypeScript one in step (RFC
// 0026, slice N3): `is_browxai_link_target` in scripts/install.sh and
// `isBrowxaiLinkTarget` in src/setup/command-link.ts. It extracts the shell
// function from the real installer, runs it in `sh` over a table of link targets
// and compares each answer with the TypeScript one.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isBrowxaiLinkTarget, linuxTarballInstallDirs } from "../../src/setup/command-link.js";
import { REPO } from "./_linux-artifact-fixture.js";

const installer = readFileSync(join(REPO, "scripts/install.sh"), "utf8");
const INSTALL_DIR = "/home/ana/.local/share/browxai";

/** The text of one function of the installer. */
function shellFunction(name = "is_browxai_link_target"): string {
  const start = installer.indexOf(`${name}() {\n`);
  if (start < 0) throw new Error(`${name} is missing from scripts/install.sh`);
  const end = installer.indexOf("\n}\n", start);
  return installer.slice(start, end + 3);
}

const TARGETS = [
  // Shared with the npm, runtime and app installs.
  "/Applications/Browxai.app/Contents/Resources/bin/browxai",
  "/Users/ana/.browxai-runtime/bin/browxai",
  "/usr/local/lib/node_modules/browxai/dist/cli.js",
  // The Linux tarball under INSTALL_DIR.
  `${INSTALL_DIR}/bin/browxai`,
  `${INSTALL_DIR}/current/bin/browxai`,
  `${INSTALL_DIR}/versions/0.28.0/bin/browxai`,
  `${INSTALL_DIR}/versions/0.28.0.4242/bin/browxai`,
  `${INSTALL_DIR}/versions//bin/browxai`,
  // Dot segments: the shape matches, the target is not ours.
  `${INSTALL_DIR}/versions/../../../../usr/local/bin/browxai`,
  `${INSTALL_DIR}/versions/0.28.0/../../../../../usr/local/bin/browxai`,
  `${INSTALL_DIR}/bin/../bin/browxai`,
  `${INSTALL_DIR}/./bin/browxai`,
  `${INSTALL_DIR}/current/./bin/browxai`,
  `${INSTALL_DIR}/versions/0.28.0/bin/browxai/..`,
  `${INSTALL_DIR}/versions/0.28.0/bin/browxai/.`,
  "/Applications/../Applications/Browxai.app/Contents/Resources/bin/browxai",
  "/Users/ana/./.browxai-runtime/bin/browxai",
  "/usr/lib/node_modules/../node_modules/browxai/dist/cli.js",
  // Near misses.
  `${INSTALL_DIR}/bin/other`,
  `${INSTALL_DIR}/current/bin/other`,
  `${INSTALL_DIR}/versions/bin/browxai`,
  `${INSTALL_DIR}/versions/0.28.0/bin/other`,
  `${INSTALL_DIR}/browxai`,
  `${INSTALL_DIR}-other/bin/browxai`,
  "/home/bob/.local/share/browxai/bin/browxai",
  "/usr/local/lib/other-tool/bin/x",
  "/Users/ana/scripts/browxai",
  "/srv/rt/bin/browxai",
];

function shellAnswers(targets: string[], installDir: string | undefined): boolean[] {
  const set = installDir === undefined ? "unset INSTALL_DIR" : `INSTALL_DIR="${installDir}"`;
  const script = `${shellFunction()}
${set}
for t in "$@"; do
  if is_browxai_link_target "$t"; then echo yes; else echo no; fi
done
`;
  const r = spawnSync("sh", ["-c", script, "sh", ...targets], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`sh failed: ${r.stderr}`);
  return r.stdout
    .trim()
    .split("\n")
    .map((l) => l === "yes");
}

describe("link target parity between install.sh and command-link.ts", () => {
  it("answers the same for every target in the table", () => {
    const shell = shellAnswers(TARGETS, INSTALL_DIR);
    const ts = TARGETS.map((t) => isBrowxaiLinkTarget(t, [], [INSTALL_DIR]));
    expect(TARGETS.filter((_, i) => shell[i] !== ts[i])).toEqual([]);
    // Both answers occur, so a shell function that says no to everything fails.
    expect(shell).toContain(true);
    expect(shell).toContain(false);
  });

  it("answers the same with no install dir", () => {
    const shell = shellAnswers(TARGETS, undefined);
    const ts = TARGETS.map((t) => isBrowxaiLinkTarget(t));
    expect(TARGETS.filter((_, i) => shell[i] !== ts[i])).toEqual([]);
  });

  it("derives the install dir the way the installer does, for odd XDG_DATA_HOME and HOME values", () => {
    const xdgValues = [
      "",
      "relative/dir",
      "/data",
      "/data/",
      "/data//",
      "//",
      "/",
      "/data/..",
      "/data/../etc",
      "/..",
      "/data/./x",
      "/da ta",
    ];
    const homes = ["/home/ana", "/home/ana/", "/home/ana//"];
    const script = `${shellFunction("resolve_home")}
${shellFunction("resolve_data_home")}
HOME="$1"
XDG_DATA_HOME="$2"
resolve_home || exit 3
printf '%s' "$(resolve_data_home)/browxai"
`;
    for (const home of homes) {
      for (const xdg of xdgValues) {
        const r = spawnSync("sh", ["-c", script, "sh", home, xdg], { encoding: "utf8" });
        expect(r.status, `${home} ${xdg}`).toBe(0);
        expect(linuxTarballInstallDirs({ XDG_DATA_HOME: xdg }, home), `${home} | ${xdg}`).toEqual([
          r.stdout,
        ]);
      }
    }
  });
});
