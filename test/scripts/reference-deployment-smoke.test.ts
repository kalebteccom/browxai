// Static checks for the reference container deployment (roadmap item 8): the compose
// file keeps the documented safe defaults and names no secret or `latest` tag, the
// Dockerfile base is pinned by digest, the smoke script starts and removes one named
// container and nothing else, and the doctor row reader fails with one plain line.
// The container run itself happens in .github/workflows/reference-deployment-smoke.yml.

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { REPO } from "./_linux-artifact-fixture.js";

const DIR = join(REPO, "test/scripts");
const SMOKE = join(DIR, "reference-deployment-smoke.sh");
const HARNESS = join(DIR, "reference-deployment-smoke");
const IN_CONTAINER = join(HARNESS, "run-in-container.sh");
const CHECK_DOCTOR = join(HARNESS, "check-doctor.mjs");
const SNAPSHOT_PAGE = join(HARNESS, "snapshot-page.mjs");
const COMPOSE = join(REPO, "deploy/compose.yaml");
const DOCKERFILE = join(REPO, "deploy/Dockerfile");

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

interface Service {
  image: string;
  build: { context: string; args: Record<string, string> };
  user: string;
  init: boolean;
  read_only: boolean;
  tmpfs: string[];
  volumes: string[];
  cap_drop: string[];
  cap_add?: string[];
  security_opt: string[];
  pids_limit: number;
  mem_limit: string;
  shm_size: string;
  logging: { driver: string; options: Record<string, string> };
  privileged?: boolean;
  ports?: string[];
  entrypoint: string[];
  command: string[];
  environment: Record<string, string>;
}

const compose = parse(text(COMPOSE)) as {
  services: Record<string, Service>;
  volumes: Record<string, unknown>;
};
const service = compose.services.browxai as Service;

