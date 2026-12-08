// Hermetic tests for scripts/linux/build-tarball.sh (RFC 0026). Every run uses a
// fake Node archive, a finished node_modules tree and a throwaway source tree, so
// nothing touches the network or pnpm. The script needs a GNU tar, so the suite
// skips on a machine that has none (stock macOS). CI runs it on Linux.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SPAWN_TEST_TIMEOUT } from "./_guard-tree.js";
import {
  EPOCH,
  elfHeader,
  REPO,
  VERSION,
  gnuTar,
  listTar,
  makeFixture,
  runBuild,
  sha256,
  type Fixture,
} from "./_linux-artifact-fixture.js";

const TAR = gnuTar();
const TOP = `browxai-${VERSION}-linux-x64`;
const ART = `${TOP}.tar.gz`;

/** The constant `NAME="value"` assignments of scripts/install.sh. */
function installerConstant(name: string): string {
  const src = readFileSync(join(REPO, "scripts/install.sh"), "utf8");
  const m = new RegExp(`^${name}="([^"]*)"$`, "m").exec(src);
  if (!m) throw new Error(`${name} not found in scripts/install.sh`);
  return m[1];
}

const outs: string[] = [];
function freshOut(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-linux-out-"));
  outs.push(dir);
  return dir;
}

describe.skipIf(!TAR)("build-tarball.sh", { timeout: SPAWN_TEST_TIMEOUT }, () => {
  let fx: Fixture;
  let out: string;
  let build: ReturnType<typeof runBuild>;

  beforeAll(() => {
    fx = makeFixture();
    out = freshOut();
    build = runBuild(fx, "x64", out, ["--verify-reproducible"]);
  }, SPAWN_TEST_TIMEOUT);
  afterAll(() => {
    fx.cleanup();
    for (const dir of outs) rmSync(dir, { recursive: true, force: true });
  });

  it("exits 0 and writes the three files the installer and the release expect", () => {
    expect(build.status, build.stderr).toBe(0);
    expect(build.stderr).toContain("reproducible: two packs are byte-identical");
    const names = spawnSync("ls", ["-1", out], { encoding: "utf8" })
      .stdout.split("\n")
      .filter(Boolean);
    expect(names.sort()).toEqual([ART, `${ART}.sha256`, `${TOP}.sbom.cdx.json`].sort());
  });

  it("names the tarball the way scripts/install.sh asks for it", () => {
    const prefix = installerConstant("ARTIFACT_PREFIX");
    const ext = installerConstant("ARTIFACT_EXT");
    expect(ART).toBe(`${prefix}-${VERSION}-linux-x64.${ext}`);
  });

  it("writes a sha256sum-format checksum that matches the tarball", () => {
    const text = readFileSync(join(out, `${ART}.sha256`), "utf8");
    expect(text).toMatch(/^[0-9a-f]{64} {2}browxai-1\.2\.3-linux-x64\.tar\.gz\n$/);
    expect(text.split(" ")[0]).toBe(sha256(readFileSync(join(out, ART))));
  });

  it("extracts into one top-level directory with the layout the installer finds", () => {
    const { names } = listTar(TAR as string, join(out, ART));
    expect(new Set(names.map((n) => n.split("/")[0]))).toEqual(new Set([TOP]));
    for (const want of [
      "bin/browxai",
      "node/bin/node",
      "node-LICENSE",
      "LICENSE",
      "THIRD_PARTY_NOTICES.md",
      "sbom.cdx.json",
      "app/package.json",
      "app/dist/cli.js",
      "app/dist/util/version.js",
      "app/node_modules/zod/index.js",
      "app/node_modules/@scope/pkg/index.js",
    ]) {
      expect(names, want).toContain(`${TOP}/${want}`);
    }
  });

  it("leaves out pnpm bookkeeping and bin links", () => {
    const { names } = listTar(TAR as string, join(out, ART));
    expect(names.filter((n) => /\/\.bin(\/|$)/.test(n))).toEqual([]);
    expect(names.filter((n) => /\.modules\.yaml|\.pnpm/.test(n))).toEqual([]);
  });

  it("has no symlink, hardlink or unsafe path, which scripts/install.sh would refuse", () => {
    const { names, verbose } = listTar(TAR as string, join(out, ART));
    expect(verbose.filter((l) => /^[^-d]/.test(l))).toEqual([]);
    expect(verbose.filter((l) => l.includes(" link to "))).toEqual([]);
    expect(names.filter((n) => n.startsWith("/") || n.split("/").includes(".."))).toEqual([]);
  });

  it("packs normalized owners and modes", () => {
    const { verbose } = listTar(TAR as string, join(out, ART));
    const line = (suffix: string) => verbose.find((l) => l.endsWith(` ${TOP}/${suffix}`)) ?? "";
    expect(line("bin/browxai")).toMatch(/^-rwxr-xr-x 0\/0 /);
    expect(line("node/bin/node")).toMatch(/^-rwxr-xr-x 0\/0 /);
    expect(line("app/dist/cli.js")).toMatch(/^-rw-r--r-- 0\/0 /);
    expect(line("LICENSE")).toMatch(/^-rw-r--r-- 0\/0 /);
    expect(verbose.every((l) => l.includes(" 0/0 "))).toBe(true);
    expect(verbose.every((l) => l.includes("2023-11-14 22:13"))).toBe(true);
  });

  it("ships the bundled Node and a notice for it", () => {
    const read = (file: string) =>
      spawnSync(TAR as string, ["-xzOf", join(out, ART), `${TOP}/${file}`], {
        encoding: "buffer",
      }).stdout;
    expect(read("node-LICENSE").toString()).toBe("Node.js fixture license\n");
    const notices = read("THIRD_PARTY_NOTICES.md").toString();
    expect(notices).toContain("zod, MIT");
    expect(notices).toContain("## Bundled runtime: Node.js 26.13.1");
    expect(notices).toContain(`SHA-256 ${fx.nodeArchiveSha("x64")}`);
  });

  it("writes an SBOM beside the tarball that equals the one inside it", () => {
    const inside = spawnSync(TAR as string, ["-xzOf", join(out, ART), `${TOP}/sbom.cdx.json`], {
      encoding: "buffer",
    }).stdout;
    const beside = readFileSync(join(out, `${TOP}.sbom.cdx.json`));
    expect(beside.equals(inside)).toBe(true);
    const sbom = JSON.parse(beside.toString());
    const node = sbom.components.find((c: { name: string }) => c.name === "node");
    expect(node.purl).toBe("pkg:generic/nodejs@26.13.1?os=linux&arch=x64");
    expect(sbom.metadata.timestamp).toBe(new Date(Number(EPOCH) * 1000).toISOString());
  });

  it("is byte-identical across builds from different directories and file times", () => {
    const first = readFileSync(join(out, ART));
    utimesSync(join(fx.source, "dist/cli.js"), 1_000_000_000, 1_000_000_000);
    writeFileSync(join(fx.source, "dist/util/version.js"), "export const v = 1;\n");
    const out2 = freshOut();
    const again = runBuild(fx, "x64", out2);
    expect(again.status, again.stderr).toBe(0);
    expect(readFileSync(join(out2, ART)).equals(first)).toBe(true);
    expect(readFileSync(join(out2, `${ART}.sha256`), "utf8")).toBe(
      readFileSync(join(out, `${ART}.sha256`), "utf8"),
    );
  });

  it("builds the arm64 tarball under its own name", () => {
    const out3 = freshOut();
    const r = runBuild(fx, "arm64", out3);
    expect(r.status, r.stderr).toBe(0);
    const names = spawnSync("ls", ["-1", out3], { encoding: "utf8" })
      .stdout.split("\n")
      .filter(Boolean);
    expect(names).toContain(`browxai-${VERSION}-linux-arm64.tar.gz`);
  });
});

