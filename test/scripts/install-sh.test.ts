// Hermetic tests for the Linux/server installer (scripts/install.sh, RFC 0024 S19).
// Zero network access: every run drives scripts/install.sh against a stub `curl`,
// stub `uname`, optional stub `gh`, and fixture `.tar.gz` releases generated in memory.
//
// Also verifies:
//   - POSIX syntax (`sh -n`) and `shellcheck -s sh` (when installed);
//   - S5 parity: all 20 golden cases (L1..L20) in test/fixtures/command-link/cases.json
//     executed directly through scripts/install.sh's POSIX shell port;
//   - S3 parity: every en and es string in scripts/install.sh matches
//     src/i18n/catalog-en.ts and src/i18n/catalog-es.ts verbatim.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { EN } from "../../src/i18n/catalog-en.js";
import { ES } from "../../src/i18n/catalog-es.js";
import { SPAWN_TEST_TIMEOUT } from "./_guard-tree.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALL_SH = join(ROOT, "scripts", "install.sh");
const CASES_JSON = join(ROOT, "test", "fixtures", "command-link", "cases.json");
const SANDBOX_PARENT = join(ROOT, "node_modules", ".cache");
const US = "\x1f";

const sandboxes: string[] = [];

function chmodTreeWritable(dir: string): void {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    chmodSync(dir, 0o755);
    for (const name of readdirSync(dir)) chmodTreeWritable(join(dir, name));
  } catch {
    /* best effort during cleanup */
  }
}

