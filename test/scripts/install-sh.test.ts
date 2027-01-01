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
  chownSync,
  copyFileSync,
  existsSync,
  lchownSync,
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
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { EN } from "../../src/i18n/catalog-en.js";
import { ES } from "../../src/i18n/catalog-es.js";
import { SPAWN_TEST_TIMEOUT } from "./_guard-tree.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const INSTALL_SH = join(ROOT, "scripts", "install.sh");
const CASES_JSON = join(ROOT, "test", "fixtures", "command-link", "cases.json");
const DEFAULT_SANDBOX_PARENT = join(ROOT, "node_modules", ".cache");
const US = "\x1f";
const HOST_IS_ROOT = typeof process.getuid === "function" && process.getuid() === 0;
const ROOT_TEST_UID = 1000;
const ROOT_TEST_GID = 1000;

const sandboxes: string[] = [];
let rootSandboxParent: string | null = null;

function isTempRootPath(p: string): boolean {
  for (const prefix of ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"]) {
    if (p === prefix || p.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

function isSafeRootSandboxBase(base: string): boolean {
  if (!existsSync(base)) return false;
  let cur: string;
  try {
    cur = realpathSync(base);
  } catch {
    return false;
  }
  if (isTempRootPath(cur)) return false;

  let childUid = 0;
  for (;;) {
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return false;
    }
    if (!st.isDirectory()) return false;
    const mode = st.mode & 0o7777;
    if (st.uid !== 0 && st.uid !== ROOT_TEST_UID) return false;
    const traversable = st.uid === ROOT_TEST_UID ? (mode & 0o100) !== 0 : (mode & 0o001) !== 0;
    if (!traversable) return false;
    if ((mode & 0o022) !== 0) {
      if ((mode & 0o1000) === 0) return false;
      if (childUid !== 0 && childUid !== ROOT_TEST_UID) return false;
    }
    if (cur === "/") return true;
    childUid = st.uid;
    cur = dirname(cur);
  }
}

function getSandboxParent(): string {
  if (!HOST_IS_ROOT) {
    mkdirSync(DEFAULT_SANDBOX_PARENT, { recursive: true });
    return DEFAULT_SANDBOX_PARENT;
  }
  if (rootSandboxParent && existsSync(rootSandboxParent)) {
    return rootSandboxParent;
  }
  for (const candidate of ["/var/cache", "/var/tmp", "/opt", "/home", "/"]) {
    if (!isSafeRootSandboxBase(candidate)) continue;
    try {
      const realBase = realpathSync(candidate);
      const dir = mkdtempSync(join(realBase, "browxai-install-sh-"));
      chmodSync(dir, 0o755);
      chownSync(dir, 0, 0);
      rootSandboxParent = dir;
      return dir;
    } catch {
      /* try next candidate */
    }
  }
  throw new Error("Could not create a root-safe sandbox parent outside temp roots");
}

function chownTree(target: string, uid: number, gid: number): void {
  const st = lstatSync(target);
  if (st.isSymbolicLink()) {
    lchownSync(target, uid, gid);
    return;
  }
  chownSync(target, uid, gid);
  if (st.isDirectory()) {
    for (const name of readdirSync(target)) {
      chownTree(join(target, name), uid, gid);
    }
  }
}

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

afterAll(() => {
  if (rootSandboxParent) {
    chmodTreeWritable(rootSandboxParent);
    rmSync(rootSandboxParent, { recursive: true, force: true });
    rootSandboxParent = null;
  }
});

/** Build a POSIX ustar `.tar.gz` buffer from `{ name, content, mode?, typeflag?, linkname? }` entries. */
function makeTarGz(
  entries: Array<{
    name: string;
    content?: string | Buffer;
    mode?: number;
    typeflag?: "0" | "1" | "2" | "5" | "6";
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

function makeNodeFixtureTarball(version: string, nodeScript: string): Buffer {
  return makeTarGz([
    {
      name: `browxai-${version}/bin/browxai`,
      mode: 0o755,
      content: `#!/bin/sh\nprintf 'browxai %s\\n' '${version}'\n`,
    },
    { name: `browxai-${version}/node/bin/node`, mode: 0o755, content: nodeScript },
  ]);
}

const NODE_OK = "#!/bin/sh\nprintf 'v26.15.1\\n'\n";
const nodeFails = (stderr: string, code = 127): string =>
  `#!/bin/sh\nprintf '%s\\n' '${stderr}' >&2\nexit ${code}\n`;
const LIBATOMIC_ERROR =
  "node: error while loading shared libraries: libatomic.so.1: cannot open shared object file: No such file or directory";

interface Sandbox {
  root: string;
  home: string;
  tmp: string;
  stubBin: string;
  releases: string;
  curlLog: string;
  ghArgvLog: string;
  localBin: string;
}

function createSandbox(opts?: {
  os?: string;
  arch?: string;
  withLocalBin?: boolean;
  withGh?: "pass" | "fail" | "unauth" | "old-gh" | "absent";
  withCurl?: boolean;
  stubBinMode?: number;
  stubUid?: number;
  tarMode?: "fail-tvzf" | "line-count-mismatch" | "link-to-line";
}): Sandbox {
  const sandboxParent = getSandboxParent();
  const root = realpathSync(mkdtempSync(join(sandboxParent, "install-sh-")));
  chmodSync(root, 0o755);
  sandboxes.push(root);

  const home = join(root, "home");
  const tmp = join(root, "tmp");
  const stubBin = join(root, "stub-bin");
  const releases = join(root, "releases");
  const curlLog = join(root, "curl.log");
  const ghArgvLog = join(root, "gh-argv.log");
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

  // Stub id when explicitly testing root or unowned uid refusal.
  if (opts?.stubUid !== undefined) {
    writeFileSync(
      join(stubBin, "id"),
      `#!/bin/sh
if [ "\${1:-}" = "-u" ]; then
  printf '%s\\n' '${opts.stubUid}'
else
  exec /usr/bin/id "$@"
fi
`,
      { mode: 0o755 },
    );
  }

  // Stub curl (reads fixture files from releases/, never touches network)
  if (opts?.withCurl !== false) {
    writeFileSync(
      join(stubBin, "curl"),
      `#!/bin/sh
set -eu
if [ "\${1:-}" = "--help" ]; then
  if [ "\${2:-}" = "tls" ] || [ "\${2:-}" = "all" ]; then
    if [ "\${STUB_CURL_NO_TLS13:-0}" != "1" ]; then
      printf ' --tlsv1.3  Use TLSv1.3 or greater\\n'
    fi
  fi
  exit 0
fi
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
if [ -n "\${STUB_CURL_RACE_FILE:-}" ]; then
  printf '#!/bin/sh\\necho raced\\n' >"\${STUB_CURL_RACE_FILE}"
  chmod 755 "\${STUB_CURL_RACE_FILE}"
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
  }

  if (opts?.tarMode) {
    const mode = opts.tarMode;
    writeFileSync(
      join(stubBin, "tar"),
      `#!/bin/sh
for a in "$@"; do
  if [ "$a" = "-tvzf" ]; then
    case '${mode}' in
      fail-tvzf)
        printf 'simulated tar -tvzf failure\\n' >&2
        exit 2
        ;;
      line-count-mismatch)
        printf -- '-rwxr-xr-x 0 root root 10 Jan 1 00:00 browxai-0.28.0/bin/browxai\\n'
        printf -- '-rwxr-xr-x 0 root root 10 Jan 1 00:00 injected-second-line\\n'
        exit 0
        ;;
      link-to-line)
        printf -- '-rw-r--r-- 0 root root 0 Jan 1 00:00 browxai-0.28.0/bin/browxai link to /etc/passwd\\n'
        exit 0
        ;;
    esac
  fi
done
exec /usr/bin/tar "$@"
`,
      { mode: 0o755 },
    );
  }

  if (opts?.withGh && opts.withGh !== "absent") {
    const mode = opts.withGh;
    writeFileSync(
      join(stubBin, "gh"),
      `#!/bin/sh
# Log exact argv separated by unit separator for exact assertion.
us=$(printf '\\037')
first=1
for arg in "$@"; do
  if [ "$first" -eq 1 ]; then
    printf '%s' "$arg" >>'${ghArgvLog}'
    first=0
  else
    printf '%s%s' "$us" "$arg" >>'${ghArgvLog}'
  fi
done
printf '\\n' >>'${ghArgvLog}'
if [ "\${1:-}" = "attestation" ] && [ "\${2:-}" = "verify" ] && [ "\${3:-}" = "--help" ]; then
  if [ '${mode}' = "old-gh" ]; then
    printf 'Usage: gh attestation verify <file> --repo <owner/repo>\\n'
  else
    printf 'Usage: gh attestation verify <file> --repo <owner/repo> --source-ref <ref>\\n'
  fi
  exit 0
fi
if [ "\${1:-}" = "auth" ] && [ "\${2:-}" = "status" ]; then
  if [ '${mode}' = "unauth" ]; then
    printf 'You are not logged into any GitHub hosts.\\n' >&2
    exit 1
  fi
  exit 0
fi
if [ '${mode}' = "pass" ]; then
  printf 'Verification succeeded\\n'
  exit 0
fi
printf 'Attestation does not match workflow pin\\n' >&2
exit 1
`,
      { mode: 0o755 },
    );
  }

  if (opts?.stubBinMode !== undefined) {
    chmodSync(stubBin, opts.stubBinMode);
  }

  return { root, home, tmp, stubBin, releases, curlLog, ghArgvLog, localBin };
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

/**
 * The system directories the installer sees on PATH. A host that ships a real
 * `gh` in /usr/bin or /bin (GitHub-hosted runners do) would make "gh is absent"
 * cases see it, so on such a host the system tools are exposed through a
 * directory of symlinks that leaves `gh` out. Hosts without a system `gh` keep
 * the plain directories.
 */
function systemPathDirs(sb: Sandbox): string[] {
  const dirs = ["/usr/bin", "/bin"];
  if (!dirs.some((d) => existsSync(join(d, "gh")))) return dirs;
  const filtered = join(sb.root, "sys-bin-no-gh");
  if (!existsSync(filtered)) {
    mkdirSync(filtered, { mode: 0o755 });
    const seen = new Set<string>();
    for (const dir of dirs) {
      for (const name of readdirSync(dir)) {
        if (name === "gh" || seen.has(name)) continue;
        seen.add(name);
        try {
          symlinkSync(join(dir, name), join(filtered, name));
        } catch {
          // A name that cannot be linked is not needed by the installer.
        }
      }
    }
    // Read-only, like /usr/bin: a writable user-owned directory on PATH would be
    // a place the installer may put the command link.
    chmodSync(filtered, 0o555);
  }
  return [filtered];
}

function runInstaller(
  sb: Sandbox,
  args: string[] = [],
  envExtra: Record<string, string | undefined> = {},
  scriptPath: string = INSTALL_SH,
): { status: number; stdout: string; stderr: string } {
  const pathParts = [
    ...(existsSync(sb.localBin) ? [sb.localBin] : []),
    sb.stubBin,
    ...systemPathDirs(sb),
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
  let effectiveScriptPath = scriptPath;
  if (HOST_IS_ROOT) {
    // Ensure the non-root child can read scripts/install.sh even when the
    // checked-out repository lives under a restricted root-owned directory.
    if (!scriptPath.startsWith(`${sb.root}/`)) {
      const stagedScript = join(sb.root, ".install-under-test.sh");
      copyFileSync(scriptPath, stagedScript);
      chmodSync(stagedScript, 0o755);
      effectiveScriptPath = stagedScript;
    }
    chownTree(sb.root, ROOT_TEST_UID, ROOT_TEST_GID);
  }
  const res = spawnSync("/bin/sh", [effectiveScriptPath, ...args], {
    env,
    encoding: "utf8",
    ...(HOST_IS_ROOT ? { uid: ROOT_TEST_UID, gid: ROOT_TEST_GID } : {}),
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

    it("enforces RFC 0024 section 15.2 shell hygiene, curl-only HTTPS, HUP trap, and embedded SHA slots", () => {
      const lines = src.trimEnd().split("\n");
      expect(lines[0]).toBe("#!/bin/sh");
      expect(lines[1]).toBe("set -eu");
      expect(lines[lines.length - 1]).toBe('main "$@"');

      expect(src).toContain('DEFAULT_SHA256_X64=""');
      expect(src).toContain('DEFAULT_SHA256_ARM64=""');
      expect(src).toContain(
        'ATTESTATION_WORKFLOW="kalebteccom/browxai/.github/workflows/release.yml"',
      );
      expect(src).toContain("umask 077");
      expect(src).toContain("mktemp -d");
      expect(src).toContain("trap 'cleanup_tmp' EXIT");
      expect(src).toContain("trap 'cleanup_tmp; exit 129' HUP");
      expect(src).toContain("trap 'cleanup_tmp; exit 130' INT");
      expect(src).toContain("trap 'cleanup_tmp; exit 143' TERM");
      expect(src).toContain("curl_tls_flag()");
      expect(src).toContain("--tlsv1.3");
      expect(src).toContain("--tlsv1.2");
      expect(src).toContain("curl --proto '=https' --proto-redir '=https' \"$_dl_tls\"");
      expect(src).toContain("--no-same-owner --no-same-permissions");

      // Never invokes sudo/su, eval, wget, insecure curl flags, or env URL overrides.
      const codeOnly = lines.filter((line) => !/^\s*#/.test(line)).join("\n");
      expect(codeOnly).not.toMatch(/(?:^|[;|&(])\s*sudo(?:\s|$)/m);
      expect(codeOnly).not.toMatch(/(?:^|[;|&(])\s*su(?:\s|$)/m);
      expect(codeOnly).not.toMatch(/(?:^|[;|&(])\s*eval(?:\s|$)/m);
      expect(codeOnly).not.toMatch(/(?:^|[;|&(])\s*wget(?:\s|$)/m);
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
    it("installs cleanly on Linux x64, passes exact gh attestation argv, links into ~/.local/bin, and cleans tmpdir", () => {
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

      // Verify curl flags.
      const curlInvocations = readFileSync(sb.curlLog, "utf8");
      expect(curlInvocations).toContain("--proto =https --proto-redir =https --tlsv1.3");

      // Verify EXACT gh invocations: --source-ref help probe, auth status with
      // --hostname github.com, then exact attestation verify argv.
      const ghCalls = readFileSync(sb.ghArgvLog, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => line.split(US));
      expect(ghCalls).toHaveLength(3);
      expect(ghCalls[0]).toEqual(["attestation", "verify", "--help"]);
      expect(ghCalls[1]).toEqual(["auth", "status", "--hostname", "github.com"]);
      expect(ghCalls[2]![0]).toBe("attestation");
      expect(ghCalls[2]![1]).toBe("verify");
      expect(ghCalls[2]![2]).toMatch(
        /browxai-install\.[^/]+\/browxai-0\.28\.0-linux-x64\.tar\.gz$/,
      );
      expect(ghCalls[2]!.slice(3)).toEqual([
        "--repo",
        "kalebteccom/browxai",
        "--signer-workflow",
        "kalebteccom/browxai/.github/workflows/release.yml",
        "--source-ref",
        "refs/tags/v0.28.0",
      ]);

      // Empty embedded SHA-256 prints the honest unpinned checksum warning.
      expect(res.stdout).toContain(EN["installer.checksum-unpinned"]);

      // Private temp dir must be cleaned up.
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("warns (does not fail) when gh auth status --hostname github.com fails, and prints stderr under --verbose", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "unauth" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));

      const res = runInstaller(sb, ["--verbose"]);
      expect(res.status, res.stderr + res.stdout).toBe(0);
      expect(res.stdout).toContain("SHA-256 matched");
      expect(res.stdout).toContain(EN["installer.provenance-unauthenticated"]);
      expect(res.stdout).toContain("You are not logged into any GitHub hosts.");
      expect(res.stdout).not.toContain(EN["installer.provenance-failed"]);

      const ghCalls = readFileSync(sb.ghArgvLog, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => line.split(US));
      expect(ghCalls).toEqual([
        ["attestation", "verify", "--help"],
        ["auth", "status", "--hostname", "github.com"],
      ]);
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("handles old gh lacking --source-ref: stops when unpinned, warns and continues when embedded SHA-256 is pinned", () => {
      const tar28 = makeFixtureTarball("0.28.0");
      const realSha28 = sha256Hex(tar28);
      const baseScript = readFileSync(INSTALL_SH, "utf8");

      // Without embedded pin -> stops cleanly and installs nothing.
      const sbUnpinned = createSandbox({ os: "Linux", arch: "x86_64", withGh: "old-gh" });
      stageRelease(sbUnpinned, "0.28.0", "x64", tar28);
      const unpinnedRes = runInstaller(sbUnpinned);
      expect(unpinnedRes.status).toBe(1);
      expect(unpinnedRes.stdout).toContain(EN["installer.provenance-gh-too-old-stop"]);
      expect(existsSync(join(sbUnpinned.home, ".local", "share", "browxai"))).toBe(false);
      expect(readdirSync(sbUnpinned.tmp)).toEqual([]);

      // With embedded pin -> warns and continues with pinned SHA-256.
      const sbPinned = createSandbox({ os: "Linux", arch: "x86_64", withGh: "old-gh" });
      writeFileSync(join(sbPinned.releases, "browxai-0.28.0-linux-x64.tar.gz"), tar28);
      const pinnedScript = join(sbPinned.root, "install-pinned-oldgh.sh");
      writeFileSync(
        pinnedScript,
        baseScript.replace('DEFAULT_SHA256_X64=""', `DEFAULT_SHA256_X64="${realSha28}"`),
        { mode: 0o755 },
      );
      const pinnedRes = runInstaller(sbPinned, [], {}, pinnedScript);
      expect(pinnedRes.status, pinnedRes.stdout + pinnedRes.stderr).toBe(0);
      expect(pinnedRes.stdout).toContain(EN["installer.provenance-gh-too-old"]);
      expect(pinnedRes.stdout).not.toContain(EN["installer.checksum-unpinned"]);
      expect(readdirSync(sbPinned.tmp)).toEqual([]);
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

    it("stops and deletes the download when authenticated gh provenance attestation fails", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "fail" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));

      const res = runInstaller(sb);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain(EN["installer.provenance-failed"]);
      expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("refuses root/sudo (id -u == 0, with container npm hint) and unowned $HOME before any download or write", () => {
      const rootSb = createSandbox({ os: "Linux", arch: "x86_64", stubUid: 0 });
      const rootRes = runInstaller(rootSb);
      expect(rootRes.status).toBe(1);
      expect(rootRes.stdout).toContain(EN["installer.root"]);
      expect(rootRes.stdout).toContain("In a container, install with npm instead.");
      expect(existsSync(rootSb.curlLog)).toBe(false);

      const unownedSb = createSandbox({ os: "Linux", arch: "x86_64", stubUid: 99999 });
      const unownedRes = runInstaller(unownedSb);
      expect(unownedRes.status).toBe(1);
      expect(unownedRes.stdout).toContain(EN["installer.home-not-owned"]);
      expect(existsSync(unownedSb.curlLog)).toBe(false);
    });

    it("requires curl and refuses cleanly when curl is absent", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withCurl: false });
      // Build a minimal PATH with essential POSIX tools and stub uname, but no curl.
      const noCurlBin = join(sb.root, "no-curl-bin");
      mkdirSync(noCurlBin, { mode: 0o755 });
      for (const tool of ["id", "stat", "tr", "awk", "sed", "ls", "dirname", "basename", "mkdir"]) {
        for (const dir of ["/usr/bin", "/bin"]) {
          if (existsSync(join(dir, tool))) {
            symlinkSync(join(dir, tool), join(noCurlBin, tool));
            break;
          }
        }
      }
      const res = runInstaller(sb, [], {
        PATH: [sb.localBin, sb.stubBin, noCurlBin].join(":"),
      });
      expect(res.status).toBe(1);
      expect(res.stdout).toContain(EN["installer.no-downloader"]);
    });

    it("uses embedded DEFAULT_SHA256_X64 without fetching .sha256, rejects mismatch, and fetches .sha256 for --version", () => {
      const tar28 = makeFixtureTarball("0.28.0");
      const tar27 = makeFixtureTarball("0.27.0");
      const realSha28 = sha256Hex(tar28);
      const baseScript = readFileSync(INSTALL_SH, "utf8");

      // 1. Embedded hash match: installs without fetching .sha256.
      const sbMatch = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      writeFileSync(join(sbMatch.releases, "browxai-0.28.0-linux-x64.tar.gz"), tar28);
      const pinnedScript = join(sbMatch.root, "install-pinned.sh");
      writeFileSync(
        pinnedScript,
        baseScript.replace('DEFAULT_SHA256_X64=""', `DEFAULT_SHA256_X64="${realSha28}"`),
        { mode: 0o755 },
      );
      const matchRes = runInstaller(sbMatch, [], {}, pinnedScript);
      expect(matchRes.status, matchRes.stdout + matchRes.stderr).toBe(0);
      expect(matchRes.stdout).toContain("SHA-256 matched");
      expect(matchRes.stdout).not.toContain(EN["installer.checksum-unpinned"]);
      expect(matchRes.stdout).not.toContain(EN["installer.checksum-version-unpinned"]);
      const curlLogMatch = readFileSync(sbMatch.curlLog, "utf8");
      expect(curlLogMatch).toContain("browxai-0.28.0-linux-x64.tar.gz");
      expect(curlLogMatch).not.toContain(".sha256");

      // 2. Embedded hash mismatch: refuses and deletes download.
      const sbBad = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      writeFileSync(join(sbBad.releases, "browxai-0.28.0-linux-x64.tar.gz"), tar28);
      const badPinned = join(sbBad.root, "install-bad-pin.sh");
      writeFileSync(
        badPinned,
        baseScript.replace('DEFAULT_SHA256_X64=""', `DEFAULT_SHA256_X64="${"f".repeat(64)}"`),
        { mode: 0o755 },
      );
      const badRes = runInstaller(sbBad, [], {}, badPinned);
      expect(badRes.status).toBe(1);
      expect(badRes.stdout).toContain(EN["installer.checksum-mismatch"]);
      expect(existsSync(join(sbBad.home, ".local", "share", "browxai"))).toBe(false);
      expect(readdirSync(sbBad.tmp)).toEqual([]);

      // 3. --version 0.27.0 ignores DEFAULT_VERSION's embedded hash, fetches .sha256,
      // and prints the explicit chosen-version unpinned warning.
      const sbOther = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(sbOther, "0.27.0", "x64", tar27);
      const otherRes = runInstaller(sbOther, ["--version", "0.27.0"], {}, pinnedScript);
      expect(otherRes.status, otherRes.stdout + otherRes.stderr).toBe(0);
      expect(otherRes.stdout).toContain(EN["installer.checksum-version-unpinned"]);
      expect(readFileSync(sbOther.curlLog, "utf8")).toContain(
        "browxai-0.27.0-linux-x64.tar.gz.sha256",
      );
    });

    it("refuses unsafe install tree ancestry and group/world-writable or unowned DATA_HOME", () => {
      // Group-writable DATA_HOME itself
      const sbGw = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      const gwData = join(sbGw.home, "shared-data");
      mkdirSync(gwData, { mode: 0o775 });
      chmodSync(gwData, 0o775);
      const gwRes = runInstaller(sbGw, [], { XDG_DATA_HOME: gwData });
      expect(gwRes.status).toBe(1);
      expect(gwRes.stdout).toContain(EN["installer.install-dir-unsafe"]);
      expect(existsSync(sbGw.curlLog)).toBe(false);

      // Group-writable parent of DATA_HOME
      const sbAnc = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      const teamDir = join(sbAnc.home, "team");
      mkdirSync(teamDir, { mode: 0o775 });
      chmodSync(teamDir, 0o775);
      const ancRes = runInstaller(sbAnc, [], { XDG_DATA_HOME: join(teamDir, "data") });
      expect(ancRes.status).toBe(1);
      expect(ancRes.stdout).toContain(EN["installer.install-dir-unsafe"]);
      expect(existsSync(sbAnc.curlLog)).toBe(false);

      // Unowned /tmp parent for XDG_DATA_HOME
      const sbTmp = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      const tmpRes = runInstaller(sbTmp, [], {
        XDG_DATA_HOME: "/tmp/browxai-unowned-parent-test",
      });
      expect(tmpRes.status).toBe(1);
      expect(tmpRes.stdout).toContain(EN["installer.install-dir-unsafe"]);
      expect(existsSync(sbTmp.curlLog)).toBe(false);
    });

    it("refuses shell metacharacters in HOME and XDG_DATA_HOME", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      const badValues = [
        '/tmp/a"b',
        "/tmp/a$b",
        "/tmp/a`id`",
        "/tmp/a\\b",
        "/tmp/a;id",
        "/tmp/a|id",
        "/tmp/a&id",
        "/tmp/a<b",
        "/tmp/a>b",
        "/tmp/a:b",
        "/tmp/a\tb",
        "/tmp/a\nb",
      ];
      for (const bad of badValues) {
        const xdgRes = runInstaller(sb, [], { XDG_DATA_HOME: bad });
        expect(xdgRes.status, `XDG_DATA_HOME=${JSON.stringify(bad)}`).toBe(1);
        expect(xdgRes.stdout).toContain(EN["installer.unsafe-path"]);
      }
      for (const badHome of ["/tmp/bad$(id)", "/tmp/home:extra"]) {
        const homeRes = runInstaller(sb, [], { HOME: badHome });
        expect(homeRes.status, `HOME=${JSON.stringify(badHome)}`).toBe(1);
        expect(homeRes.stdout).toContain(EN["installer.unsafe-path"]);
      }
      expect(existsSync(sb.curlLog)).toBe(false);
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

      // Valid absolute XDG_DATA_HOME owned by user is respected.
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

    it("rejects unsafe archive paths, hardlinks, FIFOs, unsafe/ambiguous symlinks, and tar -tvzf failures", () => {
      const unsafeArchives: Array<{ label: string; buf: Buffer }> = [
        {
          label: "absolute path",
          buf: makeTarGz([{ name: "/tmp/browxai-escape", content: "x\n" }]),
        },
        {
          label: "leading ..",
          buf: makeTarGz([{ name: "../browxai-escape", content: "x\n" }]),
        },
        {
          label: "nested ..",
          buf: makeTarGz([{ name: "a/../../escape", content: "x\n" }]),
        },
        {
          label: "hardlink",
          buf: makeTarGz([
            { name: "bin/a", content: "x\n" },
            { name: "bin/b", typeflag: "1", linkname: "bin/a" },
          ]),
        },
        {
          label: "FIFO",
          buf: makeTarGz([{ name: "bin/pipe", typeflag: "6", mode: 0o644 }]),
        },
        {
          label: "unsafe symlink target",
          buf: makeTarGz([{ name: "bin/link", typeflag: "2", linkname: "../outside" }]),
        },
        {
          label: "ambiguous symlink name containing arrow",
          buf: makeTarGz([{ name: "bin/a -> b", typeflag: "2", linkname: "c" }]),
        },
      ];
      for (const tc of unsafeArchives) {
        const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
        stageRelease(sb, "0.28.0", "x64", tc.buf);

        const res = runInstaller(sb);
        expect(res.status, `expected refusal for ${tc.label}`).toBe(1);
        expect(res.stdout, tc.label).toContain(EN["installer.archive-unsafe"]);
        expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
        expect(readdirSync(sb.tmp)).toEqual([]);
      }

      // Fail closed when tar -tvzf fails, when -tzf/-tvzf line counts differ, or
      // when bsdtar/busybox emits a " link to " hardlink line.
      const sbTv = createSandbox({
        os: "Linux",
        arch: "x86_64",
        withGh: "absent",
        tarMode: "fail-tvzf",
      });
      stageRelease(sbTv, "0.28.0", "x64", makeFixtureTarball("0.28.0"));
      const tvRes = runInstaller(sbTv);
      expect(tvRes.status).toBe(1);
      expect(tvRes.stdout).toContain(EN["installer.archive-invalid"]);
      expect(existsSync(join(sbTv.home, ".local", "share", "browxai"))).toBe(false);

      const sbMismatch = createSandbox({
        os: "Linux",
        arch: "x86_64",
        withGh: "absent",
        tarMode: "line-count-mismatch",
      });
      stageRelease(sbMismatch, "0.28.0", "x64", makeFixtureTarball("0.28.0"));
      const mmRes = runInstaller(sbMismatch);
      expect(mmRes.status).toBe(1);
      expect(mmRes.stdout).toContain(EN["installer.archive-unsafe"]);
      expect(existsSync(join(sbMismatch.home, ".local", "share", "browxai"))).toBe(false);

      const sbLinkTo = createSandbox({
        os: "Linux",
        arch: "x86_64",
        withGh: "absent",
        tarMode: "link-to-line",
      });
      stageRelease(sbLinkTo, "0.28.0", "x64", makeFixtureTarball("0.28.0"));
      const ltRes = runInstaller(sbLinkTo);
      expect(ltRes.status).toBe(1);
      expect(ltRes.stdout).toContain(EN["installer.archive-unsafe"]);
      expect(existsSync(join(sbLinkTo.home, ".local", "share", "browxai"))).toBe(false);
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

    it("prints an honest installed-but-not-linked message and export line when step 5 linking fails", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));
      const racedFile = join(sb.localBin, "browxai");

      // Race: file appears at localBin/browxai during download (after step 1 precheck).
      const res = runInstaller(sb, [], { STUB_CURL_RACE_FILE: racedFile });
      expect(res.status).toBe(1);
      expect(res.stdout).not.toContain("Nothing was changed.");
      expect(res.stdout).toContain(
        "Installed browxai 0.28.0 in ~/.local/share/browxai, but could not create the command link.",
      );
      expect(res.stdout).toContain('export PATH="$HOME/.local/share/browxai/bin:$PATH"');
      expect(readFileSync(racedFile, "utf8")).toContain("echo raced");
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

    it("checks verify_link_dir_for_write in step 1 before downloading anything", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));
      // Stub stat that reports localBin as 0755 during probe_one_entry, then
      // 0775 on the step-1 verify_link_dir_for_write precheck, proving step 1
      // refuses BEFORE invoking curl.
      const countFile = join(sb.root, "stat-count");
      writeFileSync(countFile, "0\n");
      writeFileSync(
        join(sb.stubBin, "stat"),
        `#!/bin/sh
real_stat=/usr/bin/stat
[ ! -x "$real_stat" ] && real_stat=/bin/stat
last=""
for a in "$@"; do last="$a"; done
if [ "$last" = '${sb.localBin}' ]; then
  n=$(cat '${countFile}')
  n=$((n + 1))
  printf '%s\\n' "$n" >'${countFile}'
  if [ "$n" -ge 2 ]; then
    uid=$(id -u)
    printf '%s 775\\n' "$uid"
    exit 0
  fi
fi
exec "$real_stat" "$@"
`,
        { mode: 0o755 },
      );

      const res = runInstaller(sb);
      expect(res.status).toBe(1);
      expect(res.stdout).toContain(EN["installer.link-dir-unsafe"]);
      expect(existsSync(sb.curlLog)).toBe(false);
      expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
    });

    it("swaps current atomically without nesting on a same-version reinstall and cleans staging clutter", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(sb, "0.28.0", "x64", makeFixtureTarball("0.28.0"));

      // Simulate a partial/broken 0.28.0 install where versions/0.28.0 + current exist
      // but bin/browxai is missing.
      const instDir = join(sb.home, ".local", "share", "browxai");
      const oldVerDir = join(instDir, "versions", "0.28.0");
      mkdirSync(oldVerDir, { recursive: true });
      writeFileSync(join(instDir, ".browxai-managed"), "");
      writeFileSync(join(oldVerDir, "stale.txt"), "old\n");
      symlinkSync("versions/0.28.0", join(instDir, "current"));

      const res = runInstaller(sb);
      expect(res.status, res.stdout + res.stderr).toBe(0);

      // Old dir was removed after switching current atomically to the fresh dir.
      expect(existsSync(oldVerDir)).toBe(false);
      const activeDir = realpathSync(join(instDir, "current"));
      expect(existsSync(join(activeDir, "bin", "browxai"))).toBe(true);
      expect(readFileSync(join(activeDir, ".version"), "utf8").trim()).toBe("0.28.0");
      expect(existsSync(join(activeDir, "stale.txt"))).toBe(false);

      // Exactly one live version dir and zero .tmp/.old clutter.
      const versionEntries = readdirSync(join(instDir, "versions"));
      expect(versionEntries).toHaveLength(1);
      expect(versionEntries[0]).toMatch(/^0\.28\.0\.\d+$/);
      expect(
        execFileSync(join(sb.localBin, "browxai"), ["--version"], { encoding: "utf8" }).trim(),
      ).toBe("browxai 0.28.0");

      // Re-running again recognizes 0.28.0 via .version and reports already installed.
      rmSync(sb.curlLog, { force: true });
      const rerun = runInstaller(sb);
      expect(rerun.status).toBe(0);
      expect(rerun.stdout).toContain("browxai 0.28.0 is already installed.");
      expect(existsSync(sb.curlLog)).toBe(false);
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

    it("refuses an install whose bundled node cannot load libatomic and leaves nothing behind", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(
        sb,
        "0.28.0",
        "x64",
        makeNodeFixtureTarball("0.28.0", nodeFails(LIBATOMIC_ERROR)),
      );

      const res = runInstaller(sb, ["--version", "0.28.0"]);
      expect(res.status).not.toBe(0);
      expect(res.stdout).toContain(EN["installer.node-library-atomic"]);
      expect(res.stdout).toContain("libatomic1");
      expect(res.stdout).toContain("libatomic.so.1");
      expect(res.stdout).not.toContain("Installed browxai");
      expect(res.stdout).not.toContain("Linked browxai");
      expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
      expect(existsSync(join(sb.localBin, "browxai"))).toBe(false);
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("keeps the previous install untouched when the new version's node cannot start", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(sb, "0.27.0", "x64", makeNodeFixtureTarball("0.27.0", NODE_OK));
      stageRelease(
        sb,
        "0.28.0",
        "x64",
        makeNodeFixtureTarball("0.28.0", nodeFails(LIBATOMIC_ERROR)),
      );

      const first = runInstaller(sb, ["--version", "0.27.0"]);
      expect(first.status, first.stdout + first.stderr).toBe(0);
      const dir = join(sb.home, ".local", "share", "browxai");

      const res = runInstaller(sb, ["--version", "0.28.0"]);
      expect(res.status).not.toBe(0);
      expect(res.stdout).toContain(EN["installer.node-library-atomic"]);
      expect(res.stdout).not.toContain("Upgraded browxai");
      expect(readlinkSync(join(dir, "current"))).toBe("versions/0.27.0");
      expect(readdirSync(join(dir, "versions"))).toEqual(["0.27.0"]);
      expect(existsSync(join(dir, ".browxai-managed"))).toBe(true);
      expect(
        execFileSync(join(sb.localBin, "browxai"), ["--version"], { encoding: "utf8" }).trim(),
      ).toBe("browxai 0.27.0");
      expect(readdirSync(sb.tmp)).toEqual([]);
    });

    it("names another missing shared library and installs nothing", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(
        sb,
        "0.28.0",
        "x64",
        makeNodeFixtureTarball(
          "0.28.0",
          nodeFails(
            "node: error while loading shared libraries: libfoo.so.2: cannot open shared object file",
          ),
        ),
      );
      const res = runInstaller(sb, ["--version", "0.28.0"]);
      expect(res.status).not.toBe(0);
      expect(res.stdout).toContain(
        EN["installer.node-library-missing"].replace("{library}", "libfoo.so.2"),
      );
      expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
    });

    it("fails the install with node's own message when the node fails for another reason", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(
        sb,
        "0.28.0",
        "x64",
        makeNodeFixtureTarball("0.28.0", nodeFails("node: Illegal instruction", 132)),
      );
      const res = runInstaller(sb, ["--version", "0.28.0"]);
      expect(res.status).not.toBe(0);
      expect(res.stdout).toContain(EN["installer.node-wont-start"]);
      expect(res.stdout).toContain("node: Illegal instruction");
      expect(res.stdout).not.toContain("Installed browxai");
      expect(existsSync(join(sb.home, ".local", "share", "browxai"))).toBe(false);
    });

    it("speaks Spanish when the bundled node cannot start", () => {
      const sb = createSandbox({ os: "Linux", arch: "x86_64", withGh: "absent" });
      stageRelease(
        sb,
        "0.28.0",
        "x64",
        makeNodeFixtureTarball("0.28.0", nodeFails(LIBATOMIC_ERROR)),
      );
      const res = runInstaller(sb, ["--version", "0.28.0", "--lang", "es"]);
      expect(res.status).not.toBe(0);
      expect(res.stdout).toContain(ES["installer.node-library-atomic"]);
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