describe("deploy/compose.yaml", () => {
  it("runs one service and one named volume", () => {
    expect(Object.keys(compose.services)).toEqual(["browxai"]);
    expect(Object.keys(compose.volumes)).toEqual(["workspace"]);
  });

  it("keeps the documented safe defaults", () => {
    expect(service.user).toBe("pwuser");
    expect(service.read_only).toBe(true);
    expect(service.init).toBe(true);
    expect(service.cap_drop).toEqual(["ALL"]);
    expect(service.cap_add).toBeUndefined();
    expect(service.security_opt).toEqual(["no-new-privileges:true"]);
    expect(service.privileged).toBeUndefined();
    expect(service.tmpfs).toEqual(["/tmp:noexec,nosuid,nodev,size=512m,mode=1777"]);
    expect(service.volumes).toEqual(["workspace:/workspace"]);
  });

  it("limits processes, memory, shared memory and log size", () => {
    expect(service.pids_limit).toBe(512);
    expect(service.mem_limit).toBe("2g");
    expect(service.shm_size).toBe("1g");
    expect(service.logging).toEqual({ driver: "local", options: { "max-size": "10m" } });
  });

  it("mounts the scratch directory with noexec, nosuid and nodev", () => {
    for (const t of service.tmpfs) {
      for (const opt of ["noexec", "nosuid", "nodev"]) expect(t, t).toContain(opt);
    }
  });

  it("says plainly what the off sandbox exposes and what to do about it", () => {
    const t = text(COMPOSE);
    for (const needle of [
      "same user as",
      "browxai.sock",
      "169.254.169.254",
      "other compose services",
      "bounds only the escape to the host",
      "no route to internal services",
      "only the capabilities the job",
    ]) {
      expect(t.replace(/\n\s*#\s*/g, " "), needle).toContain(needle);
    }
  });

  it("publishes no port and mounts nothing from the host", () => {
    expect(service.ports).toBeUndefined();
    for (const v of service.volumes) expect(v).not.toMatch(/^[./~]|docker\.sock/);
    expect(text(COMPOSE)).not.toMatch(/network_mode|docker\.sock|pid:|ipc:|devices:/);
  });

  it("serves the socket in the workspace volume with the default capabilities", () => {
    expect(service.entrypoint).toEqual(["browxai"]);
    expect(service.command).toEqual(["serve", "--socket", "/workspace/browxai.sock"]);
    expect(service.environment.BROWX_CAPABILITIES).toBe("read,navigation,action,human");
    expect(service.environment.BROWX_SOCKET).toBe("/workspace/browxai.sock");
    expect(service.environment.BROWX_HEADLESS).toBe("1");
    expect(service.environment.BROWX_CHANNEL).toBe("chromium");
    expect(service.environment.BROWX_WORKSPACE).toBe("/workspace");
  });

  it("states the Chromium sandbox setting on purpose", () => {
    expect(service.environment.BROWX_CHROMIUM_SANDBOX).toBe("off");
  });

  it("names no secret, no token and no latest tag", () => {
    const code = codeLines(COMPOSE).join("\n");
    expect(code).not.toMatch(/\blatest\b/);
    expect(code).not.toMatch(/(TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL)/i);
    expect(code).not.toMatch(/BROWX_CAPABILITIES:[^\n]*(eval|secrets|credentials|self-approval)/);
    expect(service.image).toContain("${BROWXAI_VERSION:?");
    expect(service.build.args.BROWXAI_VERSION).toContain("${BROWXAI_VERSION:?");
  });

  it("builds from the Dockerfile next to it", () => {
    expect(service.build.context).toBe(".");
    expect(existsSync(join(REPO, "deploy", service.build.context, "Dockerfile"))).toBe(true);
  });
});

describe("deploy/Dockerfile", () => {
  const dockerfile = text(DOCKERFILE);

  it("pins the Playwright base by tag and multi-arch digest", () => {
    const from = dockerfile.match(/^FROM (\S+)$/m);
    expect(from, "no FROM line").not.toBeNull();
    // PIN NEEDED when this fails: take the index digest of the tag from the registry
    // and write image:tag@sha256:<64 hex>.
    expect(from![1]).toMatch(
      /^mcr\.microsoft\.com\/playwright:v\d+\.\d+\.\d+-noble@sha256:[0-9a-f]{64}$/,
    );
  });

  it("keeps the base tag on the playwright-core pin", () => {
    const pkg = JSON.parse(text(join(REPO, "package.json"))) as {
      dependencies: Record<string, string>;
    };
    const pin = pkg.dependencies["playwright-core"];
    expect(dockerfile).toContain(`playwright:v${pin}-noble@sha256:`);
  });

  it("requires the browxai version as a build argument and puts the command on PATH", () => {
    expect(dockerfile).toMatch(/^ARG BROWXAI_VERSION$/m);
    expect(dockerfile).not.toMatch(/^ARG BROWXAI_VERSION=/m);
    expect(dockerfile).not.toMatch(/\blatest\b/);
    const check = dockerfile.match(
      /^RUN test -n "\$BROWXAI_VERSION" \|\| \{ echo "([^"]+)" >&2; exit 1; \}$/m,
    );
    expect(check, "no RUN test -n check").not.toBeNull();
    expect(check![1]).toContain("--build-arg BROWXAI_VERSION=X.Y.Z");
    expect(dockerfile.indexOf("RUN test -n")).toBeLessThan(dockerfile.indexOf("RUN npm install"));
    expect(dockerfile).toContain(
      'npm install --ignore-scripts --no-save "browxai@${BROWXAI_VERSION}"',
    );
    expect(dockerfile).toContain('ENV PATH="/home/pwuser/node_modules/.bin:${PATH}"');
    expect(dockerfile).toMatch(/^USER pwuser$/m);
  });
});

describe("the smoke scripts", () => {
  it("parse", () => {
    for (const f of [SMOKE, IN_CONTAINER]) expect(run("bash", ["-n", f]).code, f).toBe(0);
    for (const f of [CHECK_DOCTOR, SNAPSHOT_PAGE]) {
      expect(run(process.execPath, ["--check", f]).code, f).toBe(0);
    }
  });

  it("start one named container and remove only that name", () => {
    const docker = codeLines(SMOKE)
      .filter((l) => /\bdocker\b/.test(l))
      .map((l) => l.trim());
    expect(docker).toEqual([
      'command -v docker >/dev/null 2>&1 || die "docker is not installed"',
      'docker rm -f "$CONTAINER" >/dev/null 2>&1 || true',
      "if docker compose version >/dev/null 2>&1; then",
      'BROWXAI_VERSION="$VERSION" docker compose -f "$REPO/deploy/compose.yaml" config --quiet \\',
      'note "the docker compose plugin is missing, so deploy/compose.yaml is not parsed"',
      'docker build --build-arg "BROWXAI_VERSION=$VERSION" -t "$IMAGE" "$REPO/deploy" \\',
      'if ! docker run --name "$CONTAINER" \\',
    ]);
    expect(text(SMOKE)).toMatch(/^CONTAINER="browxai-ref-smoke-\$\$-\$\(date \+%s\)"$/m);
    expect(text(SMOKE)).toMatch(/^IMAGE="browxai-reference-smoke:\$VERSION"$/m);
  });

  it("never lists, prunes, matches or bulk-removes containers, images or volumes", () => {
    for (const f of [SMOKE, IN_CONTAINER, CHECK_DOCTOR, SNAPSHOT_PAGE]) {
      const code = codeLines(f).join("\n");
      expect(code, f).not.toMatch(
        /docker\s+(ps|container|image|volume|network|system|stop|kill|ls|exec|rmi)\b/,
      );
      expect(code, f).not.toMatch(/\bprune\b/);
      expect(code, f).not.toMatch(/\bxargs\b/);
      expect(code, f).not.toMatch(/docker\s+rm\b(?![^\n]*"\$CONTAINER")/);
      expect(code, f).not.toMatch(/--filter\b/);
      expect(code, f).not.toMatch(/\$\{?(CONTAINER|IMAGE)\}?\*/);
    }
    // Nothing outside the orchestrator may call docker at all.
    for (const f of [IN_CONTAINER, CHECK_DOCTOR, SNAPSHOT_PAGE]) {
      expect(codeLines(f).join("\n"), f).not.toMatch(/\bdocker\b/);
    }
  });

  it("scopes every removal to the scratch directory and the one container", () => {
    const removals = codeLines(SMOKE).filter((l) => /\brm\b/.test(l));
    expect(removals.map((l) => l.trim())).toEqual([
      'docker rm -f "$CONTAINER" >/dev/null 2>&1 || true',
      'rm -rf -- "$WORK"',
    ]);
    expect(codeLines(IN_CONTAINER).filter((l) => /\brm\b/.test(l))).toEqual([]);
  });

  it("runs the container with the settings of the compose file", () => {
    const sh = text(SMOKE);
    const flag = (s: string) => expect(sh, s).toContain(`  ${s} \\`);
    flag(`--user ${service.user}`);
    flag("--init");
    flag("--read-only");
    flag("--cap-drop ALL");
    flag(`--security-opt ${service.security_opt[0]}`);
    flag(`--tmpfs ${service.tmpfs[0]}`);
    flag(`--pids-limit ${service.pids_limit}`);
    flag(`--memory ${service.mem_limit}`);
    flag(`--shm-size ${service.shm_size}`);
    flag("--network none");
    flag(`-e BROWX_CAPABILITIES=${service.environment.BROWX_CAPABILITIES}`);
    flag(`-e BROWX_CHROMIUM_SANDBOX=${service.environment.BROWX_CHROMIUM_SANDBOX}`);
    flag(`-e HOME=${service.environment.HOME}`);
    expect(sh).not.toMatch(/--privileged|--cap-add|-p\s|--publish|docker\.sock/);
    // The one --network flag is `--network none`: the page is served on loopback.
    expect(
      codeLines(SMOKE)
        .join("\n")
        .match(/--network\S*\s+\S+/g),
    ).toEqual(["--network none"]);
  });

  it("builds from the published npm version and checks the Playwright pin first", () => {
    const sh = text(SMOKE);
    expect(sh).toContain("https://registry.npmjs.org/browxai/$VERSION");
    expect(sh.indexOf("registry.npmjs.org")).toBeLessThan(sh.indexOf("docker build"));
    expect(sh).toContain("playwright-core");
    // The pin comes from the parsed JSON, in a fixed order, not from a pattern match.
    expect(sh).toContain("JSON.parse");
    expect(sh).toContain('["dependencies", "devDependencies", "peerDependencies"]');
    expect(sh).not.toMatch(/sed[^\n]*playwright-core/);
    expect(sh).toContain('--build-arg "BROWXAI_VERSION=$VERSION"');
  });

  it("covers version, doctor, a session on a local page and a snapshot", () => {
    const t = text(IN_CONTAINER);
    for (const needle of [
      "browxai --version",
      "browxai doctor --json",
      "check-doctor.mjs",
      "snapshot-page.mjs",
    ]) {
      expect(t, needle).toContain(needle);
    }
    const page = text(SNAPSHOT_PAGE);
    for (const needle of ["127.0.0.1", "open_session", "navigate", "snapshot"]) {
      expect(page, needle).toContain(needle);
    }
  });

  it("fails with a plain message for a missing or malformed version", () => {
    for (const args of [[], ["--version"], ["--version", "1.2"], ["--version", "latest"]]) {
      const r = run("bash", [SMOKE, ...args]);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err).toMatch(/^reference-deployment-smoke: /);
      expect(r.err).not.toContain("Traceback");
    }
  });

  it("refuses a version with a newline in it", () => {
    for (const version of ["1.2.3\nx", "x\n1.2.3", "1.2.3\n", "1.2.3\n4.5.6", "1.2.3 "]) {
      const r = run("bash", [SMOKE, "--version", version]);
      expect(r.code, JSON.stringify(version)).toBe(1);
      expect(r.err, JSON.stringify(version)).toContain("is not X.Y.Z");
    }
  });

  it("validates the version with a bash regex test, not grep", () => {
    expect(text(SMOKE)).toContain("[[ $VERSION =~ ^[0-9]+\\.[0-9]+\\.[0-9]+$ ]]");
    expect(text(SMOKE)).not.toMatch(/grep[^\n]*VERSION/);
  });

  it("reads no secret", () => {
    for (const f of [SMOKE, IN_CONTAINER, CHECK_DOCTOR, SNAPSHOT_PAGE]) {
      expect(codeLines(f).join("\n"), f).not.toMatch(/TOKEN|SECRET|PASSWORD|API_KEY/);
    }
  });
});

