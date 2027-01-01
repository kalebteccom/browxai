// D20 helper pins and installer tests: empty pin table, HTTPS-only URL check,
// digest match, digest mismatch, byte size cap, nothing written on failure,
// safe directory checks, and BROWX_DESKTOP_HELPER_PATH override guards.

import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { desktopHelperStatus, installDesktopHelper } from "./helper-installer.js";
import type { HelperLayoutContext } from "./helper-layout.js";
import {
  assertSafeHelperOverride,
  HELPER_PATH_ENV,
  HELPER_PINS,
  verifyHelperDigest,
  type DesktopHelperTarget,
  type HelperPin,
} from "./helper-pins.js";

const temps: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-helper-test-"));
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  temps.push(dir);
  return dir;
}

/** Non-root uid for fs-backed installer tests (matches `src/cli/__fixtures__/runtime-tree.ts`).
 *  CI containers run as uid 0, which the installer refuses; leaving uid undefined
 *  there skips only the root/owner check while dedicated tests pin both refusals. */
function testUid(): number | undefined {
  const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
  return uid === 0 ? undefined : uid;
}

function makeCtx(
  home: string,
  env: NodeJS.ProcessEnv = {},
  uid: number | undefined = testUid(),
): HelperLayoutContext {
  return {
    env: { BROWX_WORKSPACE: join(home, ".browxai"), ...env },
    home,
    platform: "linux",
    uid,
  };
}

function makePin(body: Buffer, overrides: Partial<HelperPin> = {}): HelperPin {
  return {
    version: "0.1.0",
    url: "https://example.invalid/browxai-desktop-helper-linux-x64",
    sha256: createHash("sha256").update(body).digest("hex"),
    bytes: body.length,
    ...overrides,
  };
}

function pinTable(pin: HelperPin | null): Readonly<Record<DesktopHelperTarget, HelperPin | null>> {
  return { "linux-x64": pin, "linux-arm64": null, "win32-x64": null };
}

