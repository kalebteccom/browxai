// The close-time HAR scrub: Cookie / Set-Cookie / Authorization values are
// dropped with their names kept, and registered secrets are masked in header
// values, URLs, request bodies and text response bodies.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MASK_MAX_LINES,
  harFinalizer,
  scrubFailureReason,
  scrubHarDocument,
  scrubHarFile,
  scanSidecarNames,
  sessionHarFinalizer,
  tightenHarDir,
} from "./har-scrub.js";
import { harDiscardWarning } from "./har-scrub-result.js";
import { trackHarRecording, untrackHarRecording } from "./har-active.js";
import { newHarRecorderState } from "./har.js";
import { SecretRegistry } from "../util/secrets.js";

/** File names whose chmod/fchmod fails as it does for a file another user owns. */
const foreign = vi.hoisted(() => new Set<string>());
const foreignFds = vi.hoisted(() => new Set<number>());
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: (p: Parameters<typeof actual.openSync>[0], ...rest: unknown[]) => {
      const fd = (actual.openSync as (...a: unknown[]) => number)(p, ...rest);
      if (typeof p === "string" && foreign.has(p.split("/").at(-1)!)) foreignFds.add(fd);
      return fd;
    },
    closeSync: (fd: number) => {
      foreignFds.delete(fd);
      actual.closeSync(fd);
    },
    fchmodSync: (fd: number, mode: number) => {
      if (foreignFds.has(fd)) {
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      }
      actual.fchmodSync(fd, mode);
    },
    chmodSync: (p: string, mode: number) => {
      if (foreign.has(p.split("/").at(-1)!)) {
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      }
      actual.chmodSync(p, mode);
    },
  };
});

let ws: string;
beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "browx-har-scrub-"));
});
afterEach(() => {
  foreign.clear();
  foreignFds.clear();
  rmSync(ws, { recursive: true, force: true });
});

function harWith(response: Record<string, unknown>): Record<string, unknown> {
  return {
    log: {
      version: "1.2",
      entries: [
        {
          request: {
            method: "POST",
            url: "https://app.test/login?pw=hunter2",
            headers: [
              { name: "Cookie", value: "sid=abc123" },
              { name: "Authorization", value: "Bearer tok-999" },
              { name: "X-Echo", value: "hunter2" },
            ],
            cookies: [{ name: "sid", value: "abc123" }],
            queryString: [{ name: "pw", value: "hunter2" }],
            postData: {
              mimeType: "application/x-www-form-urlencoded",
              text: "user=alice&password=hunter2",
              params: [{ name: "password", value: "hunter2" }],
            },
          },
          response: {
            status: 200,
            headers: [
              { name: "set-cookie", value: "sid=def456; HttpOnly" },
              { name: "Content-Type", value: "application/json" },
            ],
            cookies: [{ name: "sid", value: "def456" }],
            ...response,
          },
        },
      ],
    },
  };
}

function registry(): SecretRegistry {
  const r = new SecretRegistry();
  r.register({ name: "PASSWORD", value: "hunter2" });
  return r;
}