describe("check-doctor.mjs", () => {
  const RUNTIME = {
    name: "runtime",
    ok: true,
    info: true,
    detail: "not running from a browxai runtime.",
    enable: "browxai runtime install",
  };
  const NODE = { name: "node", ok: true, detail: "v26.13.1" };
  // Rows the reference image prints: a sandbox row that fails with no capabilities and
  // a chrome row that warns because the image has only Chromium.
  const OTHERS = [
    { name: "workspace", ok: true, detail: "/workspace (writable)" },
    { name: "chromium-sandbox", ok: false, detail: "user namespaces are off" },
    { name: "chrome", ok: true, warn: true, detail: "no Google Chrome" },
  ];

  function check(doc: unknown, version = "1.2.3") {
    const dir = mkdtempSync(join(tmpdir(), "bx-ref-doctor-"));
    try {
      const file = join(dir, "doctor.json");
      writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
      return run(process.execPath, [CHECK_DOCTOR, file, version]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("passes when runtime and node are ok and prints every other row", () => {
    const r = check({ version: "1.2.3", ok: false, checks: [NODE, RUNTIME, ...OTHERS] });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("info row chromium-sandbox: NOT OK");
    expect(r.out).toContain("info row chrome: ok (warn)");
    expect(r.out).toContain("info row workspace: ok");
    expect(r.out).not.toContain("row runtime");
  });

  it("never fails on an informational row, a build row included", () => {
    const r = check({ checks: [NODE, RUNTIME, { name: "build", ok: false, detail: "x" }] });
    expect(r.code).toBe(0);
    expect(r.out).toContain("info row build: NOT OK");
  });

  it("fails with one plain line when a required row is missing or not ok", () => {
    const cases: Array<[unknown, string]> = [
      [{ checks: [NODE, ...OTHERS] }, "no runtime row"],
      [{ checks: [RUNTIME, ...OTHERS] }, "no node row"],
      [{ checks: [NODE, { ...RUNTIME, ok: false }] }, "runtime row is not ok"],
      [{ checks: [{ ...NODE, ok: false }, RUNTIME] }, "node row is not ok"],
      [{ checks: [NODE, RUNTIME], version: "9.9.9" }, "doctor reports version 9.9.9"],
      [{ rows: [] }, "no checks list"],
      [[], "no checks list"],
      [null, "no checks list"],
      ["not json", "cannot read doctor JSON"],
    ];
    for (const [doc, message] of cases) {
      const r = check(doc);
      expect(r.code, message).toBe(1);
      expect(r.err, message).toContain(message);
      expect(r.err).not.toMatch(/at \S+ \(|node:internal/);
      expect(r.err.trim().split("\n")).toHaveLength(1);
    }
  });

  it("skips entries that are not rows", () => {
    expect(check({ checks: [null, 3, "x", { ok: true }, NODE, RUNTIME] }).code).toBe(0);
  });

  it("fails with a usage line without arguments", () => {
    const r = run(process.execPath, [CHECK_DOCTOR]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("usage:");
  });

  it("does not index a row that may be missing", () => {
    const js = text(CHECK_DOCTOR);
    expect(js).not.toMatch(/\brows\[/);
    expect(js).not.toMatch(/\b(doc|row|runtime|node)\.(runtime|node)\b/);
    expect(text(IN_CONTAINER)).not.toMatch(/rows\[/);
  });
});
