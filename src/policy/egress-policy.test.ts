import { describe, expect, it, vi } from "vitest";
import {
  addressVerdict,
  BASE_EGRESS_POLICY,
  connectionVerdict,
  describeEgressPolicy,
  hostAllowed,
  LookupFailed,
  LookupTimeout,
  networkUrl,
  refusalLine,
  resolveEgressPolicy,
  resolvedVerdict,
  type EgressPolicy,
} from "./egress-policy.js";
import { EgressLog } from "./egress-log.js";

const DENY: EgressPolicy = { denyPrivate: true, allow: [] };
const lookupOf =
  (table: Record<string, string[]>) =>
  async (host: string): Promise<string[]> =>
    table[host] ?? [];

describe("resolveEgressPolicy", () => {
  it("defaults to metadata and link-local only", () => {
    expect(resolveEgressPolicy({})).toEqual({ denyPrivate: false, allow: [] });
  });

  it.each(["1", "true", "YES", " on "])("reads %j as deny", (v) => {
    expect(resolveEgressPolicy({ BROWX_DENY_PRIVATE_NETWORK: v }).denyPrivate).toBe(true);
  });

  it.each(["0", "false", "no", "off", ""])("reads %j as allow", (v) => {
    expect(resolveEgressPolicy({ BROWX_DENY_PRIVATE_NETWORK: v }).denyPrivate).toBe(false);
  });

  it("refuses a value it cannot read, so a typo never loosens the guard", () => {
    expect(() => resolveEgressPolicy({ BROWX_DENY_PRIVATE_NETWORK: "ture" })).toThrow(
      /BROWX_DENY_PRIVATE_NETWORK: "ture" is not a switch/,
    );
  });

  it("canonicalises allow-list entries", () => {
    const p = resolveEgressPolicy({
      BROWX_EGRESS_ALLOW_HOSTS:
        " Metadata.Internal. , 0xa9fea9fe,[FD00::1],*.Svc.Cluster.Local,münchen.example",
    });
    expect(p.allow).toEqual([
      "metadata.internal",
      "169.254.169.254",
      "fd00:0:0:0:0:0:0:1",
      "*.svc.cluster.local",
      "xn--mnchen-3ya.example",
    ]);
  });

  it.each([
    "http://host",
    "host:8080",
    "host/path",
    "user@host",
    "*",
    "*.*.example",
    "a b",
    "ho*st",
  ])("refuses %j as an allow entry", (entry) => {
    expect(() => resolveEgressPolicy({ BROWX_EGRESS_ALLOW_HOSTS: entry })).toThrow(
      /BROWX_EGRESS_ALLOW_HOSTS: .* is not a host/,
    );
  });

  it("describes itself for the startup log", () => {
    expect(describeEgressPolicy(BASE_EGRESS_POLICY)).toBe(
      "metadata and link-local addresses refused",
    );
    expect(
      describeEgressPolicy(
        resolveEgressPolicy({ BROWX_DENY_PRIVATE_NETWORK: "1", BROWX_EGRESS_ALLOW_HOSTS: "app" }),
      ),
    ).toBe(
      "metadata, link-local, loopback and private-network addresses refused; allowed hosts=[app]",
    );
  });
});

describe("hostAllowed", () => {
  const p = resolveEgressPolicy({
    BROWX_EGRESS_ALLOW_HOSTS: "metadata.google.internal,10.0.0.5,*.corp.internal",
  });

  it("matches a name, any spelling of an address, and a wildcard subdomain", () => {
    expect(hostAllowed("METADATA.google.internal.", p)).toBe(true);
    expect(hostAllowed("0xa000005", p)).toBe(true);
    expect(hostAllowed("10.0.0.5", p)).toBe(true);
    expect(hostAllowed("api.corp.internal", p)).toBe(true);
  });

  it("does not match the bare wildcard suffix or a look-alike", () => {
    expect(hostAllowed("corp.internal", p)).toBe(false);
    expect(hostAllowed("evilcorp.internal", p)).toBe(false);
    expect(hostAllowed("10.0.0.6", p)).toBe(false);
    expect(hostAllowed("metadata.google.internal.evil", p)).toBe(false);
  });
});