function responseOf(chunks: readonly Buffer[], status = 200): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(new Uint8Array(c));
      controller.close();
    },
  });
  return new Response(stream, { status });
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe("D20 helper pins and installer", () => {
  it("ships with all platform pin slots empty so install refuses with desktop-helper-not-published", async () => {
    expect(HELPER_PINS).toEqual({
      "linux-x64": null,
      "linux-arm64": null,
      "win32-x64": null,
    });
    const home = makeTempDir();
    await expect(installDesktopHelper({ ctx: makeCtx(home), arch: "x64" })).rejects.toThrow(
      /^desktop-helper-not-published: /,
    );
  });

  it("refuses non-HTTPS pin URLs before fetching or writing anything", async () => {
    const home = makeTempDir();
    const payload = Buffer.from("binary-bytes");
    const pin = makePin(payload, { url: "http://example.invalid/helper" });
    let fetched = false;
    await expect(
      installDesktopHelper({
        ctx: makeCtx(home),
        arch: "x64",
        pins: pinTable(pin),
        fetcher: () => {
          fetched = true;
          return Promise.resolve(responseOf([payload]));
        },
      }),
    ).rejects.toThrow(/^desktop-helper-invalid-pin: .*https:/);
    expect(fetched).toBe(false);
    expect(existsSync(join(home, ".browxai-helpers", "bin"))).toBe(false);
  });

  it("refuses a download response redirected to a non-HTTPS URL before writing anything", async () => {
    const home = makeTempDir();
    const payload = Buffer.from("binary-bytes");
    const pin = makePin(payload);
    await expect(
      installDesktopHelper({
        ctx: makeCtx(home),
        arch: "x64",
        pins: pinTable(pin),
        fetcher: () => {
          const res = responseOf([payload]);
          Object.defineProperty(res, "url", { value: "http://example.invalid/downgraded" });
          return Promise.resolve(res);
        },
      }),
    ).rejects.toThrow(/^desktop-helper-invalid-pin: .*non-HTTPS/);
    expect(existsSync(join(home, ".browxai-helpers", "bin", "browxai-desktop-helper"))).toBe(false);
  });

  it("downloads, verifies digest while streaming, installs mode 0755, and passes verifyHelperDigest", async () => {
    const home = makeTempDir();
    const payload = Buffer.from("#!/bin/sh\necho never-executed\n");
    const pin = makePin(payload);
    const res = await installDesktopHelper({
      ctx: makeCtx(home),
      arch: "x64",
      pins: pinTable(pin),
      fetcher: () => Promise.resolve(responseOf([payload.subarray(0, 8), payload.subarray(8)])),
    });

    expect(res.version).toBe("0.1.0");
    expect(res.sha256).toBe(pin.sha256);
    expect(res.bytes).toBe(payload.length);
    expect(existsSync(res.path)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(res.path).mode & 0o777).toBe(0o755);
    }
    await expect(verifyHelperDigest(res.path, pin)).resolves.toBeUndefined();

    const status = await desktopHelperStatus({
      ctx: makeCtx(home),
      arch: "x64",
      pins: pinTable(pin),
    });
    expect(status.source).toBe("installed");
    expect(status.digestState).toBe("match");
  });

  it("refuses digest mismatch and writes nothing into bin/", async () => {
    const home = makeTempDir();
    const expected = Buffer.from("expected-helper-binary");
    const wrong = Buffer.from("tampered-helper-binary");
    const pin = makePin(expected);
    await expect(
      installDesktopHelper({
        ctx: makeCtx(home),
        arch: "x64",
        pins: pinTable(pin),
        fetcher: () => Promise.resolve(responseOf([wrong])),
      }),
    ).rejects.toThrow(/^desktop-helper-digest-mismatch: /);
    expect(existsSync(join(home, ".browxai-helpers", "bin", "browxai-desktop-helper"))).toBe(false);
  });

  it("enforces the pinned byte size cap while streaming and leaves no binary behind", async () => {
    const home = makeTempDir();
    const expected = Buffer.from("12345");
    const pin = makePin(expected);
    await expect(
      installDesktopHelper({
        ctx: makeCtx(home),
        arch: "x64",
        pins: pinTable(pin),
        fetcher: () => Promise.resolve(responseOf([Buffer.from("1234"), Buffer.from("56789")])),
      }),
    ).rejects.toThrow(/^desktop-helper-digest-mismatch: .*byte size cap/);
    expect(existsSync(join(home, ".browxai-helpers", "bin", "browxai-desktop-helper"))).toBe(false);
  });

  it("passes an AbortSignal timeout to the fetcher and cancels the body on non-OK HTTP status", async () => {
    const home = makeTempDir();
    const payload = Buffer.from("binary-bytes");
    const pin = makePin(payload);
    let capturedSignal: AbortSignal | null | undefined;
    let bodyCancelled = false;
    await expect(
      installDesktopHelper({
        ctx: makeCtx(home),
        arch: "x64",
        pins: pinTable(pin),
        fetcher: (_url, init) => {
          capturedSignal = init?.signal;
          const stream = new ReadableStream<Uint8Array>({
            cancel() {
              bodyCancelled = true;
            },
          });
          return Promise.resolve(new Response(stream, { status: 502 }));
        },
      }),
    ).rejects.toThrow(/^desktop-helper-digest-mismatch: .*HTTP 502/);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(bodyCancelled).toBe(true);
  });

  it("refuses a symlink helper directory or workspace overlap", async () => {
    const home = makeTempDir();
    const targetDir = join(home, "real-dir");
    mkdirSync(targetDir, { mode: 0o700 });
    const linkDir = join(home, ".browxai-helpers");
    symlinkSync(targetDir, linkDir);
    const payload = Buffer.from("abc");
    const pin = makePin(payload);
    await expect(
      installDesktopHelper({
        ctx: makeCtx(home),
        arch: "x64",
        pins: pinTable(pin),
        fetcher: () => Promise.resolve(responseOf([payload])),
      }),
    ).rejects.toThrow(/^desktop-helper-unsafe-path: .*symlink/);

    await expect(
      installDesktopHelper({
        ctx: makeCtx(home, { BROWX_DESKTOP_HELPER_DIR: join(home, ".browxai", "helpers") }),
        arch: "x64",
        pins: pinTable(pin),
        fetcher: () => Promise.resolve(responseOf([payload])),
      }),
    ).rejects.toThrow(/^desktop-helper-unsafe-path: .*overlaps the workspace/);
  });

  it("refuses installing as root (uid 0) before fetching or writing anything", async () => {
    const home = makeTempDir();
    const payload = Buffer.from("binary-bytes");
    const pin = makePin(payload);
    let fetched = false;
    await expect(
      installDesktopHelper({
        ctx: makeCtx(home, {}, 0),
        arch: "x64",
        pins: pinTable(pin),
        fetcher: () => {
          fetched = true;
          return Promise.resolve(responseOf([payload]));
        },
      }),
    ).rejects.toThrow(/^desktop-helper-unsafe-path: .*does not run as root/);
    expect(fetched).toBe(false);
    expect(existsSync(join(home, ".browxai-helpers"))).toBe(false);
  });

  it("refuses a helper directory owned by another user", async () => {
    if (process.platform === "win32") return;
    const home = makeTempDir();
    const helperDir = join(home, ".browxai-helpers");
    mkdirSync(helperDir, { mode: 0o700 });
    const payload = Buffer.from("binary-bytes");
    const pin = makePin(payload);
    const foreignUid = (typeof process.getuid === "function" ? process.getuid() : 0) + 1;
    await expect(
      installDesktopHelper({
        ctx: makeCtx(home, {}, foreignUid),
        arch: "x64",
        pins: pinTable(pin),
        fetcher: () => Promise.resolve(responseOf([payload])),
      }),
    ).rejects.toThrow(/^desktop-helper-unsafe-path: .*owned by another user/);
  });

  it("refuses BROWX_DESKTOP_HELPER_PATH when group- or world-writable or owned by another user on POSIX", () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir();
    const bin = join(dir, "helper");
    writeFileSync(bin, "stub");
    chmodSync(bin, 0o775);
    const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
    expect(() => assertSafeHelperOverride(bin, { platform: "linux", uid })).toThrow(
      new RegExp(`^desktop-helper-unsafe-path: .*${HELPER_PATH_ENV}`),
    );
    chmodSync(bin, 0o755);
    expect(() => assertSafeHelperOverride(bin, { platform: "linux", uid: (uid ?? 0) + 1 })).toThrow(
      /^desktop-helper-unsafe-path: .*owned by another user/,
    );
    expect(assertSafeHelperOverride(bin, { platform: "linux", uid })).toBe(bin);
  });
});