describe("scrubHarFile", () => {
  it("drops credential header values, keeps names, and masks registered values", () => {
    const path = join(ws, "run.har");
    writeFileSync(
      path,
      JSON.stringify(
        harWith({ content: { mimeType: "application/json", text: '{"echo":"hunter2"}' } }),
      ),
    );
    expect(scrubHarFile(ws, path, registry(), true)).toEqual({ scrubbed: true });
    const text = readFileSync(path, "utf8");
    for (const v of ["hunter2", "abc123", "def456", "tok-999"]) expect(text).not.toContain(v);
    const entry = JSON.parse(text).log.entries[0];
    expect(entry.request.headers).toEqual([
      { name: "Cookie", value: "" },
      { name: "Authorization", value: "" },
      { name: "X-Echo", value: "<PASSWORD>" },
    ]);
    expect(entry.request.cookies).toEqual([{ name: "sid", value: "" }]);
    expect(entry.request.url).toBe("https://app.test/login?pw=<PASSWORD>");
    expect(entry.request.postData.text).toBe("user=alice&password=<PASSWORD>");
    expect(entry.response.headers[0]).toEqual({ name: "set-cookie", value: "" });
    expect(entry.response.content.text).toBe('{"echo":"<PASSWORD>"}');
  });

  it("empties request body text and params unless network-body is on", () => {
    const path = join(ws, "form.har");
    writeFileSync(
      path,
      JSON.stringify(harWith({ content: { mimeType: "text/plain", text: "x" } })),
    );
    scrubHarFile(ws, path, null);
    const post = JSON.parse(readFileSync(path, "utf8")).log.entries[0].request.postData;
    expect(post.params).toEqual([]);
    expect(post).not.toHaveProperty("text");
    expect(post.mimeType).toBe("application/x-www-form-urlencoded");
    expect(readFileSync(path, "utf8")).not.toContain("alice");
  });

  it("keeps request body params, masked, when network-body is on", () => {
    const path = join(ws, "form-kept.har");
    writeFileSync(
      path,
      JSON.stringify(harWith({ content: { mimeType: "text/plain", text: "x" } })),
    );
    scrubHarFile(ws, path, registry(), true);
    const post = JSON.parse(readFileSync(path, "utf8")).log.entries[0].request.postData;
    expect(post.params).toEqual([{ name: "password", value: "<PASSWORD>" }]);
    expect(post.text).toBe("user=alice&password=<PASSWORD>");
  });

  it("drops credential headers even with the secrets capability off", () => {
    const path = join(ws, "nosecrets.har");
    writeFileSync(
      path,
      JSON.stringify(harWith({ content: { mimeType: "text/plain", text: "x" } })),
    );
    scrubHarFile(ws, path, null);
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("abc123");
    expect(text).not.toContain("tok-999");
    // Without a registry nothing else is rewritten.
    expect(text).toContain("hunter2");
  });

  it("masks a text body stored as a sidecar file next to the HAR", () => {
    const path = join(ws, "attach.har");
    writeFileSync(join(ws, "0a1b2c.json"), '{"password":"hunter2"}');
    writeFileSync(
      path,
      JSON.stringify(harWith({ content: { mimeType: "application/json", _file: "0a1b2c.json" } })),
    );
    scrubHarFile(ws, path, registry());
    expect(readFileSync(join(ws, "0a1b2c.json"), "utf8")).toBe('{"password":"<PASSWORD>"}');
  });

  it("ignores a sidecar name that is not a bare file name", () => {
    mkdirSync(join(ws, "sub"));
    const path = join(ws, "sub", "x.har");
    writeFileSync(join(ws, "outside.txt"), "hunter2");
    writeFileSync(
      path,
      JSON.stringify(harWith({ content: { mimeType: "text/plain", _file: "../outside.txt" } })),
    );
    scrubHarFile(ws, path, registry());
    expect(readFileSync(join(ws, "outside.txt"), "utf8")).toBe("hunter2");
  });

  it("reports a missing file and a zip archive without throwing", () => {
    expect(scrubHarFile(ws, join(ws, "never.har"), registry())).toEqual({
      scrubbed: false,
      reason: "missing",
    });
    expect(scrubHarFile(ws, join(ws, "bundle.zip"), registry())).toEqual({
      scrubbed: false,
      reason: "zip",
    });
  });

  it("drops expanded sensitive headers, strips URL userinfo, and redacts built-in secrets", () => {
    const fakeGh = ["ghp", "FakeGitHubToken0123456789abcdef"].join("_");
    const fakeStripe = ["sk", "live", "FakeStripeKey0123456789abcdefgh"].join("_");
    const path = join(ws, "hardened.har");
    const doc = {
      log: {
        version: "1.2",
        entries: [
          {
            request: {
              method: "GET",
              url: `https://${["alice", "p)ss"].join(":")}@app.test/cb?tok=${fakeGh}`,
              headers: [
                { name: "X-API-Key", value: "raw-api-key" },
                { name: "X-CSRF-Token", value: "csrf-val" },
                { name: "X-Custom-Auth-Token", value: "custom-auth" },
                { name: "X-Echo", value: `seen ${fakeStripe}` },
              ],
            },
            response: {
              status: 302,
              redirectURL: `https://${["bob", "p)ss"].join(":")}@app.test:99999/next?k=secret`,
              headers: [{ name: "CF-Access-JWT-Assertion", value: "jwt-val" }],
              content: {
                mimeType: "application/json",
                encoding: "base64",
                text: Buffer.from(`{"tok":"${fakeGh}"}`, "utf8").toString("base64"),
              },
            },
          },
        ],
      },
    };
    writeFileSync(path, JSON.stringify(doc));
    expect(scrubHarFile(ws, path, null, true)).toEqual({ scrubbed: true });
    const text = readFileSync(path, "utf8");
    for (const leaked of [
      "raw-api-key",
      "csrf-val",
      "custom-auth",
      "jwt-val",
      "p)ss",
      fakeGh,
      fakeStripe,
    ]) {
      expect(text).not.toContain(leaked);
    }
    const entry = JSON.parse(text).log.entries[0];
    expect(entry.request.url).toBe("https://app.test/cb?tok=[REDACTED:github-token]");
    expect(entry.response.redirectURL).toBe("https://app.test:99999/next?…");
    expect(entry.request.headers).toEqual([
      { name: "X-API-Key", value: "" },
      { name: "X-CSRF-Token", value: "" },
      { name: "X-Custom-Auth-Token", value: "" },
      { name: "X-Echo", value: "seen [REDACTED:stripe-key]" },
    ]);
    expect(entry.response.headers).toEqual([{ name: "CF-Access-JWT-Assertion", value: "" }]);
    expect(Buffer.from(entry.response.content.text, "base64").toString("utf8")).toBe(
      '{"tok":"[REDACTED:github-token]"}',
    );
  });

  it("strips response content.text when keepBodies is false and keeps binary base64 untouched when true", () => {
    const omitPath = join(ws, "omit-body.har");
    writeFileSync(
      omitPath,
      JSON.stringify(
        harWith({
          content: {
            mimeType: "application/json",
            encoding: "base64",
            text: Buffer.from('{"secret":"value"}', "utf8").toString("base64"),
          },
        }),
      ),
    );
    scrubHarFile(ws, omitPath, null, false);
    const omitContent = JSON.parse(readFileSync(omitPath, "utf8")).log.entries[0].response.content;
    expect(omitContent).not.toHaveProperty("text");
    expect(omitContent).not.toHaveProperty("encoding");

    const binBase64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]).toString("base64");
    const keepPath = join(ws, "bin-body.har");
    writeFileSync(
      keepPath,
      JSON.stringify(
        harWith({ content: { mimeType: "image/png", encoding: "base64", text: binBase64 } }),
      ),
    );
    scrubHarFile(ws, keepPath, registry(), true);
    const keepContent = JSON.parse(readFileSync(keepPath, "utf8")).log.entries[0].response.content;
    expect(keepContent.text).toBe(binBase64);
  });
});

