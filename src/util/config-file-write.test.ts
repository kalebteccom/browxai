import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFIG_TEMP_INFIX,
  ConfigWriteError,
  MAX_CONFIG_FILE_BYTES,
  editConfigFile,
  readConfigBytes,
} from "./config-file-write.js";
import { protectedFileCopy } from "./workspace.js";

const posix = process.platform !== "win32";

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "browx-cfg-write-"));
  file = join(dir, "config.json");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const anyShape = () => undefined;
const objectShape = (raw: unknown) => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("top level is not an object");
};

function refusal(fn: () => void): ConfigWriteError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigWriteError);
    return e as ConfigWriteError;
  }
  throw new Error("expected a ConfigWriteError");
}

describe("editConfigFile", () => {
  it("creates a missing file from an empty object", () => {
    editConfigFile(file, objectShape, (f) => {
      f.user = { headless: true };
    });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ user: { headless: true } });
  });

  it("applies the edit to the file on disk, keeping every key it does not touch", () => {
    writeFileSync(
      file,
      JSON.stringify({ user: { capabilities: ["read"], extra: { a: 1 } }, mine: [1, "x"] }),
    );
    editConfigFile(file, objectShape, (f) => {
      f.project = { headless: true };
    });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      user: { capabilities: ["read"], extra: { a: 1 } },
      mine: [1, "x"],
      project: { headless: true },
    });
  });

  it.runIf(posix)("leaves the file at 0600, with no temp file behind", () => {
    writeFileSync(file, "{}");
    chmodSync(file, 0o644);
    editConfigFile(file, objectShape, (f) => {
      f.user = {};
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("names its temp file so workspace protection covers it", () => {
    const name = `.config.json${CONFIG_TEMP_INFIX}0a1b2c3d`;
    expect(protectedFileCopy(name)).toBe("config.json");
  });

  it("refuses a file that does not parse, and leaves its bytes alone", () => {
    writeFileSync(file, "{ not json");
    const e = refusal(() => editConfigFile(file, objectShape, () => undefined));
    expect(e.code).toBe("config-not-written");
    expect(e.reason).toMatch(/malformed/);
    expect(e.message).toMatch(/left as it is/);
    expect(readFileSync(file, "utf8")).toBe("{ not json");
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("refuses a file the shape check rejects, and never runs the edit", () => {
    writeFileSync(file, "[1,2]");
    let ran = false;
    const e = refusal(() =>
      editConfigFile(file, objectShape, () => {
        ran = true;
      }),
    );
    expect(e.reason).toMatch(/top level is not an object/);
    expect(ran).toBe(false);
    expect(readFileSync(file, "utf8")).toBe("[1,2]");
  });

  it.runIf(posix)("refuses a symlink, and writes neither the link nor its target", () => {
    const target = join(dir, "elsewhere.json");
    writeFileSync(target, "{}");
    symlinkSync(target, file);
    const e = refusal(() =>
      editConfigFile(file, anyShape, (f) => {
        f.user = {};
      }),
    );
    expect(e.reason).toBe("it is a symbolic link");
    expect(readFileSync(target, "utf8")).toBe("{}");
    expect(readdirSync(dir).sort()).toEqual(["config.json", "elsewhere.json"]);
  });

  it.runIf(posix)("refuses a dangling symlink instead of creating its target", () => {
    symlinkSync(join(dir, "nowhere.json"), file);
    const e = refusal(() => editConfigFile(file, anyShape, () => undefined));
    expect(e.reason).toBe("it is a symbolic link");
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("refuses something that is not a regular file", () => {
    mkdirSync(file);
    const e = refusal(() => editConfigFile(file, anyShape, () => undefined));
    expect(e.reason).toBe("it is not a regular file");
  });

  it.runIf(posix)("refuses a hardlinked config file", () => {
    const other = join(dir, "hardlink.json");
    writeFileSync(file, "{}");
    linkSync(file, other);
    const e = refusal(() => editConfigFile(file, anyShape, () => undefined));
    expect(e.refusal).toBe("not-regular");
    expect(e.reason).toBe("it has multiple hard links");
    expect(readFileSync(other, "utf8")).toBe("{}");
  });

  it("refuses a file over the size cap", () => {
    writeFileSync(file, Buffer.alloc(MAX_CONFIG_FILE_BYTES + 1, 0x20));
    const e = refusal(() => editConfigFile(file, anyShape, () => undefined));
    expect(e.reason).toMatch(/larger than/);
  });

  it("refuses an edit whose serialized JSON exceeds MAX_CONFIG_FILE_BYTES", () => {
    writeFileSync(file, "{}");
    const e = refusal(() =>
      editConfigFile(file, objectShape, (f) => {
        f.blob = "x".repeat(MAX_CONFIG_FILE_BYTES);
      }),
    );
    expect(e.refusal).toBe("too-large");
    expect(e.reason).toMatch(/larger than/);
    expect(readFileSync(file, "utf8")).toBe("{}");
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("uses a 32-hex-character (16-byte) temp suffix", () => {
    let tmpName = "";
    writeFileSync(file, "{}");
    editConfigFile(
      file,
      objectShape,
      (f) => {
        f.ok = true;
      },
      {
        rename: (from, to) => {
          tmpName = from;
          renameSync(from, to);
        },
      },
    );
    expect(tmpName).toMatch(/\.config\.json\.browxai-tmp-[0-9a-f]{32}$/);
  });

  it("applies the edit again when the file changes between the read and the rename", () => {
    writeFileSync(file, JSON.stringify({ user: { capabilities: ["read"] } }));
    let calls = 0;
    editConfigFile(file, objectShape, (f) => {
      calls++;
      // The first time, another writer replaces the file after this read.
      if (calls === 1)
        writeFileSync(file, JSON.stringify({ user: { capabilities: ["read", "action"] } }));
      (f.user as Record<string, unknown>).headless = true;
    });
    expect(calls).toBe(2);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      user: { capabilities: ["read", "action"], headless: true },
    });
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("gives up when the file keeps changing, and leaves the other writer's bytes", () => {
    writeFileSync(file, "{}");
    let n = 0;
    const e = refusal(() =>
      editConfigFile(file, objectShape, (f) => {
        n++;
        writeFileSync(file, JSON.stringify({ other: n }));
        f.mine = true;
      }),
    );
    expect(e.reason).toMatch(/kept changing/);
    expect(n).toBe(3);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ other: 3 });
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });

  it("retries transient EPERM/EBUSY renames on win32", () => {
    writeFileSync(file, "{}");
    let attempts = 0;
    const sleepSync = vi.fn();
    editConfigFile(
      file,
      objectShape,
      (f) => {
        f.retried = true;
      },
      {
        platform: "win32",
        sleepSync,
        rename: (from, to) => {
          attempts++;
          if (attempts <= 2) {
            const err = new Error("busy") as NodeJS.ErrnoException;
            err.code = attempts === 1 ? "EPERM" : "EBUSY";
            throw err;
          }
          renameSync(from, to);
        },
      },
    );
    expect(attempts).toBe(3);
    expect(sleepSync).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ retried: true });
    expect(readdirSync(dir)).toEqual(["config.json"]);
  });
});

describe("readConfigBytes", () => {
  it("returns null for no file and the bytes for a regular one", () => {
    expect(readConfigBytes(file)).toBeNull();
    writeFileSync(file, '{"a":1}');
    expect(readConfigBytes(file)?.toString("utf8")).toBe('{"a":1}');
  });
});
