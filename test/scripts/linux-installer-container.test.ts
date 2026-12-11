// Static checks for the Linux installer container test (RFC 0026, slice N4): the
// scripts parse, they start and remove one named container and nothing else, the stub
// gh refuses the arguments install.sh must not send, and the --signer-workflow value
// in scripts/install.sh has the shape `gh attestation verify --help` documents. The
// container run itself happens in .github/workflows/linux-artifact-dry-run.yml.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO } from "./_linux-artifact-fixture.js";

const DIR = join(REPO, "test/scripts");
const ORCHESTRATOR = join(DIR, "linux-installer-container.sh");
const HARNESS = join(DIR, "linux-installer-container");
const IN_CONTAINER = join(HARNESS, "run-in-container.sh");
const STUB_GH = join(HARNESS, "gh");
const SIGNER_CHECK = join(DIR, "check-signer-workflow.sh");
const WORKFLOW = join(REPO, ".github/workflows/linux-artifact-dry-run.yml");

const text = (p: string) => readFileSync(p, "utf8");
const codeLines = (p: string) =>
  text(p)
    .split("\n")
    .filter((l) => !/^\s*#/.test(l));

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(cmd, args, {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("the container scripts", () => {
  it("parse", () => {
    for (const f of [ORCHESTRATOR, IN_CONTAINER, SIGNER_CHECK]) {
      expect(run("bash", ["-n", f]).code, f).toBe(0);
    }
    expect(run("sh", ["-n", STUB_GH]).code).toBe(0);
  });

  it("start one named container and remove only that name", () => {
    const docker = codeLines(ORCHESTRATOR).filter((l) => /\bdocker\b/.test(l));
    expect(docker.map((l) => l.trim())).toEqual([
      'docker rm -f "$CONTAINER" >/dev/null 2>&1 || true',
      'docker run --name "$CONTAINER" \\',
    ]);
    expect(text(ORCHESTRATOR)).toMatch(/^CONTAINER="browxai-n4-\$\$-\$\(date \+%s\)"$/m);
  });

  it("never lists, prunes, matches or bulk-removes containers, images or volumes", () => {
    for (const f of [ORCHESTRATOR, IN_CONTAINER, STUB_GH, SIGNER_CHECK, WORKFLOW]) {
      const code = codeLines(f).join("\n");
      expect(code, f).not.toMatch(
        /docker\s+(ps|container|image|volume|network|system|stop|kill|ls)\b/,
      );
      expect(code, f).not.toMatch(/\bprune\b/);
      expect(code, f).not.toMatch(/\bxargs\b/);
      expect(code, f).not.toMatch(/docker\s+rm\b(?![^\n]*"\$CONTAINER")/);
      expect(code, f).not.toMatch(/--filter\b/);
    }
    // Nothing outside the orchestrator may call docker at all.
    for (const f of [IN_CONTAINER, STUB_GH, SIGNER_CHECK, WORKFLOW]) {
      expect(codeLines(f).join("\n"), f).not.toMatch(/\bdocker\b/);
    }
  });

  it("pins the container image by digest", () => {
    const m = text(ORCHESTRATOR).match(/^IMAGE="([^"]+)"$/m);
    expect(m, "no IMAGE=... line in the orchestrator").not.toBeNull();
    // PIN NEEDED when this fails: the image reference has no digest. Take the
    // multi-arch index digest of the tag and write image:tag@sha256:<64 hex>.
    expect(m![1]).toMatch(/^[a-z0-9./-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$/);
  });

  it("runs the installer unmodified: no copy, no sed and no origin override", () => {
    const orchestrator = codeLines(ORCHESTRATOR).join("\n");
    expect(orchestrator).toContain('-v "$INSTALLER:/opt/installer/install.sh:ro"');
    const inside = codeLines(IN_CONTAINER).join("\n");
    expect(inside).not.toMatch(/\b(sed|awk|perl)\b[^\n]*install\.sh/);
    expect(inside).not.toMatch(/RELEASE_ORIGIN|ATTESTATION_/);
    // The stamped installer comes from stage-installer.sh, not from an edit here.
    expect(orchestrator).toContain("scripts/linux/stage-installer.sh");
  });

  it("scopes every removal in the container to its own directories", () => {
    const removals = codeLines(IN_CONTAINER).filter((l) => /\brm\b/.test(l));
    expect(removals).toEqual([]);
  });

  it("covers every outcome RFC 0026 section 10.2 lists", () => {
    const t = text(IN_CONTAINER);
    for (const needle of [
      "--dry-run",
      "browxai --version",
      "doctor --json",
      "runtime status",
      "is already installed",
      "upgrade from",
      "corrupted tarball",
      "install without libatomic",
      "apt-get install -y -qq --no-install-recommends libatomic1",
      "failed provenance",
      "no gh on PATH",
      "stamped installer",
    ]) {
      expect(t, needle).toContain(needle);
    }
  });
});

describe("the stub gh", () => {
  const WF = "kalebteccom/browxai/.github/workflows/release.yml";
  const dir = mkdtempSync(join(tmpdir(), "bx-stub-gh-"));
  const log = join(dir, "gh.log");
  const art = join(dir, "browxai-1.2.3-linux-x64.tar.gz");
  writeFileSync(art, "x");
  writeFileSync(log, "");
  const env = { GH_STUB_LOG: log, GH_STUB_VERSION: "1.2.3" };
  const verify = (over: Partial<Record<string, string>> = {}, mode = "pass") =>
    run(
      "sh",
      [
        STUB_GH,
        "attestation",
        "verify",
        over.file ?? art,
        "--repo",
        over.repo ?? "kalebteccom/browxai",
        "--signer-workflow",
        over.workflow ?? WF,
        "--source-ref",
        over.ref ?? "refs/tags/v1.2.3",
      ],
      { ...env, GH_STUB_MODE: mode },
    );

  it("documents the flags install.sh looks for and answers auth status", () => {
    const help = run("sh", [STUB_GH, "attestation", "verify", "--help"], env);
    expect(help.code).toBe(0);
    expect(help.out).toContain("--source-ref");
    expect(help.out).toContain("[host/]<owner>/<repo>/<path>/<to>/<workflow>");
    expect(run("sh", [STUB_GH, "auth", "status", "--hostname", "github.com"], env).code).toBe(0);
  });

  it("accepts the arguments the release pins, with and without a host", () => {
    expect(verify().code).toBe(0);
    expect(verify({ workflow: `github.com/${WF}` }).code).toBe(0);
  });

  it("refuses a URL scheme, another repo, workflow or ref, and a missing file", () => {
    expect(verify({ workflow: `https://github.com/${WF}` }).code).toBe(64);
    expect(verify({ repo: "someone/else" }).code).toBe(64);
    expect(verify({ workflow: "kalebteccom/browxai/.github/workflows/other.yml" }).code).toBe(64);
    expect(verify({ ref: "refs/heads/main" }).code).toBe(64);
    expect(verify({ ref: "refs/tags/v9.9.9" }).code).toBe(64);
    expect(verify({ file: join(dir, "missing.tar.gz") }).code).toBe(64);
  });

  it("fails verification on request and logs every call", () => {
    expect(verify({}, "fail").code).toBe(1);
    expect(readFileSync(log, "utf8")).toContain(`--signer-workflow ${WF}`);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("scripts/install.sh --signer-workflow value", () => {
  it("passes the check with the real installer", () => {
    const r = run("bash", [SIGNER_CHECK, "--skip-gh"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("kalebteccom/browxai/.github/workflows/release.yml");
  });

  it("has no URL scheme, the form gh attestation verify --help documents", () => {
    const m = text(join(REPO, "scripts/install.sh")).match(/^ATTESTATION_WORKFLOW="([^"]+)"$/m);
    expect(m?.[1]).toBeDefined();
    expect(m![1]).not.toContain("://");
    expect(m![1]).toMatch(
      /^([a-z0-9.-]+\.[a-z]+\/)?[^/]+\/[^/]+\/\.github\/workflows\/release\.yml$/i,
    );
  });

  it("rejects an https:// prefix, a wrong repo and a missing workflow file", () => {
    const dir = mkdtempSync(join(tmpdir(), "bx-signer-"));
    try {
      const real = text(join(REPO, "scripts/install.sh"));
      const variant = (name: string, from: string, to: string) => {
        const f = join(dir, name);
        writeFileSync(f, real.replace(from, to));
        return run("bash", [SIGNER_CHECK, "--skip-gh", "--installer", f]);
      };
      const good = 'ATTESTATION_WORKFLOW="kalebteccom/browxai/.github/workflows/release.yml"';
      const scheme = variant(
        "scheme.sh",
        good,
        'ATTESTATION_WORKFLOW="https://github.com/kalebteccom/browxai/.github/workflows/release.yml"',
      );
      expect(scheme.code).toBe(1);
      expect(scheme.err).toContain("URL scheme");
      expect(
        variant("repo.sh", good, 'ATTESTATION_WORKFLOW="other/repo/.github/workflows/release.yml"')
          .code,
      ).toBe(1);
      expect(
        variant(
          "file.sh",
          good,
          'ATTESTATION_WORKFLOW="kalebteccom/browxai/.github/workflows/nope.yml"',
        ).code,
      ).toBe(1);
      // The host form gh also takes is fine.
      expect(
        variant(
          "host.sh",
          good,
          'ATTESTATION_WORKFLOW="github.com/kalebteccom/browxai/.github/workflows/release.yml"',
        ).code,
      ).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("check-doctor.py", () => {
  const CHECK = join(HARNESS, "check-doctor.py");
  const have = spawnSync("python3", ["--version"]).status === 0;
  const RUNTIME = {
    name: "runtime",
    ok: true,
    info: true,
    detail: "Linux release tarball (1.2.3). Upgrade by re-running install.sh.",
  };
  const NODE = { name: "node", ok: true, detail: "v26.13.1" };
  // The rows an installed tarball prints: no `build` row, and a sandbox row that fails
  // in a bare container.
  const OTHERS = [
    { name: "macos-app", ok: true, info: true, detail: "not running from the signed Browxai app." },
    { name: "workspace", ok: true, detail: "/home/h1/.browxai (writable)" },
    { name: "chromium-sandbox", ok: false, detail: "user namespaces are off" },
    { name: "chrome", ok: true, warn: true, detail: "no Google Chrome" },
  ];

  function check(doc: unknown, version = "1.2.3") {
    const dir = mkdtempSync(join(tmpdir(), "bx-doctor-"));
    try {
      const file = join(dir, "doctor.json");
      writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
      return run("python3", ["-I", CHECK, file, version]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it.skipIf(!have)("passes the rows of an installed tarball that has no build row", () => {
    const r = check({ version: "1.2.3", ok: false, checks: [NODE, RUNTIME, ...OTHERS] });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("info row chromium-sandbox: NOT OK");
    expect(r.out).toContain("info row chrome: ok (warn)");
    expect(r.out).not.toContain("row build");
  });

  it.skipIf(!have)("prints a build row when there is one and never fails on it", () => {
    const r = check({ checks: [NODE, RUNTIME, { name: "build", ok: false, detail: "x" }] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("info row build: NOT OK");
  });

  it.skipIf(!have)("fails with one plain line when a required row is missing or wrong", () => {
    const cases: Array<[unknown, string]> = [
      [{ checks: [NODE, ...OTHERS] }, "no runtime row"],
      [{ checks: [RUNTIME, ...OTHERS] }, "no node row"],
      [
        { checks: [NODE, { ...RUNTIME, detail: "not running from a browxai runtime." }] },
        "runtime row says",
      ],
      [{ checks: [NODE, { ...RUNTIME, ok: false }] }, "runtime row is not ok"],
      [{ checks: [NODE, { ...RUNTIME, enable: "browxai runtime install" }] }, "still suggests"],
      [{ checks: [{ ...NODE, ok: false }, RUNTIME] }, "node row is not ok"],
      [{ rows: [] }, "no checks list"],
      ["not json", "cannot read doctor JSON"],
    ];
    for (const [doc, message] of cases) {
      const r = check(doc);
      expect(r.code, message).toBe(1);
      expect(r.err, message).toContain(message);
      expect(r.err).not.toContain("Traceback");
      expect(r.err.trim().split("\n")).toHaveLength(1);
    }
  });

  it.skipIf(!have)("skips entries that are not rows", () => {
    expect(check({ checks: [null, 3, { ok: true }, NODE, RUNTIME] }).code).toBe(0);
  });

  it.skipIf(!have)("checks the version the install reports", () => {
    expect(check({ checks: [NODE, RUNTIME] }, "9.9.9").code).toBe(1);
  });

  it("does not index a row that may be missing, here or in the container script", () => {
    const py = text(CHECK);
    expect(py).not.toMatch(/\brows\[/);
    expect(py).not.toMatch(/\b(doc|row|runtime|node)\["/);
    const sh = text(IN_CONTAINER);
    expect(sh).toContain('python3 -I /harness/check-doctor.py /tmp/doctor.json "$VERSION"');
    expect(sh).not.toMatch(/python3[^\n]*<<'?PY/);
    expect(sh).not.toMatch(/rows\[/);
  });

  it("gives the stub gh the tag of the version each install asks for", () => {
    const sh = text(IN_CONTAINER);
    expect(sh).toContain('GH_STUB_VERSION="${GH_VERSION:-$VERSION}"');
    expect(sh).toMatch(
      /GH_VERSION="\$PREV"\nrun_installer \/home\/h2 "\$INSTALLER" --version "\$PREV"/,
    );
  });
});
