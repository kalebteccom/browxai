// Prompt concurrency lock, 3-denial cooldown and live file-derived allows
// (RFC 0025 section 1.3, section 3.6 and Q10). Deterministic fake clock.

import { describe, expect, it } from "vitest";
import { parseIdentity } from "./desktop-identity.js";
import {
  DESKTOP_COOLDOWN_DENIAL_THRESHOLD,
  DESKTOP_COOLDOWN_DURATION_MS,
  DESKTOP_COOLDOWN_WINDOW_MS,
  DesktopPolicyRuntime,
  DesktopPromptCooldown,
  MAX_LIVE_FILE_ALLOWS,
  MAX_TRACKED_COOLDOWN_IDENTITIES,
} from "./desktop-prompt-cooldown.js";

const mac = (raw: string) => parseIdentity("macos", raw);
const win = (raw: string) => parseIdentity("windows", raw);

describe("DesktopPromptCooldown", () => {
  it("allows at most one pending prompt per daemon and refuses a second with desktop-app-prompt-busy", () => {
    const cd = new DesktopPromptCooldown(() => 1_000);
    expect(cd.isPending()).toBe(false);
    const release = cd.beginPrompt(mac("com.example.one"));
    expect(cd.isPending()).toBe(true);
    expect(() => cd.beginPrompt(mac("com.example.two"))).toThrow(/^desktop-app-prompt-busy: /);
    expect(() => cd.beginPrompt(mac("com.example.one"))).toThrow(/^desktop-app-prompt-busy: /);
    release();
    expect(cd.isPending()).toBe(false);
    // Double release is idempotent and does not clear a newer prompt.
    const release2 = cd.beginPrompt(mac("com.example.two"));
    release();
    expect(cd.isPending()).toBe(true);
    release2();
    expect(cd.isPending()).toBe(false);
  });

  it("blocks an identity for 10 minutes after 3 denials within 10 minutes", () => {
    let now = 100_000;
    const cd = new DesktopPromptCooldown(() => now);
    const id = mac("com.example.notes");

    expect(DESKTOP_COOLDOWN_DENIAL_THRESHOLD).toBe(3);
    expect(DESKTOP_COOLDOWN_WINDOW_MS).toBe(600_000);
    expect(DESKTOP_COOLDOWN_DURATION_MS).toBe(600_000);

    expect(cd.recordDenial(id)).toEqual({ inCooldown: false, denialsInWindow: 1 });
    expect(cd.isInCooldown(id)).toBe(false);
    now += 60_000;
    expect(cd.recordDenial(id)).toEqual({ inCooldown: false, denialsInWindow: 2 });
    expect(cd.isInCooldown(id)).toBe(false);
    now += 60_000;
    expect(cd.recordDenial(id)).toEqual({
      inCooldown: true,
      denialsInWindow: 3,
      cooldownUntil: now + 600_000,
    });
    expect(cd.isInCooldown(id)).toBe(true);

    // Further prompts for this identity refuse with desktop-app-prompt-cooldown and do not hold the pending slot.
    expect(() => cd.beginPrompt(id)).toThrow(/^desktop-app-prompt-cooldown: /);
    expect(cd.isPending()).toBe(false);

    // Another app is unaffected.
    const rel = cd.beginPrompt(mac("com.example.other"));
    rel();

    // Still in cooldown 1 ms before expiry.
    now += 599_999;
    expect(cd.isInCooldown(id)).toBe(true);
    expect(() => cd.beginPrompt(id)).toThrow(/^desktop-app-prompt-cooldown: /);

    // Cooldown clears at exact 10-minute boundary and requires 3 fresh denials.
    now += 1;
    expect(cd.isInCooldown(id)).toBe(false);
    expect(cd.cooldownRemainingMs(id)).toBe(0);
    const rel2 = cd.beginPrompt(id);
    rel2();
    expect(cd.recordDenial(id)).toEqual({ inCooldown: false, denialsInWindow: 1 });
  });

  it("buckets macOS bundle ids, Windows paths and Windows AUMIDs case-insensitively", () => {
    const cd = new DesktopPromptCooldown(() => 50_000);
    cd.recordDenial(mac("com.Example.App"));
    cd.recordDenial(mac("COM.EXAMPLE.APP"));
    cd.recordDenial(mac("com.example.app"));
    expect(cd.isInCooldown(mac("Com.Example.App"))).toBe(true);

    cd.recordDenial(win("path:C:\\Apps\\Demo.exe"));
    cd.recordDenial(win("path:c:\\apps\\demo.exe"));
    cd.recordDenial(win("path:C:\\APPS\\DEMO.EXE"));
    expect(cd.isInCooldown(win("path:c:\\Apps\\Demo.exe"))).toBe(true);

    cd.recordDenial(win("aumid:TestVendor.Notes_0000000000000!App"));
    cd.recordDenial(win("aumid:testvendor.notes_0000000000000!app"));
    cd.recordDenial(win("aumid:TESTVENDOR.NOTES_0000000000000!APP"));
    expect(cd.isInCooldown(win("aumid:TestVendor.Notes_0000000000000!App"))).toBe(true);
  });

  it("buckets canonicalized Windows and Linux path aliases into the same cooldown bucket", () => {
    const cd = new DesktopPromptCooldown(() => 50_000);
    cd.recordDenial(win("path:C:\\Apps\\.\\Bank.exe"));
    cd.recordDenial(win("path:c:\\apps\\\\bank.exe"));
    cd.recordDenial(win("path:C:\\Apps\\bank.exe"));
    expect(cd.isInCooldown(win("path:c:\\Apps\\.\\bank.exe"))).toBe(true);

    const lin = (raw: string) => parseIdentity("linux", raw);
    cd.recordDenial(lin("exe:/usr//bin/./bank"));
    cd.recordDenial(lin("exe:/usr/bin/./bank"));
    cd.recordDenial(lin("exe:/usr/bin/bank"));
    expect(cd.isInCooldown(lin("exe:/usr///bin/bank"))).toBe(true);
  });

  it("drops denials outside the rolling 10-minute window", () => {
    let now = 0;
    const cd = new DesktopPromptCooldown(() => now);
    const id = mac("com.example.notes");

    cd.recordDenial(id);
    now += 100_000;
    cd.recordDenial(id);
    // Advance past 10 minutes from the first denial, still within 10 minutes of the second.
    now = 600_000;
    expect(cd.recordDenial(id)).toEqual({ inCooldown: false, denialsInWindow: 2 });
    expect(cd.isInCooldown(id)).toBe(false);
  });

  it("clears prior denials on explicit approval", () => {
    const cd = new DesktopPromptCooldown(() => 10_000);
    const id = mac("com.example.notes");
    cd.recordDenial(id);
    cd.recordDenial(id);
    cd.recordApproval(id);
    expect(cd.recordDenial(id)).toEqual({ inCooldown: false, denialsInWindow: 1 });
    expect(cd.isInCooldown(id)).toBe(false);
  });

  it("bounds tracked identities at MAX_TRACKED_COOLDOWN_IDENTITIES", () => {
    let now = 1_000;
    const cd = new DesktopPromptCooldown(() => now);
    for (let i = 0; i < MAX_TRACKED_COOLDOWN_IDENTITIES + 50; i++) {
      now += 1;
      cd.recordDenial(mac(`com.example.app${i}`));
    }
    // The earliest identities were evicted, so recording two denials does not trigger cooldown.
    cd.recordDenial(mac("com.example.app0"));
    expect(cd.recordDenial(mac("com.example.app0"))).toEqual({
      inCooldown: false,
      denialsInWindow: 2,
    });
  });
});

