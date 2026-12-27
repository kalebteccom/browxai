import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readBoundedRegularFile, stripProtoReviver } from "./bounded-file-read.js";

describe("readBoundedRegularFile", () => {
  it("reads a regular file within the byte cap", () => {
    const dir = mkdtempSync(join(tmpdir(), "browx-bfr-"));
    try {
      const file = join(dir, "ok.txt");
      writeFileSync(file, "hello world", "utf8");
      const out = readBoundedRegularFile(file, { maxBytes: 64, tool: "test", noFollow: true });
      expect(out.toString("utf8")).toBe("hello world");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses files exceeding maxBytes and supports custom onTooLarge errors", () => {
    const dir = mkdtempSync(join(tmpdir(), "browx-bfr-"));
    try {
      const file = join(dir, "big.bin");
      writeFileSync(file, Buffer.alloc(128, 0x61));
      expect(() =>
        readBoundedRegularFile(file, { maxBytes: 64, tool: "test", noFollow: true }),
      ).toThrow(/exceeds the 64-byte limit/);
      expect(() =>
        readBoundedRegularFile(file, {
          maxBytes: 64,
          tool: "test",
          onTooLarge: (sz) => new Error(`custom too large: ${sz}`),
        }),
      ).toThrow(/custom too large: 128/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses directories, NUL bytes, and invalid maxBytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "browx-bfr-"));
    try {
      const sub = join(dir, "sub");
      mkdirSync(sub);
      expect(() =>
        readBoundedRegularFile(sub, { maxBytes: 64, tool: "test", noFollow: true }),
      ).toThrow(/not a regular file/);
      expect(() => readBoundedRegularFile(sub, { maxBytes: 64, tool: "test" })).toThrow(
        /not a regular file/,
      );
      expect(() =>
        readBoundedRegularFile(`${dir}/bad\0path`, { maxBytes: 64, tool: "test" }),
      ).toThrow(/invalid file path/);
      for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
        expect(() => readBoundedRegularFile(dir, { maxBytes: bad, tool: "test" })).toThrow(
          RangeError,
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("propagates ENOENT for missing files regardless of noFollow", () => {
    const dir = mkdtempSync(join(tmpdir(), "browx-bfr-"));
    try {
      const missing = join(dir, "does-not-exist.txt");
      for (const noFollow of [false, true]) {
        let caught: unknown;
        try {
          readBoundedRegularFile(missing, { maxBytes: 64, tool: "test", noFollow });
        } catch (err) {
          caught = err;
        }
        expect(caught).toMatchObject({ code: "ENOENT" });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("refuses symbolic links when noFollow is true", () => {
    const dir = mkdtempSync(join(tmpdir(), "browx-bfr-"));
    try {
      const target = join(dir, "real.txt");
      const link = join(dir, "link.txt");
      writeFileSync(target, "secret", "utf8");
      symlinkSync(target, link);
      expect(() =>
        readBoundedRegularFile(link, { maxBytes: 64, tool: "test", noFollow: true }),
      ).toThrow(/symbolic link/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stripProtoReviver", () => {
  it("drops __proto__ keys while preserving normal fields", () => {
    const parsed = JSON.parse(
      '{"ok":true,"__proto__":{"polluted":1},"nested":{"__proto__":2,"a":3}}',
      stripProtoReviver,
    ) as Record<string, unknown>;
    expect(parsed).toEqual({ ok: true, nested: { a: 3 } });
    expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(parsed.nested as object, "__proto__")).toBe(false);
  });
});