describe("scrubHarFile fails closed", () => {
  it("deletes a HAR it cannot parse, and the sidecar files it names", () => {
    const path = join(ws, "cut.har");
    writeFileSync(join(ws, "aa11.json"), '{"secret":"x"}');
    writeFileSync(join(ws, "bb22.txt"), "body");
    writeFileSync(join(ws, "keep.txt"), "unrelated");
    // Cut short mid-file, as a recorder that ran out of memory leaves it.
    const whole = JSON.stringify({
      log: {
        entries: [
          {
            request: { headers: [{ name: "Cookie", value: "sid=abc123" }] },
            response: { content: { _file: "aa11.json" } },
          },
          { response: { content: { _file: "bb22.txt" } } },
        ],
      },
    });
    writeFileSync(path, whole.slice(0, -4));
    const r = scrubHarFile(ws, path, registry());
    expect(r.scrubbed).toBe(false);
    expect(r.reason).toBe("unscrubbable");
    expect(r.discarded).toMatchObject({ why: "not valid JSON", sidecars: 2, deleted: true });
    expect(r.discarded!.bytes).toBe(whole.length - 4);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(ws, "aa11.json"))).toBe(false);
    expect(existsSync(join(ws, "bb22.txt"))).toBe(false);
    expect(existsSync(join(ws, "keep.txt"))).toBe(true);
  });

  it("keeps, masked, a sidecar another HAR in the directory also names", () => {
    writeFileSync(join(ws, "shared.json"), '{"password":"hunter2"}');
    writeFileSync(join(ws, "own.txt"), "body");
    const good = JSON.stringify(
      harWith({ content: { mimeType: "application/json", _file: "shared.json" } }),
    );
    writeFileSync(join(ws, "good.har"), good);
    const path = join(ws, "cut.har");
    writeFileSync(
      path,
      '{"log":{"entries":[{"response":{"content":{"_file":"shared.json"}}},{"response":{"content":{"_file":"own.txt"}}}',
    );
    const r = scrubHarFile(ws, path, registry());
    expect(r.discarded).toMatchObject({ sidecars: 1, kept: 1, deleted: true });
    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(ws, "own.txt"))).toBe(false);
    expect(readFileSync(join(ws, "shared.json"), "utf8")).toBe('{"password":"<PASSWORD>"}');
    expect(readFileSync(join(ws, "good.har"), "utf8")).toBe(good);
    expect(harDiscardWarning(path, r.discarded!)).toContain(
      "1 sidecar file(s) another HAR also uses were kept",
    );
  });

  // 0400 has no bit to tighten and refuses the owner's write. Root ignores it.
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "deletes a HAR it cannot write back, and the sidecar only it names",
    () => {
      const path = join(ws, "readonly.har");
      const body = join(ws, "0a1b2c.json");
      writeFileSync(body, '{"password":"hunter2"}');
      writeFileSync(
        path,
        JSON.stringify(
          harWith({ content: { mimeType: "application/json", _file: "0a1b2c.json" } }),
        ),
      );
      chmodSync(path, 0o400);
      const r = scrubHarFile(ws, path, registry());
      expect(r.discarded).toMatchObject({ why: "file error EACCES", sidecars: 1, deleted: true });
      expect(existsSync(path)).toBe(false);
      expect(existsSync(body)).toBe(false);
    },
  );

  it("never deletes a file outside the HAR's directory through a crafted _file", () => {
    mkdirSync(join(ws, "sub"));
    const path = join(ws, "sub", "x.har");
    writeFileSync(join(ws, "outside.txt"), "keep");
    writeFileSync(path, '{"log":{"entries":[{"response":{"content":{"_file":"../outside.txt"}}}');
    expect(scrubHarFile(ws, path, null).discarded?.deleted).toBe(true);
    expect(existsSync(join(ws, "outside.txt"))).toBe(true);
  });

  it("finds sidecar names across the scan's chunk boundaries", () => {
    const path = join(ws, "long.har");
    // The chunk ends inside `cc33.bin`.
    const pad = "p".repeat(1024 * 1024 - 28);
    writeFileSync(path, `{"log":{"x":"${pad}","_file":"cc33.bin","entries":[]}}`);
    const scan = scanSidecarNames(path);
    expect([...scan.names]).toEqual(["cc33.bin"]);
    expect(scan).toMatchObject({ readAll: true, closed: true });
  });

  it("describes the failure without quoting the file", () => {
    let parseErr: unknown;
    try {
      JSON.parse('{"Cookie":"sid=abc123"');
    } catch (e) {
      parseErr = e;
    }
    expect(scrubFailureReason(parseErr)).toBe("not valid JSON");
    expect(scrubFailureReason(Object.assign(new Error("x"), { code: "ERR_STRING_TOO_LONG" }))).toBe(
      "too large to read into memory",
    );
    const w = harDiscardWarning("/w/a.har", {
      bytes: 600_000_000,
      why: "too large to read into memory",
      sidecars: 0,
      deleted: true,
    });
    expect(w).toMatch(
      /600000000 bytes\) could not be scrubbed \(too large to read into memory\), so it was deleted/,
    );
    expect(w).not.toContain("abc123");
  });

  it("the finalizer returns a warning only when the file was deleted", () => {
    const ok = join(ws, "ok.har");
    writeFileSync(ok, JSON.stringify(harWith({})));
    const bad = join(ws, "bad.har");
    writeFileSync(bad, "{");
    const finalize = harFinalizer(ws, null, false);
    expect(finalize(ok)).toEqual({ warning: null, done: true });
    expect(finalize(bad).warning).toMatch(
      /could not be scrubbed \(not valid JSON\), so it was deleted/,
    );
    // A file not written yet stays queued.
    expect(finalize(join(ws, "later.har"))).toEqual({ warning: null, done: false });
  });
});