describe("networkUrl", () => {
  it("passes network schemes and peels a wrapping scheme", () => {
    expect(networkUrl("https://a.example/x")?.hostname).toBe("a.example");
    expect(networkUrl("view-source:http://169.254.169.254/")?.hostname).toBe("169.254.169.254");
  });

  it("ignores what never leaves the browser", () => {
    expect(networkUrl("data:text/html,hi")).toBeNull();
    expect(networkUrl("about:blank")).toBeNull();
    expect(networkUrl("blob:https://a.example/uuid")).toBeNull();
    expect(networkUrl("not a url")).toBeNull();
  });
});

describe("addressVerdict", () => {
  it("refuses metadata in every deployment, whatever the spelling", () => {
    for (const url of [
      "http://169.254.169.254/latest/meta-data/",
      "http://2852039166/",
      "http://evil@169.254.169.254/",
      "http://[::ffff:169.254.169.254]/",
      "ws://metadata.google.internal./",
      "view-source:http://169.254.169.254/",
    ]) {
      expect(addressVerdict(url, BASE_EGRESS_POLICY)?.addressClass).toBe(
        "cloud-metadata or link-local",
      );
    }
  });

  it("lets localhost through unless the private network is denied", () => {
    expect(addressVerdict("http://localhost:3000/", BASE_EGRESS_POLICY)).toBeNull();
    expect(addressVerdict("http://localhost:3000/", DENY)).toMatchObject({
      via: "address",
      target: "http://localhost:3000",
    });
  });

  it("lets an allowed host through, metadata included", () => {
    const p = resolveEgressPolicy({ BROWX_EGRESS_ALLOW_HOSTS: "169.254.169.254" });
    expect(addressVerdict("http://169.254.169.254/", p)).toBeNull();
  });

  it("drops userinfo, path and query from the target", () => {
    // Split so the secret scan does not read a userinfo URL as a credential.
    const url = "http://user:secret" + "@10.1.2.3:8080/admin?token=x";
    const v = addressVerdict(url, DENY);
    expect(v?.target).toBe("http://10.1.2.3:8080");
  });
});

