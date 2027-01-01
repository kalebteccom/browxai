import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runDoctor } from "./doctor.js";

let out = "";
let err = "";
const savedAllowed = process.env.BROWX_ALLOWED_ORIGINS;
const savedBlocked = process.env.BROWX_BLOCKED_ORIGINS;

beforeEach(() => {
  out = "";
  err = "";
  delete process.env.BROWX_ALLOWED_ORIGINS;
  delete process.env.BROWX_BLOCKED_ORIGINS;
  vi.spyOn(process.stdout, "write").mockImplementation((s) => ((out += String(s)), true));
  vi.spyOn(process.stderr, "write").mockImplementation((s) => ((err += String(s)), true));
});

afterEach(() => {
  if (savedAllowed === undefined) delete process.env.BROWX_ALLOWED_ORIGINS;
  else process.env.BROWX_ALLOWED_ORIGINS = savedAllowed;
  if (savedBlocked === undefined) delete process.env.BROWX_BLOCKED_ORIGINS;
  else process.env.BROWX_BLOCKED_ORIGINS = savedBlocked;
  vi.restoreAllMocks();
});

describe("runDoctor origins error sanitization", () => {
  it("sanitizes URL query/fragment material from origins errors in --json output", async () => {
    const token = ["tok", "secret", "998877"].join("_");
    process.env.BROWX_ALLOWED_ORIGINS = `https://example.com:badport/api?token=${token}#frag`;

    const code = await runDoctor(["--json"], {
      lang: "en",
      onPath: () => true,
      readRecord: () => ({ state: "absent" }),
      clientSystem: {
        platform: "linux",
        home: "/nonexistent-home-for-test",
        env: {},
        exists: () => false,
      },
      lookupBinary: () => undefined,
      runCommand: () => ({ status: null, stdout: "", stderr: "" }),
    });

    expect(code).toBe(1);
    const parsed = JSON.parse(out) as {
      checks: Array<{ name: string; ok: boolean; detail: string }>;
    };
    const origins = parsed.checks.find((c) => c.name === "origins");
    expect(origins).toBeDefined();
    expect(origins?.ok).toBe(false);
    expect(origins?.detail).not.toContain(token);
    expect(origins?.detail).not.toContain("#frag");
    expect(origins?.detail).toContain("?…");
    expect(err).not.toContain(token);
    expect(err).not.toContain("#frag");
  });
});
