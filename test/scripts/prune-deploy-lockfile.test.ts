// pnpm 10 writes every workspace importer into the lockfile of `pnpm deploy`, and the
// frozen install that follows in the packaging scripts refuses the extra ones.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { SPAWN_TEST_TIMEOUT } from "./_guard-tree.js";
import { REPO } from "./_linux-artifact-fixture.js";

const SCRIPT = "scripts/prune-deploy-lockfile.mjs";

const HEAD = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true

importers:

`;
const ROOT = `  .:
    dependencies:
      zod:
        specifier: ^4.0.0
        version: 4.0.0

`;
const OTHERS = `  packages/capability-testbed:
    dependencies:
      browxai:
        specifier: workspace:*
        version: 'file:'

  packages/plugins/example: {}

  website: {}

`;
const TAIL = `packages:

  zod@4.0.0:
    resolution: {integrity: sha512-AAAA==}

snapshots:

  zod@4.0.0: {}
`;

const dir = mkdtempSync(join(tmpdir(), "browxai-prune-lock-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

let run = 0;
function prune(lockfile: string) {
  const input = join(dir, `${++run}-in.yaml`);
  const output = join(dir, `${run}-out.yaml`);
  writeFileSync(input, lockfile);
  const result = spawnSync(process.execPath, [join(REPO, SCRIPT), input, output], {
    encoding: "utf8",
  });
  return {
    status: result.status,
    stderr: result.stderr,
    text: existsSync(output) ? readFileSync(output, "utf8") : null,
  };
}

describe("prune-deploy-lockfile.mjs", { timeout: SPAWN_TEST_TIMEOUT }, () => {
  it("keeps only the `.` importer and leaves every other line as it was", () => {
    const r = prune(HEAD + ROOT + OTHERS + TAIL);
    expect(r.status, r.stderr).toBe(0);
    expect(r.text).toBe(HEAD + ROOT + TAIL);
  });

  it("leaves a lockfile with one importer unchanged", () => {
    const r = prune(HEAD + ROOT + TAIL);
    expect(r.status, r.stderr).toBe(0);
    expect(r.text).toBe(HEAD + ROOT + TAIL);
  });

  it.each([
    ["no `.` importer", HEAD + OTHERS + TAIL, /no `\.` importer/],
    ["a `.` importer without dependencies", `${HEAD}  .: {}\n\n${TAIL}`, /no `\.` importer/],
    ["no importers section", `lockfileVersion: '9.0'\n\n${TAIL}`, /found 0/],
    ["another lockfile version", (HEAD + ROOT + TAIL).replace("9.0", "10.0"), /lockfileVersion/],
    ["an unknown line among the importers", `${HEAD}${ROOT} odd\n${TAIL}`, /unexpected line/],
  ])("fails on %s and writes nothing", (_name, lockfile, message) => {
    const r = prune(lockfile);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
    expect(r.text).toBeNull();
  });
});

describe("the packaging scripts that install from the deploy lockfile", () => {
  it.each(["scripts/linux/build-tarball.sh", "scripts/windows/build-msix-unsigned.ps1"])(
    "%s prunes it",
    (script) => {
      const code = readFileSync(join(REPO, script), "utf8")
        .split("\n")
        .filter((line) => !/^\s*#/.test(line));
      expect(code.filter((line) => line.includes("prune-deploy-lockfile.mjs"))).toHaveLength(1);
      expect(
        code.filter((line) => /^\s*(cp|Copy-Item)\b.*(lock\.yaml|\$deployLock)/.test(line)),
      ).toEqual([]);
    },
  );
});