describe("discarding a HAR beside others it may share sidecars with", () => {
  /** A cut-short HAR naming `body.json`, and that sidecar. */
  function cutHar(name = "cut.har"): string {
    writeFileSync(join(ws, "body.json"), '{"password":"hunter2"}');
    const path = join(ws, name);
    writeFileSync(path, '{"log":{"entries":[{"response":{"content":{"_file":"body.json"}}}');
    return path;
  }
  const body = () => readFileSync(join(ws, "body.json"), "utf8");
  const MASKED = '{"password":"<PASSWORD>"}';

  it("keeps the sidecars, masked, while another recording runs in the directory", () => {
    const path = cutHar();
    const running = join(ws, "running");
    trackHarRecording(path);
    trackHarRecording(running);
    try {
      const r = scrubHarFile(ws, path, registry());
      expect(r.discarded).toMatchObject({ sidecars: 0, kept: 1, keptUnsure: true, deleted: true });
      expect(body()).toBe(MASKED);
      expect(existsSync(path)).toBe(false);
      expect(harDiscardWarning(path, r.discarded!)).toContain(
        "1 sidecar file(s) were kept, because another recording in the directory may use them",
      );
    } finally {
      untrackHarRecording(running);
      untrackHarRecording(path);
    }
  });

  it("deletes them when the only other recording runs in another directory", () => {
    const path = cutHar();
    mkdirSync(join(ws, "sub"));
    const elsewhere = join(ws, "sub", "x.har");
    trackHarRecording(path);
    trackHarRecording(elsewhere);
    try {
      expect(scrubHarFile(ws, path, registry()).discarded).toMatchObject({ sidecars: 1 });
      expect(existsSync(join(ws, "body.json"))).toBe(false);
    } finally {
      untrackHarRecording(elsewhere);
      untrackHarRecording(path);
    }
  });

  it("keeps them when another HAR is empty or cut short", () => {
    // The last one is cut between two entries, so it ends in a brace.
    const cuts = ["", '{"log":{"entries":[{"response":', '{"log":{"entries":[{"response":{}}'];
    for (const other of cuts) {
      writeFileSync(join(ws, "other.har"), other);
      const r = scrubHarFile(ws, cutHar(), registry());
      expect(r.discarded).toMatchObject({ sidecars: 0, kept: 1, keptUnsure: true });
      expect(body()).toBe(MASKED);
    }
  });

  it("keeps them when another HAR cannot be read", () => {
    // Mode bits do not stop root, or anyone on Windows.
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    writeFileSync(join(ws, "locked.har"), "{}", { mode: 0o000 });
    const r = scrubHarFile(ws, cutHar(), registry());
    expect(r.discarded).toMatchObject({ sidecars: 0, kept: 1, keptUnsure: true });
    expect(body()).toBe(MASKED);
  });

  it("keeps one a recording saved without a .har extension names", () => {
    writeFileSync(
      join(ws, "recording"),
      JSON.stringify(
        harWith({ content: { mimeType: "application/json", _file: "body.json" } }),
        null,
        2,
      ),
    );
    writeFileSync(join(ws, "notes.txt"), "not a recording");
    const r = scrubHarFile(ws, cutHar(), registry());
    expect(r.discarded).toMatchObject({ sidecars: 0, kept: 1 });
    expect(r.discarded).not.toHaveProperty("keptUnsure");
    expect(body()).toBe(MASKED);
  });
});

