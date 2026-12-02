// Shared stand-in `xcrun` (`simctl`) POSIX fixture for CI keystones.
//
// Places an executable `xcrun` script first on `PATH` so `ios-app` Simulator
// keystones can run on Linux/macOS CI without Xcode or a real simulator.
// Answers `simctl list devices --json`, `boot`, `bootstatus`, `launch`,
// `terminate`, `privacy`, `addmedia`, `get_app_container`, and `io screenshot`
// while recording every invocation argv to a JSONL log.

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export interface FakeXcrunOptions {
  /** Simulated Simulator UDID. Default: `"SIM-UDID-1111-2222"`. */
  udid?: string;
  /** Simulator display name. Default: `"iPhone 16"`. */
  name?: string;
  /** Runtime key. Default: `"com.apple.CoreSimulator.SimRuntime.iOS-18-0"`. */
  runtime?: string;
}

export interface FakeXcrunHandle {
  readonly udid: string;
  readonly binDir: string;
  readonly logPath: string;
  readonly containersRoot: string;
  /** Prepend `binDir` onto `process.env.PATH` and return a restore function. */
  installOnPath(): () => void;
  /** Return (and create) the simulated app data container directory for `bundleId`. */
  containerDir(bundleId: string): string;
  /** Every `xcrun` invocation logged so far, as its exact argv array. */
  readLog(): string[][];
  /** Every logged invocation flattened to `"arg1 arg2 ..."`. */
  readLogLines(): string[];
  clearLog(): void;
  cleanup(): void;
}

function shSingleQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function buildDriverSource(
  logPath: string,
  containersRoot: string,
  udid: string,
  name: string,
  runtime: string,
): string {
  return [
    'import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    `const LOG_PATH = ${JSON.stringify(logPath)};`,
    `const CONTAINERS_ROOT = ${JSON.stringify(containersRoot)};`,
    `const UDID = ${JSON.stringify(udid)};`,
    `const NAME = ${JSON.stringify(name)};`,
    `const RUNTIME = ${JSON.stringify(runtime)};`,
    `const PNG_BYTES = Buffer.from(${JSON.stringify(PNG_1X1_BASE64)}, "base64");`,
    "function main() {",
    "  const args = process.argv.slice(2);",
    '  appendFileSync(LOG_PATH, JSON.stringify(args) + "\\n");',
    '  if (args[0] !== "simctl") process.exit(0);',
    "  const sub = args[1];",
    '  if (sub === "list" && args[2] === "devices") {',
    "    const payload = {",
    "      devices: {",
    '        [RUNTIME]: [{ udid: UDID, name: NAME, state: "Booted", isAvailable: true }],',
    "      },",
    "    };",
    '    process.stdout.write(JSON.stringify(payload) + "\\n");',
    "    process.exit(0);",
    "  }",
    '  if (sub === "boot" || sub === "bootstatus" || sub === "terminate" || sub === "install" || sub === "openurl") {',
    "    process.exit(0);",
    "  }",
    '  if (sub === "launch") {',
    '    const bundleId = args[3] || "com.acme.ios";',
    "    process.stdout.write(`${bundleId}: 4321\\n`);",
    "    process.exit(0);",
    "  }",
    '  if (sub === "privacy") {',
    "    process.exit(0);",
    "  }",
    '  if (sub === "addmedia") {',
    "    const mediaPath = args[3];",
    "    if (!mediaPath || !existsSync(mediaPath)) {",
    '      process.stderr.write("addmedia: file not found\\n");',
    "      process.exit(1);",
    "    }",
    "    process.exit(0);",
    "  }",
    '  if (sub === "get_app_container") {',
    '    const bundleId = args[3] || "com.acme.ios";',
    "    const dir = join(CONTAINERS_ROOT, UDID, bundleId);",
    "    mkdirSync(dir, { recursive: true });",
    '    process.stdout.write(dir + "\\n");',
    "    process.exit(0);",
    "  }",
    '  if (sub === "io" && args[3] === "screenshot") {',
    "    const outPath = args[args.length - 1];",
    "    if (outPath) {",
    "      mkdirSync(dirname(outPath), { recursive: true });",
    "      writeFileSync(outPath, PNG_BYTES);",
    "    }",
    "    process.exit(0);",
    "  }",
    "  process.exit(0);",
    "}",
    "main();",
    "",
  ].join("\n");
}

/** Create an isolated stand-in `xcrun` fixture directory. */
export function createFakeXcrun(options: FakeXcrunOptions = {}): FakeXcrunHandle {
  const udid = options.udid ?? "SIM-UDID-1111-2222";
  const name = options.name ?? "iPhone 16";
  const runtime = options.runtime ?? "com.apple.CoreSimulator.SimRuntime.iOS-18-0";

  const root = mkdtempSync(join(tmpdir(), "browx-fake-xcrun-"));
  const binDir = join(root, "bin");
  const containersRoot = join(root, "containers");
  const logPath = join(root, "xcrun.jsonl");
  const driverPath = join(root, "fake-xcrun-driver.mjs");
  const xcrunPath = join(binDir, "xcrun");

  mkdirSync(binDir, { recursive: true });
  mkdirSync(containersRoot, { recursive: true });
  writeFileSync(logPath, "");
  writeFileSync(driverPath, buildDriverSource(logPath, containersRoot, udid, name, runtime));
  writeFileSync(
    xcrunPath,
    `#!/bin/sh\nexec ${shSingleQuote(process.execPath)} ${shSingleQuote(driverPath)} "$@"\n`,
  );
  chmodSync(xcrunPath, 0o755);

  let restorePath: (() => void) | undefined;

  return {
    udid,
    binDir,
    logPath,
    containersRoot,
    installOnPath() {
      const prior = process.env.PATH;
      process.env.PATH = prior ? `${binDir}${delimiter}${prior}` : binDir;
      let restored = false;
      const restore = () => {
        if (restored) return;
        restored = true;
        if (prior === undefined) delete process.env.PATH;
        else process.env.PATH = prior;
        if (restorePath === restore) restorePath = undefined;
      };
      restorePath = restore;
      return restore;
    },
    containerDir(bundleId: string) {
      const dir = join(containersRoot, udid, bundleId);
      mkdirSync(dir, { recursive: true });
      return dir;
    },
    readLog() {
      if (!existsSync(logPath)) return [];
      const raw = readFileSync(logPath, "utf8").trim();
      if (!raw) return [];
      return raw.split("\n").map((line) => JSON.parse(line) as string[]);
    },
    readLogLines() {
      return this.readLog().map((argv) => argv.join(" "));
    },
    clearLog() {
      writeFileSync(logPath, "");
    },
    cleanup() {
      restorePath?.();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
