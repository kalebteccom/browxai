// Static checks for the two compose overrides next to the reference deployment: the
// sandbox override (a seccomp profile that lets Chromium's namespace sandbox start,
// with BROWX_CHROMIUM_SANDBOX=on) and the egress override (a named bridge a host
// firewall can filter). Neither file has been run in a container: these checks hold
// the files to what the guide says they do, and no more. They parse each override on
// its own; the result of merging an override into deploy/compose.yaml (`docker compose
// -f ... -f ... config`) is untested here, and the guide asks the operator to run that
// once.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { REPO } from "./_linux-artifact-fixture.js";

const DEPLOY = join(REPO, "deploy");
const GUIDE = join(REPO, "website/src/content/docs/guides/containers-and-ci.md");
const text = (p: string) => readFileSync(p, "utf8");

interface SeccompRule {
  names: string[];
  action: string;
  args?: unknown[];
  includes?: Record<string, unknown>;
  excludes?: Record<string, unknown>;
  comment?: string;
}

const profile = JSON.parse(text(join(DEPLOY, "seccomp-chromium.json"))) as {
  defaultAction: string;
  syscalls: SeccompRule[];
};

/** Syscalls a rule allows with no condition at all. */
const unconditional = (r: SeccompRule) =>
  r.action === "SCMP_ACT_ALLOW" &&
  !r.args?.length &&
  !Object.keys(r.includes ?? {}).length &&
  !Object.keys(r.excludes ?? {}).length;

describe("deploy/seccomp-chromium.json", () => {
  it("denies by default, like Docker's own profile", () => {
    expect(profile.defaultAction).toBe("SCMP_ACT_ERRNO");
  });

  it("adds one rule that allows exactly clone, unshare and chroot without a capability", () => {
    const last = profile.syscalls.at(-1)!;
    expect(unconditional(last)).toBe(true);
    expect([...last.names].sort()).toEqual(["chroot", "clone", "unshare"]);
    expect(last.comment).toContain("moby/profiles");
  });

  it("keeps mount, setns, bpf and module loading behind CAP_SYS_ADMIN and friends", () => {
    const open = new Set(profile.syscalls.filter(unconditional).flatMap((r) => r.names));
    for (const name of [
      "mount",
      "umount2",
      "setns",
      "bpf",
      "perf_event_open",
      "init_module",
      "finit_module",
      "kexec_load",
      "open_by_handle_at",
      "pivot_root",
    ]) {
      expect(open.has(name), name).toBe(false);
    }
  });
});

const sandbox = parse(text(join(DEPLOY, "compose.sandbox.yaml"))) as {
  services: Record<string, Record<string, unknown>>;
};

describe("deploy/compose.sandbox.yaml", () => {
  const svc = sandbox.services.browxai!;

  it("overrides only the seccomp profile and the sandbox setting", () => {
    expect(Object.keys(sandbox.services)).toEqual(["browxai"]);
    expect(Object.keys(svc).sort()).toEqual(["environment", "security_opt"]);
    expect(svc.security_opt).toEqual(["seccomp=./seccomp-chromium.json"]);
    expect(svc.environment).toEqual({ BROWX_CHROMIUM_SANDBOX: "on" });
    expect(existsSync(join(DEPLOY, "seccomp-chromium.json"))).toBe(true);
  });

  it("grants no capability, no privilege and no unconfined profile", () => {
    const code = text(join(DEPLOY, "compose.sandbox.yaml"))
      .split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    expect(code).not.toMatch(/cap_add|privileged|unconfined|SYS_ADMIN|apparmor/);
  });

  it("says it is untested", () => {
    expect(text(join(DEPLOY, "compose.sandbox.yaml"))).toContain("UNTESTED");
  });
});

const egressText = text(join(DEPLOY, "compose.egress.yaml"));
const egress = parse(egressText) as {
  services: Record<string, { networks: string[] }>;
  networks: Record<string, Record<string, unknown>>;
};

/** Destinations a page in the container must not reach. */
const BLOCKED = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "100.64.0.0/10",
  "168.63.129.16/32",
  "192.0.0.0/24",
  "198.18.0.0/15",
  "240.0.0.0/4",
];

describe("deploy/compose.egress.yaml", () => {
  it("moves the service onto one named IPv4 bridge", () => {
    expect(egress.services.browxai!.networks).toEqual(["egress"]);
    const net = egress.networks.egress!;
    expect(net.driver).toBe("bridge");
    expect(net.enable_ipv6).toBe(false);
    expect(net.driver_opts).toEqual({ "com.docker.network.bridge.name": "br-browxai" });
    // The rules match the interface name; a pinned subnet could overlap a host route.
    expect(net).not.toHaveProperty("ipam");
  });

  it("stops before adding rules when Docker manages no DOCKER-USER chain, and covers IPv6", () => {
    for (const t of [egressText, text(GUIDE)]) {
      expect(t).toContain("set -eu");
      expect(t).toContain("iptables -n -L DOCKER-USER");
      expect(t).toContain('ip6tables -I "$v6chain" -i br-browxai -j REJECT');
      expect(t).toContain("ip6tables -I INPUT -i br-browxai -j REJECT");
    }
    expect(text(GUIDE)).toContain("meta nfproto ipv6 reject");
  });

  it("documents a rule for every private, link-local, metadata and CGNAT range", () => {
    for (const cidr of BLOCKED) expect(egressText, cidr).toContain(cidr);
    expect(egressText).toContain("DOCKER-USER -i br-browxai");
    expect(egressText).toContain("INPUT -i br-browxai");
    expect(egressText).toContain("UNTESTED");
  });

  it("matches the rules the guide prints", () => {
    const guide = text(GUIDE);
    for (const cidr of BLOCKED) expect(guide, cidr).toContain(cidr);
    expect(guide).toContain("deploy/compose.egress.yaml");
    expect(guide).toContain("deploy/compose.sandbox.yaml");
    expect(guide).toContain("deploy/seccomp-chromium.json");
    expect(guide).toContain(
      "docker compose -f deploy/compose.yaml -f deploy/compose.sandbox.yaml config",
    );
  });

  it("runs the overrides on a release that has the egress guard and chromiumSandbox report", () => {
    const blocks = [...text(GUIDE).matchAll(/```bash\n([\s\S]*?)```/g)]
      .map((m) => m[1]!)
      .filter((b) => /compose\.(sandbox|egress)\.yaml/.test(b) && b.includes("BROWXAI_VERSION="));
    expect(blocks).toHaveLength(2);
    for (const b of blocks) {
      const [, major, minor] = /BROWXAI_VERSION=(\d+)\.(\d+)\.\d+/.exec(b) ?? [];
      // Both shipped in 0.34.0.
      expect(Number(major) * 1000 + Number(minor), b).toBeGreaterThanOrEqual(34);
    }
  });

  it("states the kernel attack surface the seccomp rule opens, and never suggests the host sysctl", () => {
    const guide = text(GUIDE);
    for (const cve of ["CVE-2022-1015", "CVE-2023-32233", "CVE-2024-1086"]) {
      expect(guide).toContain(cve);
      expect(text(join(REPO, "docs/threat-model.md"))).toContain(cve);
    }
    for (const t of [guide, text(join(DEPLOY, "compose.sandbox.yaml"))]) {
      expect(t).not.toMatch(/apparmor_restrict_unprivileged_userns(=| set to )0/);
    }
  });
});