describe("request body sidecars", () => {
  /** A HAR whose one request body is in `file`, as Playwright's attach mode
   *  writes it: `text` empty, the bytes in `postData._file`. */
  function attached(file: string, mimeType: string): string {
    const path = join(ws, "attach.har");
    const postData = { mimeType, text: "", params: [], _file: file };
    writeFileSync(
      path,
      JSON.stringify({ log: { entries: [{ request: { postData }, response: {} }] } }),
    );
    return path;
  }

  it("masks a form post and makes its file owner-only", () => {
    writeFileSync(join(ws, "f0.dat"), "user=alice&password=hunter2", { mode: 0o644 });
    const path = attached("f0.dat", "application/x-www-form-urlencoded");
    expect(scrubHarFile(ws, path, registry(), true)).toEqual({ scrubbed: true });
    expect(readFileSync(join(ws, "f0.dat"), "utf8")).toBe("user=alice&password=<PASSWORD>");
    if (process.platform !== "win32") expect(statSync(join(ws, "f0.dat")).mode & 0o777).toBe(0o600);
  });

  it("makes the file owner-only when no secret is registered", () => {
    if (process.platform === "win32") return;
    writeFileSync(join(ws, "f1.json"), '{"password":"hunter2"}', { mode: 0o644 });
    scrubHarFile(ws, attached("f1.json", "application/json"), null, true);
    expect(statSync(join(ws, "f1.json")).mode & 0o777).toBe(0o600);
  });

  it("masks a multipart form and keeps the uploaded file's bytes", () => {
    const r = registry();
    r.register({ name: "PIN", value: "contrase\u00f1a" });
    const upload = Buffer.from([0x89, 0x50, 0xff, 0x00, 0x0a, 0xfe, 0xc3, 0x28]);
    const form = (password: string, pin: string) =>
      Buffer.concat([
        Buffer.from(
          `--b\r\nContent-Disposition: form-data; name="password"\r\n\r\n${password}\r\n` +
            `--b\r\nContent-Disposition: form-data; name="pin"\r\n\r\n${pin}\r\n` +
            `--b\r\nContent-Disposition: form-data; name="f"; filename="a.png"\r\n\r\n`,
        ),
        upload,
        Buffer.from("\r\n--b--\r\n"),
      ]);
    writeFileSync(join(ws, "f2.dat"), form("hunter2", "contrase\u00f1a"));
    scrubHarFile(ws, attached("f2.dat", "multipart/form-data; boundary=b"), r, true);
    expect(readFileSync(join(ws, "f2.dat")).equals(form("<PASSWORD>", "<PIN>"))).toBe(true);
  });

  describe("a body with too many lines for the per-line pass", () => {
    const body = (password: string) =>
      Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(`password=${password}` + "\n".repeat(MASK_MAX_LINES)),
      ]);
    const nonAscii = () => {
      const r = registry();
      r.register({ name: "PIN", value: "contrase\u00f1a" });
      return r;
    };

    it("is masked and kept when every registered value is ASCII", () => {
      writeFileSync(join(ws, "big.dat"), body("hunter2"));
      const path = attached("big.dat", "application/octet-stream");
      expect(scrubHarFile(ws, path, registry(), true)).toEqual({ scrubbed: true });
      expect(readFileSync(join(ws, "big.dat")).equals(body("<PASSWORD>"))).toBe(true);
    });

    it("is deleted with a warning when a registered value is not ASCII", () => {
      writeFileSync(join(ws, "big.dat"), body("hunter2"));
      const path = attached("big.dat", "application/octet-stream");
      const { warning } = harFinalizer(ws, nonAscii(), true)(path);
      expect(existsSync(join(ws, "big.dat"))).toBe(false);
      expect(warning).toMatch(/"big\.dat" \(too large to process\) .*so they were deleted/);
    });

    it("is kept with a warning when another HAR names it", () => {
      writeFileSync(join(ws, "big.dat"), body("hunter2"));
      const path = attached("big.dat", "application/octet-stream");
      writeFileSync(join(ws, "other.har"), readFileSync(path));
      const { warning } = harFinalizer(ws, nonAscii(), true)(path);
      expect(existsSync(join(ws, "big.dat"))).toBe(true);
      expect(warning).toMatch(/"big\.dat" .*were kept, .*may hold secrets in clear/);
    });
  });

  it("names a request body file it cannot mask", () => {
    mkdirSync(join(ws, "f3.dat"));
    const path = attached("f3.dat", "application/octet-stream");
    expect(harFinalizer(ws, registry(), true)(path).warning).toMatch(/sidecar file\(s\) "f3\.dat"/);
  });

  it("on a discard, deletes its own and keeps a shared one, masked past binary parts", () => {
    const binary = (password: string) =>
      Buffer.concat([Buffer.from(`password=${password}\n`), Buffer.from([0xff, 0xfe, 0x00])]);
    writeFileSync(join(ws, "shared.dat"), binary("hunter2"), { mode: 0o644 });
    writeFileSync(join(ws, "own.dat"), "password=hunter2");
    attached("shared.dat", "application/octet-stream");
    const cut = join(ws, "cut.har");
    writeFileSync(
      cut,
      '{"log":{"entries":[{"request":{"postData":{"_file":"shared.dat"}}},{"request":{"postData":{"_file":"own.dat"}}}',
    );
    const r = scrubHarFile(ws, cut, registry(), true);
    expect(r.discarded).toMatchObject({ sidecars: 1, kept: 1, deleted: true });
    expect(existsSync(join(ws, "own.dat"))).toBe(false);
    expect(readFileSync(join(ws, "shared.dat")).equals(binary("<PASSWORD>"))).toBe(true);
    if (process.platform !== "win32")
      expect(statSync(join(ws, "shared.dat")).mode & 0o777).toBe(0o600);
  });
});

