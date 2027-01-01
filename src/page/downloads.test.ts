import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DownloadsRegistry,
  attachDownloadCapture,
  mimeTypeFromName,
  readCapturedBytes,
  sanitiseFilename,
} from "./downloads.js";
import { SecretRegistry } from "../util/secrets.js";

describe("sanitiseFilename", () => {
  it("replaces each character Windows refuses with an underscore on disk", () => {
    expect(sanitiseFilename('a<b>c:d"e|f?g*h.txt')).toBe("a_b_c_d_e_f_g_h.txt");
    expect(sanitiseFilename("<NAME>")).toBe("_NAME_");
    expect(sanitiseFilename("<<NAME>>.csv")).toBe("__NAME__.csv");
    expect(sanitiseFilename("???")).toBe("___");
  });
  it("keeps those characters in the caller form", () => {
    expect(sanitiseFilename("<NAME>", "caller")).toBe("<NAME>");
    expect(sanitiseFilename('a<b>c:d"e|f?g*h/i.txt', "caller")).toBe('a<b>c:d"e|f?g*h_i.txt');
  });
  it("strips path separators (forward + back)", () => {
    expect(sanitiseFilename("a/b/c.pdf")).toBe("a_b_c.pdf");
    expect(sanitiseFilename("a\\b\\c.pdf")).toBe("a_b_c.pdf");
  });

  it("strips leading dots so the on-disk file isn't hidden", () => {
    expect(sanitiseFilename(".bashrc")).toBe("bashrc");
    expect(sanitiseFilename("...evil.sh")).toBe("evil.sh");
  });

  it("caps very long names", () => {
    const big = "a".repeat(500) + ".pdf";
    const out = sanitiseFilename(big);
    expect(out.length).toBeLessThanOrEqual(200);
  });

  it("prefixes Windows reserved device names on disk while preserving caller form", () => {
    expect(sanitiseFilename("CON")).toBe("_CON");
    expect(sanitiseFilename("con.txt")).toBe("_con.txt");
    expect(sanitiseFilename("NUL.tar.gz")).toBe("_NUL.tar.gz");
    expect(sanitiseFilename("COM1")).toBe("_COM1");
    expect(sanitiseFilename("lpt9.pdf")).toBe("_lpt9.pdf");
    expect(sanitiseFilename("CON.txt", "caller")).toBe("CON.txt");
    expect(sanitiseFilename("COM0.txt")).toBe("COM0.txt");
    expect(sanitiseFilename("console.txt")).toBe("console.txt");
  });

  it("strips trailing dots and spaces exposed by the 200-char cap", () => {
    expect(sanitiseFilename("a".repeat(199) + ".pdf")).toBe("a".repeat(199));
    expect(sanitiseFilename("a".repeat(199) + " tail.pdf")).toBe("a".repeat(199));
    const cappedReserved = sanitiseFilename("CON." + "a".repeat(250));
    expect(cappedReserved.length).toBeLessThanOrEqual(200);
    expect(cappedReserved.startsWith("_CON.")).toBe(true);
  });

  it('falls back to "download" on empty / all-stripped input', () => {
    expect(sanitiseFilename("")).toBe("download");
    expect(sanitiseFilename("/")).toBe("download");
    expect(sanitiseFilename("...")).toBe("download");
  });
});

describe("mimeTypeFromName", () => {
  it("infers common types", () => {
    expect(mimeTypeFromName("a.pdf")).toBe("application/pdf");
    expect(mimeTypeFromName("a.CSV")).toBe("text/csv");
    expect(mimeTypeFromName("a.png")).toBe("image/png");
    expect(mimeTypeFromName("a.zip")).toBe("application/zip");
  });

  it("returns undefined for unknown / extension-less", () => {
    expect(mimeTypeFromName("README")).toBeUndefined();
    expect(mimeTypeFromName("a.bogus")).toBeUndefined();
  });
});

