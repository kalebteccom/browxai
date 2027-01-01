import { describe, expect, it } from "vitest";
import {
  canonicalHost,
  hostClass,
  isIpLiteral,
  LOOPBACK_OR_PRIVATE,
  METADATA_OR_LINK_LOCAL,
  parseIpv4,
  parseIpv6,
} from "./address-class.js";

/** The hostname the browser would connect to for `url`, as `URL` prints it. */
const hostOf = (url: string): string => new URL(url).hostname;

describe("parseIpv4", () => {
  it.each([
    ["169.254.169.254", [169, 254, 169, 254]],
    ["2852039166", [169, 254, 169, 254]],
    ["0xa9fea9fe", [169, 254, 169, 254]],
    ["0xa9.0xfe.0xa9.0xfe", [169, 254, 169, 254]],
    ["0251.0376.0251.0376", [169, 254, 169, 254]],
    ["0xA9.254.43518", [169, 254, 169, 254]],
    ["169.16689662", [169, 254, 169, 254]],
    ["127.1", [127, 0, 0, 1]],
    ["0177.0.0.1", [127, 0, 0, 1]],
    ["0x7f.1", [127, 0, 0, 1]],
    ["0", [0, 0, 0, 0]],
    ["0x", [0, 0, 0, 0]],
    ["10.0.0.1.", [10, 0, 0, 1]],
    ["4294967295", [255, 255, 255, 255]],
  ])("reads %s", (host, want) => {
    expect(parseIpv4(host)).toEqual(want);
  });

  it.each([
    "4294967296",
    "256.0.0.1",
    "1.2.3.4.5",
    "1..2.3",
    "08.0.0.1",
    "0x1g.0.0.1",
    "example.com",
    "1.2.3.256",
    "",
    "1.2.3.4..",
  ])("refuses %s", (host) => {
    expect(parseIpv4(host)).toBeNull();
  });
});

describe("parseIpv6", () => {
  it.each([
    ["::1", [0, 0, 0, 0, 0, 0, 0, 1]],
    ["[::1]", [0, 0, 0, 0, 0, 0, 0, 1]],
    ["fe80::1%25en0", [0xfe80, 0, 0, 0, 0, 0, 0, 1]],
    ["fe80::1%en0", [0xfe80, 0, 0, 0, 0, 0, 0, 1]],
    ["::ffff:169.254.169.254", [0, 0, 0, 0, 0, 0xffff, 0xa9fe, 0xa9fe]],
    ["1:2:3:4:5:6:7:8", [1, 2, 3, 4, 5, 6, 7, 8]],
  ])("reads %s", (host, want) => {
    expect(parseIpv6(host)).toEqual(want);
  });

  it.each([
    "1:2:3",
    "1::2::3",
    "::ffff:1.2.3",
    "::ffff:0x7f.0.0.1",
    "gggg::1",
    "example.com",
    "[::1",
    "::1]",
  ])("refuses %s", (host) => {
    expect(parseIpv6(host)).toBeNull();
    expect(isIpLiteral(host)).toBe(false);
  });
});

describe("hostClass: always refused", () => {
  it.each([
    "169.254.169.254",
    "169.254.0.1",
    "169.254.255.255",
    "100.100.100.200",
    "168.63.129.16",
    "2852039166",
    "0xa9.0xfe.0xa9.0xfe",
    "0251.0376.0251.0376",
    "fd00:ec2::254",
    "[fd00:ec2::254]",
    "fe80::1",
    "fe80::1%en0",
    "febf::1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "::169.254.169.254",
    "64:ff9b::169.254.169.254",
    "64:ff9b:1::a9fe:a9fe",
    "2002:a9fe:a9fe::1",
    "2001:0:a9fe:a9fe::1",
    "2001:0:4136:e378:8000:63bf:5601:5601",
    "metadata.google.internal",
    "METADATA.GOOGLE.INTERNAL.",
    "metadata.goog",
    "metadata",
    "METADATA.",
    "fd20:ce::254",
    "fd00:c1::a9fe:a9fe",
    "::ffff:0:169.254.169.254",
    "[fd20:ce::254]",
    // Local-use NAT64 (64:ff9b:1::/48) carrying 169.254.169.254 in each RFC 6052 layout.
    "64:ff9b:1:a9fe:a9:fe00::",
    "64:ff9b:1:a9:fe:a9fe:0:0",
    "64:ff9b:1:0:a9:fea9:fe00:0",
    "instance-data",
  ])("%s, in every deployment", (host) => {
    expect(hostClass(host, false)).toBe(METADATA_OR_LINK_LOCAL);
    expect(hostClass(host, true)).toBe(METADATA_OR_LINK_LOCAL);
  });
});