describe("resolvedVerdict", () => {
  it("refuses a name that resolves to a refused address", async () => {
    const lookup = lookupOf({ "rebind.example": ["93.184.216.34", "169.254.169.254"] });
    const v = await resolvedVerdict("http://rebind.example/", BASE_EGRESS_POLICY, lookup);
    expect(v).toMatchObject({ via: "dns", addressClass: "cloud-metadata or link-local" });
  });

  it("lets a public name through, and an unresolved name only with the private network allowed", async () => {
    const lookup = lookupOf({ "a.example": ["93.184.216.34"] });
    expect(await resolvedVerdict("http://a.example/", DENY, lookup)).toBeNull();
    expect(await resolvedVerdict("http://nowhere.example/", BASE_EGRESS_POLICY, lookup)).toBeNull();
    const v = await resolvedVerdict("http://redis:6379/", DENY, lookup);
    expect(v).toMatchObject({ via: "unresolved", target: "http://redis:6379" });
    expect(refusalLine(v!)).toBe(
      "egress-guard: refused http://redis:6379, whose name the guard could not resolve (BROWX_DENY_PRIVATE_NETWORK is on, so an unchecked name is refused; the operator can list the host in BROWX_EGRESS_ALLOW_HOSTS)",
    );
  });

  it("refuses a short name that resolves to metadata through the search list, in every deployment", async () => {
    const lookup = lookupOf({ "ip-10-0-0-5": ["169.254.169.254"] });
    expect(await resolvedVerdict("http://ip-10-0-0-5/", BASE_EGRESS_POLICY, lookup)).toMatchObject({
      via: "dns",
      addressClass: "cloud-metadata or link-local",
    });
    expect(addressVerdict("http://metadata/computeMetadata/v1/", BASE_EGRESS_POLICY)?.via).toBe(
      "address",
    );
  });

  it("does not look up an address literal or an allowed name", async () => {
    const lookup = vi.fn(async () => ["10.0.0.1"]);
    const p = resolveEgressPolicy({
      BROWX_DENY_PRIVATE_NETWORK: "1",
      BROWX_EGRESS_ALLOW_HOSTS: "app",
    });
    expect(await resolvedVerdict("http://93.184.216.34/", p, lookup)).toBeNull();
    expect(await resolvedVerdict("http://app:3000/", p, lookup)).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it("lets a name through that resolves to an allowed address", async () => {
    const p = resolveEgressPolicy({
      BROWX_DENY_PRIVATE_NETWORK: "1",
      BROWX_EGRESS_ALLOW_HOSTS: "172.18.0.3",
    });
    const lookup = lookupOf({ web: ["172.18.0.3"] });
    expect(await resolvedVerdict("http://web/", p, lookup)).toBeNull();
  });

  it("passes a name with no record when the private network is allowed, and refuses a lookup that timed out", async () => {
    expect(
      await resolvedVerdict("http://a.example/", BASE_EGRESS_POLICY, async () => []),
    ).toBeNull();
    const slow = async (h: string): Promise<string[]> => {
      throw new LookupTimeout(h);
    };
    const v = await resolvedVerdict("http://slow.example/", BASE_EGRESS_POLICY, slow);
    expect(v).toMatchObject({ via: "timeout", addressClass: null });
    expect(refusalLine(v!)).toBe(
      "egress-guard: refused http://slow.example, whose name did not resolve in time (the guard refuses a lookup it cannot finish)",
    );
  });

  it("refuses a lookup that failed, and does not call it a timeout", async () => {
    const broken = async (h: string): Promise<string[]> => {
      throw new LookupFailed(h);
    };
    const v = await resolvedVerdict("http://broken.example/", BASE_EGRESS_POLICY, broken);
    expect(v).toMatchObject({ via: "failed", addressClass: null });
    expect(refusalLine(v!)).toBe(
      "egress-guard: refused http://broken.example, whose DNS lookup failed (the resolver returned an error, so the guard cannot tell where the name goes)",
    );
  });

  it("looks the name up with its trailing dot, and never looks up localhost", async () => {
    const seen: string[] = [];
    const lookup = async (h: string): Promise<string[]> => (seen.push(h), []);
    await resolvedVerdict("http://Example.COM./", DENY, lookup);
    await resolvedVerdict("http://localhost:3000/", BASE_EGRESS_POLICY, lookup);
    await resolvedVerdict("http://app.localhost/", BASE_EGRESS_POLICY, lookup);
    expect(seen).toEqual(["example.com."]);
  });
});

describe("connectionVerdict", () => {
  it("refuses a response that came from a refused address", () => {
    expect(connectionVerdict("http://public.example/", "127.0.0.1", DENY)?.via).toBe("connection");
    expect(
      connectionVerdict("https://public.example/", "::ffff:a9fe:a9fe", BASE_EGRESS_POLICY)
        ?.addressClass,
    ).toBe("cloud-metadata or link-local");
  });

  it("lets through a public address, an allowed host and an allowed address", () => {
    expect(connectionVerdict("http://a.example/", "93.184.216.34", DENY)).toBeNull();
    const p = resolveEgressPolicy({
      BROWX_DENY_PRIVATE_NETWORK: "1",
      BROWX_EGRESS_ALLOW_HOSTS: "localhost,10.9.9.9",
    });
    expect(connectionVerdict("http://localhost:3000/", "127.0.0.1", p)).toBeNull();
    expect(connectionVerdict("http://a.example/", "10.9.9.9", p)).toBeNull();
    expect(connectionVerdict("http://a.example/", "127.0.0.1", p)?.via).toBe("connection");
  });
});

describe("refusalLine", () => {
  it("is one line that names the target and the class, never a resolved address", async () => {
    const lookup = lookupOf({ "rebind.example": ["10.20.30.40"] });
    const v = await resolvedVerdict("http://rebind.example/x?y=1", DENY, lookup);
    const line = refusalLine(v!);
    expect(line).toBe(
      "egress-guard: refused http://rebind.example, which resolves to a loopback, private-network or CGNAT address (BROWX_DENY_PRIVATE_NETWORK is on; the operator can list the host in BROWX_EGRESS_ALLOW_HOSTS)",
    );
    expect(line).not.toContain("10.20.30.40");
    expect(line).not.toContain("\n");
  });

  it("says the connection, and names the opt-in for metadata", () => {
    const v = connectionVerdict("http://a.example/", "169.254.169.254", BASE_EGRESS_POLICY)!;
    expect(refusalLine(v)).toBe(
      "egress-guard: refused http://a.example, which connected to a cloud-metadata or link-local address (the operator can list the host in BROWX_EGRESS_ALLOW_HOSTS)",
    );
  });
});

describe("EgressLog", () => {
  it("refuses a host the connection check caught, without a lookup", async () => {
    const lookup = vi.fn(async () => ["93.184.216.34"]);
    const egress = new EgressLog(DENY, lookup);
    const caught = connectionVerdict("http://rebind.example/", "10.0.0.1", DENY)!;
    egress.catchHost("http://rebind.example/a", caught);
    expect(await egress.check("http://rebind.example/b")).toMatch(
      /refused http:\/\/rebind\.example, which connected to/,
    );
    expect(await egress.check("http://rebind.example:8080/")).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["http://rebind.example/", "http://rebind.example./b"],
    ["http://rebind.example./", "http://rebind.example/b"],
    ["http://rebind.example:8080/", "http://rebind.example.:8080/b"],
  ])("a host caught as %s is refused as %s", async (caughtUrl, url) => {
    const lookup = vi.fn(async () => ["93.184.216.34"]);
    const egress = new EgressLog(DENY, lookup);
    egress.catchHost(caughtUrl, connectionVerdict(caughtUrl, "10.0.0.1", DENY)!);
    expect(await egress.check(url)).toContain(`refused http://${new URL(url).host}, which`);
    expect(lookup).not.toHaveBeenCalled();
  });

  it("checks a URL with its lookup", async () => {
    const egress = new EgressLog(BASE_EGRESS_POLICY, lookupOf({ "m.example": ["169.254.1.1"] }));
    expect(await egress.check("http://m.example/")).toMatch(
      /^egress-guard: refused http:\/\/m\.example/,
    );
    expect(await egress.check("http://other.example/")).toBeNull();
  });

  it("reports distinct refusals since a time, capped, and the navigation ones", () => {
    let t = 100;
    const egress = new EgressLog(DENY, lookupOf({}), () => t);
    const v = addressVerdict("http://10.0.0.1/", DENY)!;
    egress.record(v, false);
    t = 200;
    for (let i = 0; i < 8; i++)
      egress.record(addressVerdict(`http://10.0.0.${i + 2}/`, DENY)!, false);
    egress.record(v, false);
    const lines = egress.since(150);
    expect(lines).toHaveLength(6);
    expect(lines[5]).toBe("egress-guard: 4 more refused requests");
    const page = {};
    const popup = {};
    expect(egress.navigationSince(0, page)).toBeNull();
    egress.record(addressVerdict("http://localhost/", DENY)!, true, "; reset", popup);
    expect(egress.navigationSince(150, page)).toBeNull();
    egress.record(addressVerdict("http://localhost/", DENY)!, true, "; reset", page);
    expect(egress.navigationSince(150, page)).toMatch(/localhost.*; reset$/);
  });

  it("keeps the last 200 lines, notes included", () => {
    const egress = new EgressLog(DENY, lookupOf({}));
    for (let i = 0; i < 201; i++) egress.note(`note ${i}`);
    const lines = egress.since(0);
    // 200 kept: five shown and the rest counted. The oldest is gone.
    expect(lines[0]).toBe("note 1");
    expect(lines.at(-1)).toBe("egress-guard: 195 more refused requests");
  });

  it("waits for page resets it tracks, within a bound", async () => {
    const egress = new EgressLog(DENY, lookupOf({}));
    let done = false;
    egress.track(new Promise((r) => setTimeout(() => ((done = true), r(undefined)), 20)));
    await egress.idle();
    expect(done).toBe(true);
    egress.track(Promise.reject(new Error("closed")));
    await expect(egress.idle()).resolves.toBeUndefined();
  });
});