describe("scrub edges", () => {
  it("a sidecar link that leaves the workspace does not stop the discard of the rest", () => {
    const outside = mkdtempSync(join(tmpdir(), "browx-har-outside-"));
    try {
      writeFileSync(join(outside, "target.txt"), "keep");
      symlinkSync(join(outside, "target.txt"), join(ws, "ln.txt"));
      writeFileSync(join(ws, "zz99.txt"), "body");
      const path = join(ws, "broken.har");
      writeFileSync(
        path,
        '{"log":{"entries":[{"response":{"content":{"_file":"ln.txt"}}},{"response":{"content":{"_file":"zz99.txt"}}}',
      );
      const r = scrubHarFile(ws, path, null);
      expect(r.discarded?.deleted).toBe(true);
      expect(existsSync(join(ws, "zz99.txt"))).toBe(false);
      expect(existsSync(join(outside, "target.txt"))).toBe(true);
      expect(readFileSync(join(outside, "target.txt"), "utf8")).toBe("keep");
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("a sidecar that cannot be masked is named, the HAR stays scrubbed, and the rest are handled", () => {
    const path = join(ws, "s.har");
    mkdirSync(join(ws, "dir.json")); // a directory where a text sidecar should be
    writeFileSync(join(ws, "ok.json"), '{"p":"hunter2"}');
    writeFileSync(
      path,
      JSON.stringify({
        log: {
          entries: [
            { response: { content: { mimeType: "application/json", _file: "dir.json" } } },
            { response: { content: { mimeType: "application/json", _file: "ok.json" } } },
          ],
        },
      }),
    );
    const out = harFinalizer(ws, registry(), false)(path);
    expect(out.done).toBe(true);
    expect(out.warning).toMatch(/was scrubbed, but its sidecar file\(s\) "dir\.json"/);
    expect(out.warning).not.toMatch(/left in place/);
    expect(readFileSync(join(ws, "ok.json"), "utf8")).toBe('{"p":"<PASSWORD>"}');
  });

  it("masks page titles and WebSocket message data", () => {
    const path = join(ws, "ws.har");
    writeFileSync(
      path,
      JSON.stringify({
        log: {
          pages: [{ title: "hello hunter2" }],
          entries: [{ _webSocketMessages: [{ type: "send", data: "pw=hunter2" }] }],
        },
      }),
    );
    scrubHarFile(ws, path, registry());
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain("hunter2");
    expect(text).toContain("<PASSWORD>");
  });

  it("makes every sidecar owner-only, and the leftover files in har/ at session open", () => {
    if (process.platform === "win32") return;
    const path = join(ws, "m.har");
    writeFileSync(join(ws, "img.png"), "x", { mode: 0o644 });
    writeFileSync(
      path,
      JSON.stringify(harWith({ content: { mimeType: "image/png", _file: "img.png" } })),
    );
    scrubHarFile(ws, path, null);
    expect(statSync(join(ws, "img.png")).mode & 0o777).toBe(0o600);
    mkdirSync(join(ws, "har", "sub"), { recursive: true });
    writeFileSync(join(ws, "har", "left.har"), "{}", { mode: 0o644 });
    tightenHarDir(ws);
    expect(statSync(join(ws, "har", "left.har")).mode & 0o777).toBe(0o600);
    expect(statSync(join(ws, "har", "sub")).isDirectory()).toBe(true);
    expect(statSync(join(ws, "har", "sub")).mode & 0o700).toBe(0o700);
  });
});

// 0400 has no bit to tighten and refuses the owner's write. Root ignores it.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "a sidecar whose masked text cannot be written back",
  () => {
    const RAW = '{"password":"hunter2"}';
    /** A whole HAR naming `body.json`, which is read-only. */
    function harWithLockedBody(): string {
      const path = join(ws, "s.har");
      writeFileSync(join(ws, "body.json"), RAW);
      chmodSync(join(ws, "body.json"), 0o400);
      writeFileSync(
        path,
        JSON.stringify(harWith({ content: { mimeType: "application/json", _file: "body.json" } })),
      );
      return path;
    }

    it("is deleted, and the warning says so", () => {
      const path = harWithLockedBody();
      const { warning } = harFinalizer(ws, registry(), false)(path);
      expect(existsSync(join(ws, "body.json"))).toBe(false);
      expect(existsSync(path)).toBe(true);
      expect(warning).toMatch(/"body\.json" \(file error EACCES\) .*so they were deleted/);
    });

    it("is kept with a warning when another HAR names it", () => {
      const path = harWithLockedBody();
      writeFileSync(join(ws, "other.har"), readFileSync(path));
      const { warning } = harFinalizer(ws, registry(), false)(path);
      expect(readFileSync(join(ws, "body.json"), "utf8")).toBe(RAW);
      expect(warning).toMatch(/"body\.json" .*were kept, .*may hold secrets in clear/);
    });

    it("is kept with a warning while another recording runs in the directory", () => {
      const path = harWithLockedBody();
      const running = join(ws, "running.har");
      trackHarRecording(running);
      try {
        const r = scrubHarFile(ws, path, registry());
        expect(r.sidecarFailures).toEqual([
          { name: "body.json", why: "file error EACCES", left: "needed" },
        ]);
        expect(readFileSync(join(ws, "body.json"), "utf8")).toBe(RAW);
      } finally {
        untrackHarRecording(running);
      }
    });

    it("stays when there is no secret to mask", () => {
      expect(scrubHarFile(ws, harWithLockedBody(), null)).toEqual({ scrubbed: true });
      expect(existsSync(join(ws, "body.json"))).toBe(true);
    });
  },
);

describe("a sidecar that cannot be deleted", () => {
  it("is named in the warning of a discarded HAR", () => {
    mkdirSync(join(ws, "dir.json"));
    const path = join(ws, "cut.har");
    writeFileSync(path, '{"log":{"entries":[{"response":{"content":{"_file":"dir.json"}}}');
    const { warning } = harFinalizer(ws, registry(), false)(path);
    expect(existsSync(path)).toBe(false);
    expect(warning).toContain('"dir.json" could not be deleted');
  });
});

describe.skipIf(process.platform === "win32")("a file whose mode cannot be changed", () => {
  /** A HAR and its sidecar, both readable by other users. */
  function looseHar(): string {
    const path = join(ws, "loose.har");
    writeFileSync(join(ws, "body.json"), '{"password":"hunter2"}');
    writeFileSync(
      path,
      JSON.stringify(harWith({ content: { mimeType: "application/json", _file: "body.json" } })),
    );
    chmodSync(join(ws, "body.json"), 0o644);
    chmodSync(path, 0o644);
    return path;
  }

  it("is masked, kept and named in the agent's warning, for the HAR and a sidecar", () => {
    const path = looseHar();
    foreign.add("loose.har").add("body.json");
    const finalize = harFinalizer(ws, registry(), false);
    const said = /was scrubbed, but "loose\.har", "body\.json" could not be made owner-only/;
    expect(finalize(path).warning).toMatch(said);
    expect(readFileSync(join(ws, "body.json"), "utf8")).toBe('{"password":"<PASSWORD>"}');
    // The server log names a file once. The agent is told on every scrub.
    expect(finalize(path).warning).toMatch(said);
  });

  it("is named when it is kept from a discarded HAR", () => {
    looseHar();
    foreign.add("body.json");
    const cut = join(ws, "cut.har");
    writeFileSync(cut, '{"log":{"entries":[{"response":{"content":{"_file":"body.json"}}}');
    const { warning } = harFinalizer(ws, registry(), false)(cut);
    expect(warning).toContain('"body.json" could not be made owner-only');
    expect(readFileSync(join(ws, "body.json"), "utf8")).toBe('{"password":"<PASSWORD>"}');
  });

  it("reaches the agent when a new session finds it in har/", () => {
    mkdirSync(join(ws, "har"));
    writeFileSync(join(ws, "har", "left.har"), "{}");
    chmodSync(join(ws, "har", "left.har"), 0o644);
    foreign.add("left.har");
    const state = newHarRecorderState();
    sessionHarFinalizer(ws, null, false, state);
    expect(state.warnings).toEqual([expect.stringContaining('"left.har"')]);
    expect(state.notices).toEqual(state.warnings);
  });
});

describe("scrubHarDocument text sidecars", () => {
  const sidecarsFor = (mimeType: string): string[] =>
    scrubHarDocument(harWith({ content: { mimeType, _file: "body" } }), (s) => s);

  it.each([
    "application/problem+json",
    "application/ld+json; charset=utf-8",
    "application/atom+xml",
    "application/xhtml+xml",
    "application/x-javascript",
    "application/ecmascript",
    "application/graphql",
    "image/svg+xml",
    "image/svg",
  ])("masks a %s sidecar", (mimeType) => {
    expect(sidecarsFor(mimeType)).toEqual(["body"]);
  });

  it.each(["image/png", "application/octet-stream", "font/woff2"])("leaves %s alone", (mime) => {
    expect(sidecarsFor(mime)).toEqual([]);
  });
});