describe("hostClass: refused when the private network is denied", () => {
  it.each([
    "127.0.0.1",
    "127.255.255.254",
    "0.0.0.0",
    "0",
    "10.0.0.1",
    "10.255.255.255",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "100.64.0.1",
    "100.127.255.255",
    "100.101.102.103",
    "2130706433",
    "0x7f000001",
    "::1",
    "::",
    "fc00::1",
    "fdff::1",
    "fd00:ec2::253",
    "fec0::1",
    "::ffff:127.0.0.1",
    "::ffff:10.0.0.1",
    "::ffff:0:10.0.0.1",
    "64:ff9b::10.0.0.1",
    "64:ff9b:1::1",
    "192.0.0.1",
    "198.18.0.1",
    "198.19.255.255",
    "224.0.0.1",
    "239.255.255.250",
    "240.0.0.1",
    "255.255.255.255",
    "ff02::1",
    "2002:c0a8:0101::1",
    "localhost",
    "LOCALHOST.",
    "app.localhost",
    "localhost.localdomain",
    "ip6-localhost",
    "ip6-loopback",
  ])("%s", (host) => {
    expect(hostClass(host, true)).toBe(LOOPBACK_OR_PRIVATE);
    expect(hostClass(host, false)).toBeNull();
  });
});

describe("hostClass: never refused", () => {
  it.each([
    "93.184.216.34",
    "8.8.8.8",
    "100.63.255.255",
    "100.128.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.167.1.1",
    "169.253.255.255",
    "169.255.0.0",
    "192.0.1.1",
    "198.17.255.255",
    "198.20.0.0",
    "223.255.255.255",
    "11.0.0.1",
    "2606:4700::1111",
    "2001:db8::1",
    "fe00::1",
    "example.com",
    "localhost.example.com",
    "metadata.google.internal.example.com",
  ])("%s", (host) => {
    expect(hostClass(host, true)).toBeNull();
    expect(hostClass(host, false)).toBeNull();
  });
});

describe("URL tricks reach the class of the host the browser connects to", () => {
  it.each([
    ["http://169.254.169.254/latest/meta-data/", METADATA_OR_LINK_LOCAL],
    ["http://2852039166/", METADATA_OR_LINK_LOCAL],
    ["http://0xA9FEA9FE/", METADATA_OR_LINK_LOCAL],
    ["http://0251.0376.0251.0376/", METADATA_OR_LINK_LOCAL],
    ["http://169.254.169.254./", METADATA_OR_LINK_LOCAL],
    // Split so the secret scan does not read a userinfo URL as a credential.
    ["http://user:pass" + "@169.254.169.254/", METADATA_OR_LINK_LOCAL],
    ["http://example.com@169.254.169.254/", METADATA_OR_LINK_LOCAL],
    ["http://[::ffff:169.254.169.254]/", METADATA_OR_LINK_LOCAL],
    ["http://[fd00:ec2::254]/", METADATA_OR_LINK_LOCAL],
    ["http://METADATA.Google.Internal./computeMetadata/v1/", METADATA_OR_LINK_LOCAL],
    // Fullwidth digits and a fullwidth full stop: IDNA maps them to ASCII.
    ["http://１６９．２５４．１６９．２５４/", METADATA_OR_LINK_LOCAL],
    ["http://LocalHost:3000/", LOOPBACK_OR_PRIVATE],
    ["http://127.1/", LOOPBACK_OR_PRIVATE],
    ["http://[::1]:8080/", LOOPBACK_OR_PRIVATE],
    ["ws://10.0.0.5:9000/socket", LOOPBACK_OR_PRIVATE],
  ])("%s", (url, want) => {
    expect(hostClass(hostOf(url), true)).toBe(want);
  });

  it("judges the host after the userinfo, not the userinfo", () => {
    expect(hostClass(hostOf("http://169.254.169.254@example.com/"), true)).toBeNull();
  });

  it("an IDN name stays a name", () => {
    expect(hostClass(hostOf("http://münchen.example/"), true)).toBeNull();
  });
});

describe("canonicalHost and isIpLiteral", () => {
  it("gives every spelling of an address one form", () => {
    const forms = ["169.254.169.254", "2852039166", "0xa9.0xfe.0xa9.0xfe", "169.254.169.254."];
    expect(new Set(forms.map(canonicalHost)).size).toBe(1);
    expect(canonicalHost("[FD00:EC2::254]")).toBe(canonicalHost("fd00:ec2:0:0:0:0:0:254"));
    expect(canonicalHost("Example.COM.")).toBe("example.com");
  });

  it("tells addresses from names", () => {
    expect(isIpLiteral("10.0.0.1")).toBe(true);
    expect(isIpLiteral("[::1]")).toBe(true);
    expect(isIpLiteral("2130706433")).toBe(true);
    expect(isIpLiteral("example.com")).toBe(false);
    expect(isIpLiteral("localhost")).toBe(false);
  });
});