describe("DesktopPolicyRuntime", () => {
  it("records live file allows with teamId on macOS, refuses unbound/built-in bans and enforces the cap", () => {
    const rt = new DesktopPolicyRuntime();
    expect(rt.addFileAllow(mac("com.kalebtec.browxai"), "ABCDE12345")).toBe(false);
    expect(rt.addFileAllow(mac("com.apple.systempreferences"), "apple")).toBe(false);
    // Unbound macOS allow (missing or malformed teamId) is refused fail-closed (RFC 0025 P7).
    expect(rt.addFileAllow(mac("com.example.notes"))).toBe(false);
    expect(rt.addFileAllow(mac("com.example.notes"), "bad-team")).toBe(false);
    expect(rt.addFileAllow(mac("com.example.notes"), "ABCDE12345")).toBe(true);
    expect(rt.addFileAllow(mac("COM.EXAMPLE.NOTES"), "ABCDE12345")).toBe(true);
    expect(rt.fileAllowsFor("macos")).toHaveLength(1);

    for (let i = 1; i < MAX_LIVE_FILE_ALLOWS; i++) {
      expect(rt.addFileAllow(mac(`com.example.a${i}`), "ABCDE12345")).toBe(true);
    }
    expect(rt.fileAllowsFor("macos")).toHaveLength(MAX_LIVE_FILE_ALLOWS);
    expect(rt.addFileAllow(mac("com.example.overflow"), "ABCDE12345")).toBe(false);
  });
});