afterEach(() => {
  while (sandboxes.length > 0) {
    const dir = sandboxes.pop()!;
    chmodTreeWritable(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Build a POSIX ustar `.tar.gz` buffer from `{ name, content, mode?, typeflag?, linkname? }` entries. */
function makeTarGz(
  entries: Array<{
    name: string;
    content?: string | Buffer;
    mode?: number;
    typeflag?: "0" | "2" | "5";
    linkname?: string;
  }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const body =
      entry.content === undefined
        ? Buffer.alloc(0)
        : typeof entry.content === "string"
          ? Buffer.from(entry.content, "utf8")
          : entry.content;
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, "utf8");
    header.write((entry.mode ?? 0o644).toString(8).padStart(7, "0") + "\0", 100, 8, "ascii");
    header.write("0000000\0", 108, 8, "ascii");
    header.write("0000000\0", 116, 8, "ascii");
    header.write(body.length.toString(8).padStart(11, "0") + "\0", 124, 12, "ascii");
    header.write(
      Math.floor(Date.now() / 1000)
        .toString(8)
        .padStart(11, "0") + "\0",
      136,
      12,
      "ascii",
    );
    header.fill(0x20, 148, 156);
    header.write(entry.typeflag ?? "0", 156, 1, "ascii");
    if (entry.linkname) header.write(entry.linkname, 157, 100, "utf8");
    header.write("ustar\0", 257, 6, "ascii");
    header.write("00", 263, 2, "ascii");

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i]!;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii");
    blocks.push(header);
    if (body.length > 0) {
      blocks.push(body);
      const rem = body.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function sha256Hex(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function makeFixtureTarball(version: string): Buffer {
  return makeTarGz([
    {
      name: `browxai-${version}/bin/browxai`,
      mode: 0o755,
      content: `#!/bin/sh\nprintf 'browxai %s\\n' '${version}'\n`,
    },
  ]);
}

interface Sandbox {
  root: string;
  home: string;
  tmp: string;
  stubBin: string;
  releases: string;
  curlLog: string;
  ghLog: string;
  localBin: string;
}

function createSandbox(opts?: {
  os?: string;
  arch?: string;
  withLocalBin?: boolean;
  withGh?: "pass" | "fail" | "absent";
  stubBinMode?: number;
}): Sandbox {
  mkdirSync(SANDBOX_PARENT, { recursive: true });
  const root = realpathSync(mkdtempSync(join(SANDBOX_PARENT, "install-sh-")));
  chmodSync(root, 0o755);
  sandboxes.push(root);

  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const stubBin = join(root, "stub-bin");
  const releases = join(root, "releases");
  const curlLog = join(root, "curl.log");
  const ghLog = join(root, "gh.log");
  const localBin = join(home, ".local", "bin");

  mkdirSync(home, { mode: 0o755 });
  mkdirSync(tmp, { mode: 0o700 });
  mkdirSync(stubBin, { mode: 0o755 });
  mkdirSync(releases, { mode: 0o755 });
  if (opts?.withLocalBin !== false) {
    mkdirSync(localBin, { recursive: true, mode: 0o755 });
  }

  // Stub uname
  const stubOs = opts?.os ?? "Linux";
  const stubArch = opts?.arch ?? "x86_64";
  writeFileSync(
    join(stubBin, "uname"),
    `#!/bin/sh
case "$1" in
  -s) printf '%s\\n' '${stubOs}' ;;
  -m) printf '%s\\n' '${stubArch}' ;;
  *) printf '%s %s\\n' '${stubOs}' '${stubArch}' ;;
esac
`,
    { mode: 0o755 },
  );

  // Stub curl (reads fixture files from releases/, never touches network)
  writeFileSync(
    join(stubBin, "curl"),
    `#!/bin/sh
set -eu
printf '%s\\n' "$*" >>'${curlLog}'
out=""
url=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o|--output)
      out="$2"
      shift 2
      ;;
    -w|--write-out|--proto|--proto-redir|--connect-timeout|--max-time)
      shift 2
      ;;
    -*)
      shift
      ;;
    *)
      url="$1"
      shift
      ;;
  esac
done
base=$(basename "$url")
mode="\${STUB_CURL_MODE:-ok}"
if [ "$mode" = "fail-download" ]; then
  printf 'simulated network error\\n' >&2
  exit 22
fi
src="${releases}/\${base}"
if [ ! -f "$src" ]; then
  printf 'fixture missing: %s\\n' "$base" >&2
  exit 22
fi
cp "$src" "$out"
case "$mode" in
  redirect-http)
    printf 'http://github.com/kalebteccom/browxai/%s' "$base"
    ;;
  redirect-unlisted)
    printf 'https://evil.example/kalebteccom/browxai/%s' "$base"
    ;;
  redirect-userinfo)
    printf 'https://github.com@evil.example/kalebteccom/browxai/%s' "$base"
    ;;
  *)
    printf 'https://objects.githubusercontent.com/fixture/%s' "$base"
    ;;
esac
`,
    { mode: 0o755 },
  );

  if (opts?.withGh === "pass" || opts?.withGh === "fail") {
    const code = opts.withGh === "pass" ? 0 : 1;
    writeFileSync(
      join(stubBin, "gh"),
      `#!/bin/sh
printf '%s\\n' "$*" >>'${ghLog}'
if [ '${code}' -eq 0 ]; then
  printf 'Verification succeeded\\n'
else
  printf 'Attestation does not match workflow pin\\n' >&2
fi
exit ${code}
`,
      { mode: 0o755 },
    );
  }

  if (opts?.stubBinMode !== undefined) {
    chmodSync(stubBin, opts.stubBinMode);
  }

  return { root, home, tmp, stubBin, releases, curlLog, ghLog, localBin };
}

function stageRelease(
  sb: Sandbox,
  version: string,
  arch: "x64" | "arm64",
  tarBuf: Buffer,
  shaOverride?: string,
): void {
  const name = `browxai-${version}-linux-${arch}.tar.gz`;
  writeFileSync(join(sb.releases, name), tarBuf);
  const sha = shaOverride ?? `${sha256Hex(tarBuf)}  ${name}\n`;
  writeFileSync(join(sb.releases, `${name}.sha256`), sha);
}

function runInstaller(
  sb: Sandbox,
  args: string[] = [],
  envExtra: Record<string, string | undefined> = {},
): { status: number; stdout: string; stderr: string } {
  const pathParts = [
    ...(existsSync(sb.localBin) ? [sb.localBin] : []),
    sb.stubBin,
    "/usr/bin",
    "/bin",
  ];
  const env: Record<string, string> = {
    HOME: sb.home,
    TMPDIR: sb.tmp,
    PATH: pathParts.join(":"),
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
  };
  for (const [k, v] of Object.entries(envExtra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  const res = spawnSync("/bin/sh", [INSTALL_SH, ...args], {
    env,
    encoding: "utf8",
  });
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function parseShellMessages(src: string, fnName: "msg_en" | "msg_es"): Record<string, string> {
  const start = src.indexOf(`${fnName}() {`);
  expect(start).toBeGreaterThan(-1);
  const end = src.indexOf("\n}", start);
  expect(end).toBeGreaterThan(start);
  const block = src.slice(start, end);
  const map: Record<string, string> = {};
  const re = /^\s*"([^"]+)"\)\s*printf '%s' "([^"]*)" ;;$/gm;
  for (const m of block.matchAll(re)) {
    map[m[1]!] = m[2]!;
  }
  return map;
}

describe.skipIf(process.platform === "win32")(
  "scripts/install.sh static hygiene and parity",
  () => {
    const src = readFileSync(INSTALL_SH, "utf8");

    it("passes POSIX sh -n syntax validation and shellcheck -s sh (when installed)", () => {
      execFileSync("/bin/sh", ["-n", INSTALL_SH], { stdio: "pipe" });
      const which = spawnSync("/bin/sh", ["-c", "command -v shellcheck"], { encoding: "utf8" });
      if (which.status === 0 && which.stdout.trim().length > 0) {
        execFileSync(which.stdout.trim(), ["-s", "sh", INSTALL_SH], { stdio: "pipe" });
      }
    });

    it("enforces RFC 0024 section 15.2 shell hygiene and no-sudo / HTTPS-only invariants", () => {
      const lines = src.trimEnd().split("\n");
      expect(lines[0]).toBe("#!/bin/sh");
      expect(lines[1]).toBe("set -eu");
      expect(lines[lines.length - 1]).toBe('main "$@"');

      expect(src).toContain("umask 077");
      expect(src).toContain("mktemp -d");
      expect(src).toContain("trap 'cleanup_tmp' EXIT");
      expect(src).toContain("trap 'cleanup_tmp; exit 130' INT");
      expect(src).toContain("trap 'cleanup_tmp; exit 143' TERM");
      expect(src).toContain("--proto '=https' --proto-redir '=https' --tlsv1.2");

      // Never uses sudo/su, eval, insecure curl/wget flags, or env URL overrides.
      const codeOnly = lines.filter((line) => !/^\s*#/.test(line)).join("\n");
      expect(codeOnly).not.toMatch(/\bsudo\b/);
      expect(codeOnly).not.toMatch(/(?:^|[;|&(])\s*su(?:\s|$)/m);
      expect(codeOnly).not.toMatch(/\beval\b/);
      expect(codeOnly).not.toMatch(/--insecure|--no-check-certificate|\s-k(\s|$)/);
      expect(codeOnly).not.toMatch(/RELEASE_ORIGIN="\$\{/);
    });

    it("keeps en and es string keys and values in exact lockstep with the S3 catalogs", () => {
      const shEn = parseShellMessages(src, "msg_en");
      const shEs = parseShellMessages(src, "msg_es");

      const catalogInstallerKeys = Object.keys(EN).filter((k) => k.startsWith("installer."));
      const sharedUiKeys = ["ui.status.ok", "ui.status.warn", "ui.status.fail", "ui.next"];
      const expectedKeys = [...sharedUiKeys, ...catalogInstallerKeys].sort();

      expect(Object.keys(shEn).sort()).toEqual(expectedKeys);
      expect(Object.keys(shEs).sort()).toEqual(expectedKeys);

      for (const key of expectedKeys) {
        expect(shEn[key], `en mismatch for ${key}`).toBe(EN[key as keyof typeof EN]);
        expect(shEs[key], `es mismatch for ${key}`).toBe(ES[key as keyof typeof ES]);
      }
    });
  },
);

describe.skipIf(process.platform === "win32")(
  "scripts/install.sh S5 command-link shell port parity against cases.json",
  { timeout: SPAWN_TEST_TIMEOUT },
  () => {
    interface RawEntry {
      entry?: string;
      exists?: boolean;
      isDirectory?: boolean;
      resolved?: string;
      owner?: string;
      mode?: string;
      writable?: boolean;
      ancestorWritableByOther?: boolean;
      homebrewBin?: boolean;
      command?: {
        kind: "none" | "file" | "link";
        target?: string;
        targetExists?: boolean;
        targetKind?: string;
      };
    }

    interface GoldenCase {
      id: string;
      setup: string;
      context?: { home?: string; workspace?: string; bundle?: string; caskManaged?: boolean };
      entries: RawEntry[];
      expected: {
        result: string;
        reason: string;
        dir?: string;
        oldTarget?: string;
        entries: string[];
      };
    }

    interface GoldenFile {
      contextDefaults: { home: string; caskManaged: boolean };
      entryDefaults: Required<RawEntry>;
      cases: GoldenCase[];
    }

    const golden = JSON.parse(readFileSync(CASES_JSON, "utf8")) as GoldenFile;
    const rawLines = readFileSync(INSTALL_SH, "utf8").trimEnd().split("\n");
    const libSource = rawLines.slice(0, -1).join("\n");

    it("covers all 20 golden cases (L1..L20)", () => {
      expect(golden.cases.map((c) => c.id)).toEqual(
        Array.from({ length: 20 }, (_, i) => `L${i + 1}`),
      );
    });

    for (const c of golden.cases) {
      it(`${c.id}: ${c.setup}`, () => {
        const ctx = { ...golden.contextDefaults, ...c.context };
        const records = c.entries
          .map((raw) => {
            const e = { ...golden.entryDefaults, ...raw };
            const cmd = e.command ?? { kind: "none" };
            return [
              e.entry ?? "",
              e.exists ? "1" : "0",
              e.isDirectory ? "1" : "0",
              e.resolved ?? "",
              e.owner ?? "user",
              e.mode ?? "0755",
              e.writable ? "1" : "0",
              e.ancestorWritableByOther ? "1" : "0",
              e.homebrewBin ? "1" : "0",
              cmd.kind,
              cmd.kind === "link" ? (cmd.target ?? "") : "",
              cmd.kind === "link" && cmd.targetExists ? "1" : "0",
              cmd.kind === "link" ? (cmd.targetKind ?? "") : "",
            ].join(US);
          })
          .join("\n");

        const harness = `${libSource}
decide_command_link_facts "$1" "$2" "$3" "$4"
printf 'RESULT=%s\\nREASON=%s\\nDIR=%s\\nOLD=%s\\nVERDICTS=%s\\n' \\
  "$LINK_RESULT" "$LINK_REASON" "$LINK_DIR" "$LINK_OLD_TARGET" \\
  "$(printf '%s' "$LINK_ENTRY_VERDICTS" | tr '\\n' ',')"
`;
        const res = spawnSync(
          "/bin/sh",
          [
            "-c",
            harness,
            "install-sh-cases",
            ctx.home,
            ctx.workspace ?? "",
            ctx.bundle ?? "",
            ctx.caskManaged ? "1" : "0",
          ],
          { input: records.length > 0 ? `${records}\n` : "", encoding: "utf8" },
        );
        expect(res.status, res.stderr).toBe(0);
        const kv = Object.fromEntries(
          res.stdout
            .trimEnd()
            .split("\n")
            .map((line) => {
              const i = line.indexOf("=");
              return [line.slice(0, i), line.slice(i + 1)];
            }),
        );

        expect(kv.RESULT).toBe(c.expected.result);
        expect(kv.REASON).toBe(c.expected.reason);
        if (c.expected.dir !== undefined) expect(kv.DIR).toBe(c.expected.dir);
        if (c.expected.oldTarget !== undefined) expect(kv.OLD).toBe(c.expected.oldTarget);
        const verdicts = kv.VERDICTS ? kv.VERDICTS.split(",") : [];
        expect(verdicts).toEqual(c.expected.entries);
      });
    }
  },
);

describe.skipIf(process.platform === "win32")(
  "scripts/install.sh stub-curl execution harness",
  { timeout: SPAWN_TEST_TIMEOUT },
  () => {
    it("installs cleanly on Linux x64, links into ~/.local/bin, hides raw curl/tar, and cleans tmpdir", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "pass" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));

      const res = runInstaller(sb);
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(res.stdout).toContain("[1/5] Check this machine");
      expect(res.stdout).toContain("SHA-256 matched");
      expect(res.stdout).toContain("Provenance verified");
      expect(res.stdout).toContain("Installed browxai 0.28.0 in ~/.local/share/browxai");
      expect(res.stdout).toContain("Linked browxai in ~/.local/bin");
      expect(res.stdout).not.toContain(sb.home);

      const linkPath = join(sb.localBin, "browxai");
      expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(readlinkSync(linkPath)).toBe(
        join(sb.home, ".local", "share", "browxai", "bin", "browxai"),
      );

      const verOut = execFileSync(linkPath, ["--version"], { encoding: "utf8" });
      expect(verOut.trim()).toBe("browxai 0.28.0");

      // Verify curl flags and gh attestation pin flags.
      const curlInvocations = readFileSync(sb.curlLog, "utf8");
      expect(curlInvocations).toContain("--proto =https --proto-redir =https --tlsv1.2");
      const ghInvocation = readFileSync(sb.ghLog, "utf8");
      expect(ghInvocation).toContain("--repo kalebteccom/browxai");
      expect(ghInvocation).toContain(
        "--signer-workflow https://github.com/kalebteccom/browxai/.github/workflows/release.yml",
      );
      expect(ghInvocation).toContain("--source-ref refs/tags/v0.28.0");

      // Private temp dir must be cleaned up.
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("installs on Linux arm64 and warns clearly when no provenance verifier is installed", () => {
      const sb = createSandbox({ os: "Linux", arch: "aarch64", withGh: "absent" });
      stageRelease(sb, "0.28.0", "arm64", makeFixtureTarball("0.28.0"));

      const res = runInstaller(sb);
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(res.stdout).toContain("SHA-256 matched");
      expect(res.stdout).toContain(EN["installer.provenance-unchecked"]);
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("stops and deletes the download when provenance attestation fails", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "fail" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));

      const res = runInstaller(sb);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain(EN["installer.provenance-failed"]);
      expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("supports --dry-run with zero downloads and zero writes", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64" });
      const res = runInstaller(sb, ["--dry-run"]);

      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(res.stdout).toContain("Would install browxai 0.28.0 into ~/.local/share/browxai");
      expect(res.stdout).toContain("Would link browxai into ~/.local/bin");
      expect(res.stdout).toContain(EN["installer.dry-run.note"]);
      expect(existsSync(sb.curlLog)).toBe(false);
      expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
      expect(existsSync(join(sb.localBin, "browxai"))).toBe(false);
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("refuses cleanly when CI is set", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64" });
      for (const val of ["1", "true"]) {
        const res = runInstaller(sb, [], { CI: val });
        expect(res.status).toBe(1);
        expect(res.stdout).toContain(EN["installer.ci"]);
        expect(existsSync(sb.curlLog)).toBe(false);
      }
    });

    it("refuses unsupported OS (macOS names app and cask) and unsupported architecture", () => {
      const mac = createSandbox({ os: "Darwin", arch: "arm64" });
      const macRes = runInstaller(mac);
      expect(macRes.status).toBe(1);
      expect(macRes.stdout).toContain(EN["installer.macos"]);
      expect(existsSync(mac.curlLog)).toBe(false);

      const arm32 = createSandbox({ os: "Linux", arch: "armv7l" });
      const arm32Res = runInstaller(arm32);
      expect(arm32Res.status).toBe(1);
      expect(arm32Res.stdout).toContain(EN["installer.unsupported"]);
      expect(existsSync(arm32.curlLog)).toBe(false);
    });

    it("enforces strict ^[0-9]+\\.[0-9]+\\.[0-9]+$ validation on --version", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64" });
      const badVersions = [
        "v0.28.0",
        "0.28",
        "0.28.0-rc.1",
        "0.28.0.1",
        "../0.28.0",
        "0.28.0;id",
        "",
        "0..1",
      ];
      for (const bad of badVersions) {
        const res = runInstaller(sb, ["--version", bad]);
        expect(res.status, `expected refusal for --version ${JSON.stringify(bad)}`).toBe(1);
        expect(res.stdout).toContain(EN["installer.bad-version"]);
      }
      expect(existsSync(sb.curlLog)).toBe(false);
    });

    it("ignores empty, relative, or root XDG_DATA_HOME and falls back to $HOME/.local/share", () => {
      for (const badXdg of ["", "relative/data", "./local-data", "/"]) {
        const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
        stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));
        const res = runInstaller(sb, [], { XDG_DATA_HOME: badXdg });
        expect(res.status, `XDG_DATA_HOME=${JSON.stringify(badXdg)}: ${res.stdout}`).toBe(0);
        expect(existsSync(join(sb.home, ".local", "share", "browxai", "bin", "browxai"))).toBe(
          true,
        );
      }

      // Valid absolute XDG_DATA_HOME is respected.
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      const customXdg = join(sb.home, "custom-xdg");
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));
      const res = runInstaller(sb, [], { XDG_DATA_HOME: customXdg });
      expect(res.status, res.stdout).toBe(0);
      expect(existsSync(join(customXdg, "browxai", "bin", "browxai"))).toBe(true);
    });

    it("refuses checksum mismatch, deletes the download, installs nothing, and cleans tmpdir", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(
        sb,
        "0.28.0",
        "x64",
        makeFixtureTarball("0.28.0"),
        `${"0".repeat(64)}  browxai-0.28.0-linux-x64.tar.gz\n`,
      );

      const res = runInstaller(sb);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain(EN["installer.checksum-mismatch"]);
      expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("refuses truncated artifacts and curl failures without leaving temp files", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      const truncated = makeFixtureTarball("0.28.0").subarray(0, 20);
      stageRelease(sb, "0.28.0", "x64", truncated);

      const res = runInstaller(sb);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain(EN["installer.archive-invalid"]);
      expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
      expect(readdirSync(sb.tmp)).toEqual([]);

      const netFail = runInstaller(sb, [], { STUB_CURL_MODE: "fail-download" });
      expect(netFail.status).toBe(1);
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("rejects archives containing absolute paths or .. traversal entries before unpacking", () => {
      for (const badName of ["/tmp/browxai-escape", "../browxai-escape", "a/../../escape"]) {
        const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
        const evilTar = makeTarGz([{ name: badName, content: "evil\n", mode: 0o644 }]);
        stageRelease(sb, "0.28.0", "x64", evilTar);

        const res = runInstaller(sb);
        expect(res.status, `expected refusal for ${badName}`).toBe(1);
        expect(res.stdout).toContain(EN["installer.archive-unsafe"]);
        expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
        expect(readdirSync(sb.tmp)).toEqual([]);
      }
    });

    it("rejects redirects to http:, unlisted hosts, and userinfo tricks", () => {
      for (const mode of ["redirect-http", "redirect-unlisted", "redirect-userinfo"]) {
        const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
        stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));

        const res = runInstaller(sb, [], { STUB_CURL_MODE: mode });
        expect(res.status, `expected refusal for ${mode}`).toBe(1);
        expect(res.stdout).toContain(EN["installer.untrusted-host"]);
        expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
        expect(readdirSync(sb.tmp)).toEqual([]);
      }
    });

    it("refuses when a regular file sits at the link path and leaves it untouched", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));
      const userScript = join(sb.localBin, "browxai");
      writeFileSync(userScript, "#!/bin/sh\necho my-own-script\n", { mode: 0o755 });

      const res = runInstaller(sb);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain("Nothing was overwritten.");
      expect(readFileSync(userScript, "utf8")).toBe("#!/bin/sh\necho my-own-script\n");
    });

    it("refuses when the install directory exists and was not created by browxai", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));
      const foreignDir = join(sb.home, ".local", "share", "browxai");
      mkdirSync(foreignDir, { recursive: true });
      writeFileSync(join(foreignDir, "notes.txt"), "keep me\n");

      const res = runInstaller(sb);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain(EN["installer.existing-non-browxai"]);
      expect(readFileSync(join(foreignDir, "notes.txt"), "utf8")).toBe("keep me\n");
    });

    it("is idempotent on re-run of the same version and upgrades cleanly from a previous version", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(sb, "0.27.0", "x64", makeFixtureTarball("0.27.0"));
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));

      // First install 0.27.0
      const first = runInstaller(sb, ["--version", "0.27.0"]);
      expect(first.status, first.stdout + first.stderr).toBe(0);
      expect(
        execFileSync(join(sb.localBin, "browxai"), ["--version"], { encoding: "utf8" }).trim(),
      ).toBe("browxai 0.27.0");

      // Re-run same version -> "already installed", no new curl call.
      rmSync(sb.curlLog, { force: true });
      const rerun = runInstaller(sb, ["--version", "0.27.0"]);
      expect(rerun.status).toBe(0);
      expect(rerun.stdout).toContain("browxai 0.27.0 is already installed.");
      expect(existsSync(sb.curlLog)).toBe(false);

      // Upgrade to 0.28.0 -> atomic switch, old version removed.
      const upgrade = runInstaller(sb, ["--version", "0.28.0"]);
      expect(upgrade.status, upgrade.stdout + upgrade.stderr).toBe(0);
      expect(upgrade.stdout).toContain("Upgraded browxai from 0.27.0 to 0.28.0");
      expect(
        execFileSync(join(sb.localBin, "browxai"), ["--version"], { encoding: "utf8" }).trim(),
      ).toBe("browxai 0.28.0");
      expect(existsSync(join(sb.home, ".local", "share", "browxai", "versions", "0.27.0"))).toBe(
        false,
      );
    });

    it("replaces a link to an older browxai runtime atomically and prints the hash -r hint", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));
      const oldRuntimeLink = join(sb.home, ".browxai-runtime", "bin", "browxai");
      symlinkSync(oldRuntimeLink, join(sb.localBin, "browxai"));

      const res = runInstaller(sb);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(res.stdout).toContain("Updated the browxai link in ~/.local/bin");
      expect(res.stdout).toContain(EN["installer.link-hash-hint"]);
      expect(readlinkSync(join(sb.localBin, "browxai"))).toBe(
        join(sb.home, ".local", "share", "browxai", "bin", "browxai"),
      );
    });

    it("installs without creating a PATH dir, prints the export line, and touches no shell profile", () => {
      // stubBin is 0555 (not writable) and ~/.local/bin does not exist -> noSafeDirectory.
      const sb = createSandbox({
        os: "Linux",
        arch: "x86_64",
        withLocalBin: false,
        withGh: "absent",
        stubBinMode: 0o555,
      });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));

      const profiles = [".profile", ".bashrc", ".zshrc"].map((name) => {
        const file = join(sb.home, name);
        writeFileSync(file, `# existing ${name}\n`);
        return { file, mtimeMs: statSync(file).mtimeMs, content: `# existing ${name}\n` };
      });

      const res = runInstaller(sb);
      expect(res.status, res.stdout + res.stderr).toBe(0);
      expect(existsSync(sb.localBin)).toBe(false);
      const expectedLine = 'export PATH="$HOME/.local/share/browxai/bin:$PATH"';
      expect(res.stdout).toContain(expectedLine);

      for (const p of profiles) {
        expect(readFileSync(p.file, "utf8")).toBe(p.content);
        expect(statSync(p.file).mtimeMs).toBe(p.mtimeMs);
      }

      // Pasting the printed export line makes `browxai --version` work in a shell.
      const pasted = execFileSync("/bin/sh", ["-c", `${expectedLine}; browxai --version`], {
        env: { HOME: sb.home, PATH: "/usr/bin:/bin" },
        encoding: "utf8",
      });
      expect(pasted.trim()).toBe("browxai 0.28.0");
    });

    it("speaks Spanish with LANG=es_ES.UTF-8 or --lang es, and honors NO_COLOR and TERM=dumb", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));

      const esRun = runInstaller(sb, ["--dry-run"], {
        LANG: "es_ES.UTF-8",
        NO_COLOR: "1",
        TERM: "dumb",
      });
      expect(esRun.status).toBe(0);
      expect(esRun.stdout).toContain("[1/3] Comprobar este equipo");
      expect(esRun.stdout).toContain("Simulación: no se descargó ni se escribió nada.");
      expect(esRun.stdout).not.toContain("\u001b[");

      const esCi = runInstaller(sb, ["--lang", "es"], { CI: "1", NO_COLOR: "1" });
      expect(esCi.status).toBe(1);
      expect(esCi.stdout).toContain("error");
      expect(esCi.stdout).toContain(ES["installer.ci"]);
      expect(esCi.stdout).not.toContain("\u001b[");
    });
  },
);