describe("DownloadsRegistry", () => {
  it("records entries with monotonic ids and tracks since(ts)", () => {
    const reg = new DownloadsRegistry("/tmp/x");
    const a = reg.record({
      suggestedFilename: "a.pdf",
      sizeBytes: 1,
      path: "/tmp/x/a",
      capturedAt: 100,
    });
    const b = reg.record({
      suggestedFilename: "b.csv",
      sizeBytes: 2,
      path: "/tmp/x/b",
      capturedAt: 200,
    });
    expect(a.id).toBe("d1");
    expect(b.id).toBe("d2");
    expect(reg.get("d1")?.suggestedFilename).toBe("a.pdf");
    expect(reg.since(150).map((d) => d.id)).toEqual(["d2"]);
    expect(reg.since(50).map((d) => d.id)).toEqual(["d1", "d2"]);
  });
});

describe("DownloadsRegistry pending captures", () => {
  const record = (reg: DownloadsRegistry, name: string, capturedAt: number) =>
    reg.record({ suggestedFilename: name, sizeBytes: 1, path: `/tmp/x/${name}`, capturedAt });

  it("drops a pending capture once an action window slices it", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const reg = new DownloadsRegistry("/tmp/x");
      record(reg, "a", 10_000);
      expect(reg.pendingCount()).toBe(1);
      reg.since(5_000);
      expect(reg.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops a pending capture nobody claimed after the timeout", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const reg = new DownloadsRegistry("/tmp/x");
      record(reg, "a", 10_000);
      vi.setSystemTime(10_000 + DownloadsRegistry.PENDING_TTL_MS + 1);
      expect(reg.pendingCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("readCapturedBytes", () => {
  it("returns base64 + size for a captured file", () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      const p = join(dir, "x.txt");
      writeFileSync(p, "hello");
      reg.record({
        suggestedFilename: "x.txt",
        mimeType: "text/plain",
        sizeBytes: 5,
        path: p,
        capturedAt: Date.now(),
      });
      const r = readCapturedBytes(reg, "d1");
      expect(r.bytes).toBe(5);
      expect(Buffer.from(r.base64 ?? "", "base64").toString()).toBe("hello");
      expect(r.path).toBe(p);
      expect(r.mimeType).toBe("text/plain");
      expect(r.suggestedFilename).toBe("x.txt");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a file over the byte cap, naming the cap and the saved path", () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      const p = join(dir, "big.bin");
      writeFileSync(p, "0123456789");
      reg.record({ suggestedFilename: "big.bin", sizeBytes: 10, path: p, capturedAt: Date.now() });
      let message = "";
      try {
        readCapturedBytes(reg, "d1", { maxBytes: 4 });
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message).toContain("4-byte limit");
      expect(message).toContain(p);
      // A file at the cap still reads.
      expect(readCapturedBytes(reg, "d1", { maxBytes: 10 }).bytes).toBe(10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pathOnly returns size and path without reading the file or applying the cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      const p = join(dir, "big.bin");
      writeFileSync(p, "0123456789");
      reg.record({ suggestedFilename: "big.bin", sizeBytes: 10, path: p, capturedAt: Date.now() });
      const r = readCapturedBytes(reg, "d1", { pathOnly: true, maxBytes: 4 });
      expect(r.base64).toBeUndefined();
      expect(r.bytes).toBe(10);
      expect(r.path).toBe(p);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws on unknown id with a hint to call downloads_capture first", () => {
    const reg = new DownloadsRegistry("/tmp/x");
    expect(() => readCapturedBytes(reg, "d999")).toThrow(/unknown id .* downloads_capture/);
  });

  it("throws when the file vanished from disk", () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      const p = join(dir, "gone.txt");
      reg.record({ suggestedFilename: "gone.txt", sizeBytes: 0, path: p, capturedAt: Date.now() });
      expect(() => readCapturedBytes(reg, "d1")).toThrow(/file vanished/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("attachDownloadCapture in an attached session", () => {
  function emitter(opener: unknown = null) {
    const listeners = new Map<string, (arg: unknown) => void>();
    return {
      listeners,
      on: (event: string, cb: (arg: unknown) => void) => listeners.set(event, cb),
      off: (event: string) => listeners.delete(event),
      opener: () => Promise.resolve(opener),
    };
  }

  it("listens on its own tab and popups, never on the whole context", async () => {
    const context = emitter();
    const root = emitter();
    const theirs = emitter();
    const popup = emitter(root);
    const reg = new DownloadsRegistry(tmpdir());
    const detach = attachDownloadCapture(context as any, reg, { root: root as any });
    context.listeners.get("page")!(theirs);
    context.listeners.get("page")!(popup);
    await new Promise((r) => setTimeout(r, 0));
    expect(context.listeners.has("download")).toBe(false);
    expect(theirs.listeners.has("download")).toBe(false);
    for (const page of [root, popup]) {
      const cancel = vi.fn(async () => undefined);
      page.listeners.get("download")!({ cancel });
      expect(cancel).toHaveBeenCalled();
    }
    detach();
    expect(root.listeners.size + popup.listeners.size + context.listeners.size).toBe(0);
  });

  it("adds no listener to a popup still being identified at detach", async () => {
    const context = emitter();
    const root = emitter();
    const popup = emitter(root);
    const reg = new DownloadsRegistry(tmpdir());
    const detach = attachDownloadCapture(context as any, reg, { root: root as any });
    context.listeners.get("page")!(popup);
    detach();
    await new Promise((r) => setTimeout(r, 0));
    expect(popup.listeners.size).toBe(0);
  });
});

describe("attachDownloadCapture", () => {
  type DownloadListener = (download: unknown) => void;
  function fakeContextAndDownload(suggestedFilename: string, body = "DATA") {
    let listener: DownloadListener | undefined;
    let onClose: (() => void) | undefined;
    const context = {
      on: (event: string, cb: DownloadListener) => {
        if (event === "download") listener = cb;
        if (event === "close") onClose = cb as () => void;
      },
    };
    const saveCalls: string[] = [];
    let cancelled = 0;
    const download = {
      suggestedFilename: () => suggestedFilename,
      saveAs: vi.fn(async (path: string) => {
        saveCalls.push(path);
        writeFileSync(path, body);
      }),
      cancel: vi.fn(async () => {
        cancelled++;
      }),
      delete: vi.fn(async () => undefined),
      // The browser's finished temp file, outside the storage dir.
      path: vi.fn(async () => {
        const tmp = join(mkdtempSync(join(tmpdir(), "brx-dl-tmp-")), "t");
        writeFileSync(tmp, body);
        return tmp;
      }),
    };
    return {
      context,
      download,
      listener: () => listener,
      saveCalls,
      cancelled: () => cancelled,
      close: () => onClose?.(),
    };
  }

  it("discards the download when captureOn=false (cancels, records nothing)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      const f = fakeContextAndDownload("note.pdf");

      attachDownloadCapture(f.context as any, reg);
      const cb = f.listener();
      expect(cb).toBeDefined();
      cb!(f.download);
      // listener is sync-fire-and-forget: wait for the inner async cancel path.
      await vi.waitFor(
        () => {
          expect(f.cancelled()).toBe(1);
        },
        { timeout: 2_000, interval: 5 },
      );
      expect(reg.list()).toEqual([]);
      expect(f.saveCalls.length).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("persists + records when captureOn=true", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      reg.captureOn = true;
      const f = fakeContextAndDownload("report.pdf");

      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(
        () => {
          expect(reg.list()).toHaveLength(1);
        },
        { timeout: 2_000, interval: 5 },
      );
      const all = reg.list();
      expect(all.length).toBe(1);
      expect(all[0]!.suggestedFilename).toBe("report.pdf");
      expect(all[0]!.mimeType).toBe("application/pdf");
      expect(all[0]!.sizeBytes).toBe(4);
      expect(all[0]!.path.startsWith(dir)).toBe(true);
      expect(existsSync(all[0]!.path)).toBe(true);
      expect(readFileSync(all[0]!.path, "utf8")).toBe("DATA");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deletes Playwright's copy once the file is saved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      reg.captureOn = true;
      const f = fakeContextAndDownload("a.txt");
      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(() => expect(f.download.delete).toHaveBeenCalledTimes(1), {
        timeout: 2_000,
        interval: 5,
      });
      expect(reg.list()).toHaveLength(1);
      expect(reg.inFlight).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a download over the per-file limit: deletes both copies and records why", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      reg.captureOn = true;
      reg.maxBytes = 10;
      const f = fakeContextAndDownload("big.bin", "x".repeat(11));
      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(() => expect(f.download.delete).toHaveBeenCalledTimes(1), {
        timeout: 2_000,
        interval: 5,
      });
      const [entry] = reg.list();
      expect(entry!.path).toBe("");
      expect(entry!.sizeBytes).toBe(11);
      expect(entry!.refused).toMatch(/over the 0\.0 MiB download limit.*BROWX_DOWNLOAD_MAX_MB/);
      expect(f.saveCalls).toEqual([]);
      expect(() => readCapturedBytes(reg, entry!.id)).toThrow(/was not kept/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("never copies an oversized download into the workspace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      reg.captureOn = true;
      reg.maxBytes = 10;
      const f = fakeContextAndDownload("big.bin", "x".repeat(11));
      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(() => expect(reg.list()).toHaveLength(1), { timeout: 2_000, interval: 5 });
      expect(f.saveCalls).toEqual([]);
      expect(reg.list()[0]!.refused).toMatch(/up to 65536 MiB/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the slot back and cancels when the download never finishes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      reg.captureOn = true;
      reg.maxWaitMs = 20;
      const f = fakeContextAndDownload("stuck.bin");
      f.download.path.mockImplementation(() => new Promise<string>(() => undefined));
      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(() => expect(f.cancelled()).toBe(1), { timeout: 2_000, interval: 5 });
      expect(reg.inFlight).toBe(0);
      expect(f.saveCalls).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the slot back when the context closes mid-download", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      reg.captureOn = true;
      const f = fakeContextAndDownload("stuck.bin");
      f.download.path.mockImplementation(() => new Promise<string>(() => undefined));
      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(() => expect(reg.inFlight).toBe(1), { timeout: 2_000, interval: 5 });
      f.close();
      await vi.waitFor(() => expect(reg.inFlight).toBe(0), { timeout: 2_000, interval: 5 });
      expect(f.cancelled()).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("cancels a download past the in-flight limit and records it as refused", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      reg.captureOn = true;
      reg.inFlight = DownloadsRegistry.MAX_IN_FLIGHT;
      const f = fakeContextAndDownload("c.txt");
      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(() => expect(f.cancelled()).toBe(1), { timeout: 2_000, interval: 5 });
      expect(f.saveCalls).toEqual([]);
      const [entry] = reg.since(0);
      expect(entry).toMatchObject({ suggestedFilename: "c.txt", path: "", sizeBytes: 0 });
      expect(entry!.refused).toMatch(/^8 downloads were already being saved.*cancelled/);
      expect(() => readCapturedBytes(reg, entry!.id)).toThrow(/"c\.txt" was not kept: 8 downloads/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a refused download never evicts a saved file, and refusals have their own cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      const fields = { suggestedFilename: "x.txt", sizeBytes: 0, capturedAt: Date.now() };
      const refuse = () => reg.record({ ...fields, path: "", refused: "too many" });
      const save = (i: number) => {
        const path = join(dir, `saved-${i}.txt`);
        writeFileSync(path, "DATA");
        return reg.record({ ...fields, path });
      };
      const files = Array.from({ length: DownloadsRegistry.MAX_FILES }, (_, i) => save(i));
      // At the file cap with no older refusal to drop.
      refuse();
      expect(reg.get(files[0]!.id)).toBeDefined();
      expect(existsSync(files[0]!.path)).toBe(true);
      for (let i = 0; i < 300; i++) refuse();
      expect(files.every((f) => existsSync(f.path) && reg.get(f.id))).toBe(true);
      expect(reg.list().filter((d) => d.refused)).toHaveLength(DownloadsRegistry.MAX_REFUSED);
      // One more file evicts the oldest file and no refusal.
      save(files.length);
      expect(reg.get(files[0]!.id)).toBeUndefined();
      expect(existsSync(files[0]!.path)).toBe(false);
      expect(existsSync(files[1]!.path)).toBe(true);
      expect(reg.list().filter((d) => d.refused)).toHaveLength(DownloadsRegistry.MAX_REFUSED);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("masks a registered value in the name before rewriting and cutting it, on disk too", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const secrets = new SecretRegistry();
      // A value with `/` and `..`: the rewrite would change it so the mask no
      // longer matches, and the 200-character cut would split it.
      const value = "tok/../" + "v".repeat(30);
      secrets.register({ name: "TOKEN", value });
      const reg = new DownloadsRegistry(dir);
      reg.setSecrets(secrets);
      reg.captureOn = true;
      const f = fakeContextAndDownload("r".repeat(189) + value + ".csv");

      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(
        () => {
          expect(reg.list()).toHaveLength(1);
        },
        { timeout: 2_000, interval: 5 },
      );
      const [entry] = reg.list();
      expect(entry!.suggestedFilename).toBe("r".repeat(189) + "<TOKEN>.csv");
      expect(entry!.rawSuggestedFilename).toBeUndefined();
      expect(entry!.path.endsWith("-" + "r".repeat(189) + "_TOKEN_.csv")).toBe(true);
      expect(existsSync(entry!.path)).toBe(true);
      expect(JSON.stringify(entry)).not.toContain("tok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes an unmasked name with Windows-illegal characters under underscores", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      reg.captureOn = true;
      const f = fakeContextAndDownload('q1: "draft"?.csv');

      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(
        () => {
          expect(reg.list()).toHaveLength(1);
        },
        { timeout: 2_000, interval: 5 },
      );
      const [entry] = reg.list();
      expect(entry!.suggestedFilename).toBe('q1: "draft"?.csv');
      expect(entry!.rawSuggestedFilename).toBeUndefined();
      expect(entry!.mimeType).toBe("text/csv");
      expect(entry!.path.endsWith("-q1_ _draft__.csv")).toBe(true);
      expect(existsSync(entry!.path)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prefixes a reserved Windows device name containing a masked secret on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const secrets = new SecretRegistry();
      secrets.register({ name: "TOKEN", value: "sec_abcdef123456" });
      const reg = new DownloadsRegistry(dir);
      reg.setSecrets(secrets);
      reg.captureOn = true;
      const f = fakeContextAndDownload("CON.sec_abcdef123456");

      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(
        () => {
          expect(reg.list()).toHaveLength(1);
        },
        { timeout: 2_000, interval: 5 },
      );
      const [entry] = reg.list();
      expect(entry!.suggestedFilename).toBe("CON.<TOKEN>");
      expect(entry!.rawSuggestedFilename).toBeUndefined();
      expect(entry!.path.endsWith("-_CON._TOKEN_")).toBe(true);
      expect(existsSync(entry!.path)).toBe(true);
      expect(JSON.stringify(entry)).not.toContain("sec_abcdef123456");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sanitises a traversal-shaped suggested filename before writing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "brx-dl-"));
    try {
      const reg = new DownloadsRegistry(dir);
      reg.captureOn = true;
      const f = fakeContextAndDownload("../../../etc/passwd");

      attachDownloadCapture(f.context as any, reg);
      f.listener()!(f.download);
      await vi.waitFor(
        () => {
          expect(reg.list()).toHaveLength(1);
        },
        { timeout: 2_000, interval: 5 },
      );
      const [entry] = reg.list();
      expect(entry).toBeDefined();
      // on-disk path is inside the storage dir.
      expect(entry!.path.startsWith(dir)).toBe(true);
      // on-disk filename has no separators (path-traversal is impossible
      // once separators are gone — the literal substring ".." can survive in
      // the safe-name but it cannot navigate the filesystem without `/`).
      const base = entry!.path.slice(dir.length + 1);
      expect(base).not.toContain("/");
      expect(base).not.toContain("\\");
      // raw filename is preserved alongside the sanitised one.
      expect(entry!.rawSuggestedFilename).toBe("../../../etc/passwd");
      // sanitised name doesn't START with a dot (no hidden-file write).
      expect(entry!.suggestedFilename.startsWith(".")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
