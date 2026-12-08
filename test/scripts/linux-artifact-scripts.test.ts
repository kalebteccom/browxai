// The bin/browxai wrapper and the install.sh stamper of the Linux release
// (RFC 0026 sections 2.2 and 4.3). Hermetic: a fake bundled Node, throwaway
// trees, and the real scripts/install.sh as the stamper's input.

import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SPAWN_TEST_TIMEOUT } from "./_guard-tree.js";
import { REPO, sha256 } from "./_linux-artifact-fixture.js";

const WRAPPER = join(REPO, "scripts/linux/wrappers/browxai");
const STAGER = join(REPO, "scripts/linux/stage-installer.sh");
const INSTALLER = join(REPO, "scripts/install.sh");

const dirs: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function put(file: string, content: string, mode = 0o644): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  chmodSync(file, mode);
}

describe("bin/browxai wrapper", { timeout: SPAWN_TEST_TIMEOUT }, () => {
  let install: string;
  let version: string;

  beforeAll(() => {
    install = tmp("browxai-wrap-");
    version = join(install, "versions/1.2.3");
  });

  /** The installer's layout: bin/browxai -> ../current/bin/browxai, current -> versions/1.2.3. */
  function layout(exitCode = 0): void {
    mkdirSync(join(version, "bin"), { recursive: true });
    copyFileSync(WRAPPER, join(version, "bin/browxai"));
    chmodSync(join(version, "bin/browxai"), 0o755);
    // A fake bundled Node that reports what it was given.
    put(
      join(version, "node/bin/node"),
      `#!/bin/sh\nprintf 'argv=%s kind=%s dir=%s\\n' "$*" "$BROWX_INSTALL_KIND" "$BROWX_INSTALL_DIR"\nexit ${exitCode}\n`,
      0o755,
    );
    put(join(version, "app/dist/cli.js"), "// fixture\n");
    rmSync(join(install, "current"), { force: true });
    symlinkSync("versions/1.2.3", join(install, "current"));
    mkdirSync(join(install, "bin"), { recursive: true });
    rmSync(join(install, "bin/browxai"), { force: true });
    symlinkSync("../current/bin/browxai", join(install, "bin/browxai"));
  }

  it("resolves the installer's symlink chain and execs the bundled Node on app/dist/cli.js", () => {
    layout();
    const r = spawnSync(join(install, "bin/browxai"), ["--version", "a b"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    const real = spawnSync("sh", ["-c", `cd -P "${version}" && pwd -P`], {
      encoding: "utf8",
    }).stdout.trim();
    const installReal = spawnSync("sh", ["-c", `cd -P "${install}" && pwd -P`], {
      encoding: "utf8",
    }).stdout.trim();
    expect(r.stdout.trim()).toBe(
      `argv=${real}/app/dist/cli.js --version a b kind=linux-tarball dir=${installReal}`,
    );
  });

  it("passes the exit code of the Node process through", () => {
    layout(7);
    const r = spawnSync(join(install, "bin/browxai"), [], { encoding: "utf8" });
    expect(r.status).toBe(7);
  });

  it("runs from an unpacked archive that has no versions directory", () => {
    const unpacked = tmp("browxai-unpacked-");
    mkdirSync(join(unpacked, "bin"), { recursive: true });
    copyFileSync(WRAPPER, join(unpacked, "bin/browxai"));
    chmodSync(join(unpacked, "bin/browxai"), 0o755);
    put(join(unpacked, "node/bin/node"), '#!/bin/sh\nprintf "%s" "$BROWX_INSTALL_DIR"\n', 0o755);
    put(join(unpacked, "app/dist/cli.js"), "");
    const r = spawnSync(join(unpacked, "bin/browxai"), [], { encoding: "utf8" });
    const real = spawnSync("sh", ["-c", `cd -P "${unpacked}" && pwd -P`], {
      encoding: "utf8",
    }).stdout;
    expect(r.stdout).toBe(real.trim());
  });

  it("exits 127 with a plain line when the Node or the CLI is missing", () => {
    layout();
    rmSync(join(version, "node/bin/node"));
    const noNode = spawnSync(join(install, "bin/browxai"), [], { encoding: "utf8" });
    expect(noNode.status).toBe(127);
    expect(noNode.stderr).toContain("the bundled Node is missing");
    put(join(version, "node/bin/node"), "#!/bin/sh\n", 0o755);
    rmSync(join(version, "app/dist/cli.js"));
    const noCli = spawnSync(join(install, "bin/browxai"), [], { encoding: "utf8" });
    expect(noCli.status).toBe(127);
    expect(noCli.stderr).toContain("app/dist/cli.js is missing");
  });

  it("follows a chain of ten links from another directory", () => {
    layout();
    const links = tmp("browxai-chain-");
    let target = join(install, "bin/browxai");
    for (let i = 0; i < 10; i += 1) {
      const link = join(links, `l${i}`);
      symlinkSync(target, link);
      target = link;
    }
    const r = spawnSync(target, ["x"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("app/dist/cli.js x kind=linux-tarball");
  });
});

describe("stage-installer.sh", { timeout: SPAWN_TEST_TIMEOUT }, () => {
  function release(version: string, names?: { x64?: string; arm64?: string }): string {
    const dir = tmp("browxai-stage-rel-");
    for (const arch of ["x64", "arm64"] as const) {
      const file = `browxai-${version}-linux-${arch}.tar.gz`;
      put(
        join(dir, `${file}.sha256`),
        `${sha256(Buffer.from(arch + version))}  ${names?.[arch] ?? file}\n`,
      );
    }
    return dir;
  }
  const stage = (args: string[]) => spawnSync("bash", [STAGER, ...args], { encoding: "utf8" });

  it("stamps the version and both digests, and writes a checksum in sha256sum format", () => {
    const rel = release("1.2.3");
    const out = tmp("browxai-stage-out-");
    const r = stage(["--version", "1.2.3", "--release-dir", rel, "--out", out]);
    expect(r.status, r.stderr).toBe(0);
    const script = readFileSync(join(out, "install.sh"), "utf8");
    expect(script).toContain('\nDEFAULT_VERSION="1.2.3"\n');
    expect(script).toContain(`\nDEFAULT_SHA256_X64="${sha256(Buffer.from("x641.2.3"))}"\n`);
    expect(script).toContain(`\nDEFAULT_SHA256_ARM64="${sha256(Buffer.from("arm641.2.3"))}"\n`);
    expect(readFileSync(join(out, "install.sh.sha256"), "utf8")).toBe(
      `${sha256(readFileSync(join(out, "install.sh")))}  install.sh\n`,
    );
    expect(spawnSync("sh", ["-n", join(out, "install.sh")]).status).toBe(0);
  });

  it("changes only the three stamped lines of scripts/install.sh", () => {
    const rel = release("1.2.3");
    const out = tmp("browxai-stage-diff-");
    stage(["--version", "1.2.3", "--release-dir", rel, "--out", out]);
    const before = readFileSync(INSTALLER, "utf8").split("\n");
    const after = readFileSync(join(out, "install.sh"), "utf8").split("\n");
    expect(after.length).toBe(before.length);
    const changed = before.filter((l, i) => l !== after[i]);
    expect(changed).toHaveLength(3);
    for (const line of changed) expect(line).toMatch(/^DEFAULT_(VERSION|SHA256_X64|SHA256_ARM64)=/);
  });

  it("stamps only the version without a release directory", () => {
    const out = tmp("browxai-stage-ver-");
    const r = stage(["--version", "4.5.6", "--out", out]);
    expect(r.status, r.stderr).toBe(0);
    const script = readFileSync(join(out, "install.sh"), "utf8");
    expect(script).toContain('\nDEFAULT_VERSION="4.5.6"\n');
    expect(script).toContain('\nDEFAULT_SHA256_X64=""\n');
  });

  it("refuses a version that is not X.Y.Z", () => {
    for (const bad of ["1.2", "1.2.3-next.1", "v1.2.3", ""]) {
      const out = tmp("browxai-stage-bad-");
      const r = stage(["--version", bad, "--out", out]);
      expect(r.status, bad).toBe(1);
      expect(r.stderr).toContain("not X.Y.Z");
    }
  });

  it("refuses a checksum file that names another file or holds a bad digest", () => {
    const out = tmp("browxai-stage-name-");
    const wrongName = release("1.2.3", { x64: "browxai-1.2.3-linux-arm64.tar.gz" });
    expect(
      stage(["--version", "1.2.3", "--release-dir", wrongName, "--out", out]).stderr,
    ).toContain("not the x64 tarball");
    const badDigest = release("1.2.3");
    put(
      join(badDigest, "browxai-1.2.3-linux-x64.tar.gz.sha256"),
      "XYZ  browxai-1.2.3-linux-x64.tar.gz\n",
    );
    expect(
      stage(["--version", "1.2.3", "--release-dir", badDigest, "--out", out]).stderr,
    ).toContain("lowercase SHA-256");
  });

  it("refuses an installer that already carries digests or lacks a stamp line", () => {
    const out = tmp("browxai-stage-src-");
    const src = readFileSync(INSTALLER, "utf8");
    const pinned = join(out, "pinned.sh");
    put(pinned, src.replace('DEFAULT_SHA256_X64=""', `DEFAULT_SHA256_X64="${"c".repeat(64)}"`));
    expect(
      stage(["--version", "1.2.3", "--installer", pinned, "--out", join(out, "o1")]).stderr,
    ).toContain("found 0");
    const bare = join(out, "bare.sh");
    put(bare, "#!/bin/sh\necho hi\n");
    expect(
      stage(["--version", "1.2.3", "--installer", bare, "--out", join(out, "o2")]).status,
    ).toBe(1);
  });
});
