import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runPlugin } from "./cli.js";
import { runPm } from "./pm-runner.js";

vi.mock("./pm-runner.js", async (orig) => ({
  ...(await orig<typeof import("./pm-runner.js")>()),
  runPm: vi.fn(async () => 0),
}));

let root: string;
let file: string;
let saved: string | undefined;
let stderr: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "browxai-plugin-decl-"));
  file = join(root, "plugins.json");
  saved = process.env.BROWX_WORKSPACE;
  process.env.BROWX_WORKSPACE = root;
  stderr = "";
  vi.mocked(runPm).mockClear();
  vi.spyOn(process.stderr, "write").mockImplementation((c) => {
    stderr += String(c);
    return true;
  });
  vi.spyOn(process.stdout, "write").mockImplementation(() => true);
});

afterEach(() => {
  if (saved === undefined) delete process.env.BROWX_WORKSPACE;
  else process.env.BROWX_WORKSPACE = saved;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const VERBS = [["install", "some-plugin"], ["remove", "some-plugin"], ["list"], ["sync"]];

describe.each(VERBS)("plugin %s with an unusable plugins.json", (...args) => {
  const argv = args.filter((a): a is string => typeof a === "string");

  it.each([
    ["broken JSON", '{"plugins": {'],
    ["a list at the top", '["a"]'],
    ["a number for plugins", '{"plugins": 3}'],
  ])("exits 1 and leaves %s as it was", async (_name, body) => {
    writeFileSync(file, body);
    expect(await runPlugin(argv)).toBe(1);
    expect(stderr).toMatch(/plugins\.json is unusable/);
    expect(readFileSync(file, "utf8")).toBe(body);
    expect(runPm).not.toHaveBeenCalled();
  });

  it("exits 1 when the file cannot be read", async () => {
    mkdirSync(file);
    expect(await runPlugin(argv)).toBe(1);
    expect(stderr).toMatch(/plugins\.json is unusable/);
    expect(runPm).not.toHaveBeenCalled();
  });
});

describe("plugin list without a plugins.json", () => {
  it("reads it as empty", async () => {
    expect(await runPlugin(["list"])).toBe(0);
    expect(existsSync(file)).toBe(false);
  });
});

describe("plugins.json prototype & non-object guards (SC-09)", () => {
  it.each([
    ["__proto__ object key", '{"plugins": {"__proto__": {"enabled": true}}}'],
    ["null plugin entry", '{"plugins": {"plugin-a": null}}'],
    ["primitive plugin entry", '{"plugins": {"plugin-a": true}}'],
  ])("exits 1 and leaves %s untouched", async (_name, body) => {
    writeFileSync(file, body);
    expect(await runPlugin(["list"])).toBe(1);
    expect(stderr).toMatch(/plugins\.json is unusable/);
    expect(readFileSync(file, "utf8")).toBe(body);
  });
});
