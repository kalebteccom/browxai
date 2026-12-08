// Shared fixture for the Linux release artifact tests. It builds a throwaway
// source tree, a fake Node archive with a minimal ELF header, a pin file for it
// and a finished node_modules tree, so scripts/linux/build-tarball.sh runs with
// no network, no pnpm and no real Node download.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const BUILD_SCRIPT = join(REPO, "scripts/linux/build-tarball.sh");
export const VERSION = "1.2.3";
export const NODE_VERSION = "26.13.1";
export const EPOCH = "1700000000";

export type Arch = "x64" | "arm64";

/** The tar this machine has that can pack reproducibly, or undefined. */
export function gnuTar(): string | undefined {
  for (const bin of ["tar", "gtar"]) {
    const r = spawnSync(bin, ["--version"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.includes("GNU tar")) return bin;
  }
  return undefined;
}

/** 64 bytes that pass the build script's ELF check for one architecture. */
export function elfHeader(arch: Arch): Buffer {
  const h = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01]).copy(h);
  h.writeUInt16LE(arch === "x64" ? 0x3e : 0xb7, 18);
  return h;
}

export function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

export interface Fixture {
  root: string;
  source: string;
  pins: string;
  deploy: string;
  archive: (arch: Arch) => string;
  nodeArchiveSha: (arch: Arch) => string;
  cleanup: () => void;
}

function put(file: string, content: string | Buffer): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

/** Pack a directory into a .tar.gz with the system tar. */
function packDir(parent: string, name: string, out: string): void {
  const r = spawnSync("tar", ["-czf", out, "-C", parent, name], {
    env: { ...process.env, COPYFILE_DISABLE: "1" },
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`tar failed: ${r.stderr}`);
}

export function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "browxai-linux-art-"));
  const source = join(root, "source");
  put(
    join(source, "package.json"),
    `${JSON.stringify({ name: "browxai", version: VERSION, scripts: { prepare: "true" }, dependencies: { zod: "1.0.0" } }, null, 2)}\n`,
  );
  put(join(source, "LICENSE"), "MIT fixture license\n");
  put(join(source, "THIRD_PARTY_NOTICES.md"), "# Third-party notices\n\nzod, MIT\n");
  put(join(source, "dist/cli.js"), "console.log('fixture');\n");
  put(join(source, "dist/util/version.js"), "export const v = 1;\n");

  const deploy = join(root, "deploy");
  put(
    join(deploy, "node_modules/zod/package.json"),
    '{"name":"zod","version":"1.0.0","license":"MIT"}\n',
  );
  put(join(deploy, "node_modules/zod/index.js"), "module.exports = {};\n");
  put(
    join(deploy, "node_modules/@scope/pkg/package.json"),
    '{"name":"@scope/pkg","version":"2.0.0","license":"Apache-2.0"}\n',
  );
  put(join(deploy, "node_modules/@scope/pkg/index.js"), "module.exports = {};\n");
  put(join(deploy, "node_modules/.modules.yaml"), "layoutVersion: 5\n");
  put(join(deploy, "node_modules/.pnpm/lock.yaml"), "lockfileVersion: '9.0'\n");
  put(join(deploy, "node_modules/zod/bin/tool.js"), "#!/usr/bin/env node\n");
  mkdirSync(join(deploy, "node_modules/.bin"), { recursive: true });
  symlinkSync("../zod/bin/tool.js", join(deploy, "node_modules/.bin/tool"));

  const pinTarballs: Record<string, { filename: string; sha256: string }> = {};
  const archives: Record<Arch, { file: string; sha: string }> = {} as never;
  for (const arch of ["x64", "arm64"] as const) {
    const stem = `node-v${NODE_VERSION}-linux-${arch}`;
    const stage = join(root, "node-src", arch);
    put(join(stage, stem, "bin/node"), elfHeader(arch));
    put(join(stage, stem, "LICENSE"), "Node.js fixture license\n");
    const file = join(root, `${stem}.tar.gz`);
    packDir(stage, stem, file);
    const sha = sha256(readFileSync(file));
    archives[arch] = { file, sha };
    pinTarballs[`linux-${arch}`] = { filename: `${stem}.tar.gz`, sha256: sha };
  }
  const pins = join(root, "node-pins.json");
  put(pins, `${JSON.stringify({ version: NODE_VERSION, tarballs: pinTarballs }, null, 2)}\n`);

  return {
    root,
    source,
    pins,
    deploy,
    archive: (arch) => archives[arch].file,
    nodeArchiveSha: (arch) => archives[arch].sha,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Run build-tarball.sh against a fixture. Extra args go last and can override. */
export function runBuild(fx: Fixture, arch: Arch, out: string, extra: string[] = []) {
  return spawnSync(
    "bash",
    [
      BUILD_SCRIPT,
      "--arch",
      arch,
      "--out",
      out,
      "--source",
      fx.source,
      "--node-pins",
      fx.pins,
      "--node-archive",
      fx.archive(arch),
      "--deploy-dir",
      fx.deploy,
      "--source-date-epoch",
      EPOCH,
      "--no-smoke",
      ...extra,
    ],
    { encoding: "utf8", env: { ...process.env, SOURCE_DATE_EPOCH: "" } },
  );
}

/** `tar -tvzf` and `tar -tzf` listings of an archive, using a GNU tar. */
export function listTar(tar: string, file: string): { names: string[]; verbose: string[] } {
  const env = { ...process.env, TZ: "UTC", LC_ALL: "C" };
  const lines = (args: string[]) =>
    spawnSync(tar, args, { encoding: "utf8", env }).stdout.split("\n").filter(Boolean);
  const names = lines(["-tzf", file]);
  const verbose = lines(["-tvzf", file]);
  return { names, verbose };
}