describe.skipIf(!TAR)("build-tarball.sh refusals", { timeout: SPAWN_TEST_TIMEOUT }, () => {
  let fx: Fixture;
  beforeAll(() => {
    fx = makeFixture();
  });
  afterAll(() => {
    fx.cleanup();
    for (const dir of outs) rmSync(dir, { recursive: true, force: true });
  });

  function refuses(r: ReturnType<typeof runBuild>, out: string, message: RegExp): void {
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
    expect(spawnSync("ls", ["-1", out], { encoding: "utf8" }).stdout.trim()).toBe("");
  }

  it("refuses a Node archive that does not match the pin", () => {
    const out = freshOut();
    const bad = join(fx.root, "other-node.tar.gz");
    writeFileSync(bad, "not the pinned archive");
    refuses(runBuild(fx, "x64", out, ["--node-archive", bad]), out, /does not match the pin/);
  });

  it("refuses a Node archive that SHASUMS256.txt does not list", () => {
    const out = freshOut();
    const sums = join(fx.root, "SHASUMS256.txt");
    writeFileSync(sums, `${"0".repeat(64)}  node-v26.13.1-linux-x64.tar.gz\n`);
    refuses(runBuild(fx, "x64", out, ["--node-shasums", sums]), out, /SHASUMS256\.txt/);
  });

  it("accepts a SHASUMS256.txt that lists the pinned digest", () => {
    const out = freshOut();
    const sums = join(fx.root, "SHASUMS-good.txt");
    writeFileSync(sums, `${fx.nodeArchiveSha("x64")}  node-v26.13.1-linux-x64.tar.gz\n`);
    expect(runBuild(fx, "x64", out, ["--node-shasums", sums]).status).toBe(0);
  });

  it("refuses a Node binary built for the other architecture", () => {
    const out = freshOut();
    // An x64-named archive whose binary has an aarch64 ELF header. The pin
    // matches its digest, so only the header check can stop it.
    const stem = "node-v26.13.1-linux-x64";
    const stage = join(fx.root, "wrong-elf");
    mkdirSync(join(stage, stem, "bin"), { recursive: true });
    writeFileSync(join(stage, stem, "bin/node"), elfHeader("arm64"));
    writeFileSync(join(stage, stem, "LICENSE"), "x\n");
    const archive = join(fx.root, "wrong-elf.tar.gz");
    spawnSync("tar", ["-czf", archive, "-C", stage, stem], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    const pins = join(fx.root, "mismatch-pins.json");
    const real = JSON.parse(readFileSync(fx.pins, "utf8"));
    real.tarballs["linux-x64"].sha256 = sha256(readFileSync(archive));
    writeFileSync(pins, JSON.stringify(real));
    refuses(
      runBuild(fx, "x64", out, ["--node-pins", pins, "--node-archive", archive]),
      out,
      /not a 64-bit little-endian ELF for x64/,
    );
  });

  it("refuses a version that is not X.Y.Z", () => {
    const out = freshOut();
    refuses(runBuild(fx, "x64", out, ["--version", "1.2.3-next.1"]), out, /not X\.Y\.Z/);
  });

  it("refuses native code in node_modules", () => {
    const out = freshOut();
    const deploy = join(fx.root, "deploy-native");
    spawnSync("cp", ["-R", fx.deploy, deploy]);
    writeFileSync(join(deploy, "node_modules/zod/addon.node"), "\x7fELF");
    refuses(runBuild(fx, "x64", out, ["--deploy-dir", deploy]), out, /native code in node_modules/);
  });

  it("refuses a sourcemap or a test file in dist", () => {
    const out = freshOut();
    const dist = join(fx.root, "dist-bad");
    spawnSync("cp", ["-R", join(fx.source, "dist"), dist]);
    writeFileSync(join(dist, "cli.js.map"), "{}");
    refuses(runBuild(fx, "x64", out, ["--dist", dist]), out, /forbidden files in dist/);
  });

  it("refuses an install lifecycle script in package.json", () => {
    const out = freshOut();
    const src = join(fx.root, "source-bad");
    spawnSync("cp", ["-R", fx.source, src]);
    writeFileSync(
      join(src, "package.json"),
      JSON.stringify({ name: "browxai", version: VERSION, scripts: { postinstall: "x" } }),
    );
    refuses(runBuild(fx, "x64", out, ["--source", src]), out, /lifecycle script/);
  });
});
