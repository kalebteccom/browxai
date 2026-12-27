// `browxai compile <flow.yaml> --target <ts|mcp>`: compile an RFC 0006 YAML
// flow file into a typed TypeScript module or a standalone runnable MCP server.
//
// Exit codes:
//   0  compiled cleanly
//   1  file IO error, YAML parse error, flow validation error, strict stability
//      refusal, or unsafe --out path
//   2  invalid CLI usage / arguments

import { lstatSync, readFileSync, statSync, writeFileSync, type Stats } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  FlowCompileError,
  MAX_YAML_BYTES,
  compileFlow,
  parseFlowDocument,
  type CompileFlowResult,
  type CompileTarget,
} from "../flow/index.js";

export const COMPILE_USAGE =
  "usage: browxai compile <flow.yaml> --target <ts|mcp> [flags]\n" +
  "  Compile an RFC 0006 YAML flow file into typed TypeScript or a runnable\n" +
  "  MCP server module.\n" +
  "\n" +
  "  <flow.yaml>          path to the input flow YAML file\n" +
  "  --target <ts|mcp>    output target: ts (TypeScript runner) or mcp\n" +
  "                       (standalone MCP server exposing the flow as a tool)\n" +
  "  --out <path>         write generated source to <path> instead of stdout.\n" +
  "                       Refuses path traversal (..), symlinks, and existing\n" +
  "                       files unless --force is set.\n" +
  "  --force              overwrite an existing regular file at --out\n" +
  "  --strict-stability   refuse flows with low-stability or overstated locators\n" +
  "  --json               print a structured JSON summary on stdout\n" +
  "\n" +
  "  Exit codes: 0 ok, 1 compile/validation/IO error, 2 usage error.\n";

export interface CompileCliArgs {
  flowPath: string;
  target: CompileTarget;
  out?: string;
  force: boolean;
  strictStability: boolean;
  json: boolean;
}

export type ParseCompileArgsResult =
  { ok: true; value: CompileCliArgs } | { ok: false; message: string };

export interface CompileCliDeps {
  cwd?: string;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
}

function parseTarget(raw: string): CompileTarget | undefined {
  if (raw === "ts" || raw === "mcp") return raw;
  return undefined;
}

/** Parse argv tokens after `compile`. Pure; exported for unit tests. */
export function parseCompileArgs(rest: readonly string[]): ParseCompileArgsResult {
  let flowPath: string | undefined;
  let targetRaw: string | undefined;
  let out: string | undefined;
  let force = false;
  let strictStability = false;
  let json = false;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === undefined) continue;
    if (arg === "--target") {
      const next = rest[i + 1];
      if (next === undefined || next.startsWith("-")) {
        return { ok: false, message: "--target requires a value (ts or mcp)" };
      }
      targetRaw = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--target=")) {
      targetRaw = arg.slice("--target=".length);
      continue;
    }
    if (arg === "--out") {
      const next = rest[i + 1];
      if (next === undefined || next.length === 0) {
        return { ok: false, message: "--out requires a file path" };
      }
      out = next;
      i += 1;
      continue;
    }
    if (arg.startsWith("--out=")) {
      const val = arg.slice("--out=".length);
      if (val.length === 0) return { ok: false, message: "--out requires a file path" };
      out = val;
      continue;
    }
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--strict-stability") {
      strictStability = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg.startsWith("-")) {
      return { ok: false, message: `unknown flag "${arg}"` };
    }
    if (flowPath !== undefined) {
      return { ok: false, message: `unexpected extra argument "${arg}"` };
    }
    flowPath = arg;
  }

  if (flowPath === undefined || flowPath.length === 0) {
    return { ok: false, message: "missing <flow.yaml> input path" };
  }
  if (targetRaw === undefined || targetRaw.length === 0) {
    return { ok: false, message: "missing required --target <ts|mcp>" };
  }
  const target = parseTarget(targetRaw);
  if (target === undefined) {
    return { ok: false, message: `invalid --target "${targetRaw}" (expected ts or mcp)` };
  }

  return {
    ok: true,
    value: {
      flowPath,
      target,
      ...(out !== undefined ? { out } : {}),
      force,
      strictStability,
      json,
    },
  };
}

function hasTraversalSegment(rawPath: string): boolean {
  return rawPath.split(/[/\\]+/).some((seg) => seg === "..");
}

function readFlowInput(
  rawPath: string,
  cwd: string,
): { ok: true; text: string } | { ok: false; error: string } {
  if (rawPath.includes("\0")) {
    return { ok: false, error: "invalid flow path containing null byte" };
  }
  const absPath = resolve(cwd, rawPath);
  let stats: Stats;
  try {
    stats = statSync(absPath);
  } catch (err) {
    const code = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    return {
      ok: false,
      error: `could not read "${rawPath}"${code !== undefined ? ` (${code})` : ""}`,
    };
  }
  if (!stats.isFile()) {
    return { ok: false, error: `"${rawPath}" is not a regular file` };
  }
  if (stats.size > MAX_YAML_BYTES) {
    return {
      ok: false,
      error: `"${rawPath}" exceeds maximum flow size (${MAX_YAML_BYTES} bytes)`,
    };
  }
  try {
    return { ok: true, text: readFileSync(absPath, "utf8") };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `could not read "${rawPath}": ${msg}` };
  }
}

function checkSafeOutputPath(
  rawOut: string,
  cwd: string,
  force: boolean,
): { ok: true; resolved: string } | { ok: false; error: string } {
  if (rawOut.includes("\0")) {
    return { ok: false, error: "refusing --out path containing null byte" };
  }
  if (hasTraversalSegment(rawOut)) {
    return {
      ok: false,
      error: `refusing --out path "${rawOut}" containing traversal segment ".."`,
    };
  }
  const absOut = resolve(cwd, rawOut);
  if (!isAbsolute(rawOut)) {
    const rel = relative(cwd, absOut);
    if (rel === ".." || rel.startsWith("../") || rel.startsWith("..\\")) {
      return { ok: false, error: `refusing --out path "${rawOut}" outside working directory` };
    }
  }
  const parent = dirname(absOut);
  let parentStat: Stats;
  try {
    parentStat = statSync(parent);
  } catch {
    return { ok: false, error: `directory for --out "${rawOut}" does not exist` };
  }
  if (!parentStat.isDirectory()) {
    return { ok: false, error: `parent of --out "${rawOut}" is not a directory` };
  }
  let targetStat: Stats | undefined;
  try {
    targetStat = lstatSync(absOut);
  } catch {
    targetStat = undefined;
  }
  if (targetStat !== undefined) {
    if (targetStat.isSymbolicLink()) {
      return { ok: false, error: `refusing to write through symlink at "${rawOut}"` };
    }
    if (targetStat.isDirectory()) {
      return { ok: false, error: `"${rawOut}" is a directory` };
    }
    if (!force) {
      return {
        ok: false,
        error: `"${rawOut}" already exists. Pass --force to overwrite it, or name another file.`,
      };
    }
  }
  return { ok: true, resolved: absOut };
}

function writeCompiledOutput(absOut: string, code: string, force: boolean): string | undefined {
  try {
    if (force) {
      let existing: Stats | undefined;
      try {
        existing = lstatSync(absOut);
      } catch {
        existing = undefined;
      }
      if (existing?.isSymbolicLink()) return `refusing to write through symlink at "${absOut}"`;
      if (existing?.isDirectory()) return `"${absOut}" is a directory`;
      writeFileSync(absOut, code, { encoding: "utf8" });
    } else {
      writeFileSync(absOut, code, { encoding: "utf8", flag: "wx" });
    }
    return undefined;
  } catch (err) {
    const codeName = err instanceof Error ? (err as NodeJS.ErrnoException).code : undefined;
    if (codeName === "EEXIST") {
      return `"${absOut}" already exists. Pass --force to overwrite it, or name another file.`;
    }
    return `could not write "${absOut}"${codeName !== undefined ? ` (${codeName})` : ""}`;
  }
}

function emitCompileFailure(
  json: boolean,
  stdout: (chunk: string) => void,
  stderr: (chunk: string) => void,
  payload: { error: string; code?: string; issues?: unknown; diagnostics?: unknown },
): number {
  if (json) {
    stdout(JSON.stringify({ ok: false, ...payload }, null, 2) + "\n");
  } else {
    stderr(`browxai compile: ${payload.error}\n`);
  }
  return 1;
}

/** CLI handler for `browxai compile`. Returns process exit code. */
export function runCompile(rest: string[], deps: CompileCliDeps = {}): Promise<number> {
  return Promise.resolve(runCompileSync(rest, deps));
}

function runCompileSync(rest: string[], deps: CompileCliDeps): number {
  const cwd = deps.cwd ?? process.cwd();
  const stdout = deps.stdout ?? ((c: string) => void process.stdout.write(c));
  const stderr = deps.stderr ?? ((c: string) => void process.stderr.write(c));

  const parsed = parseCompileArgs(rest);
  if (!parsed.ok) {
    stderr(`browxai compile: ${parsed.message}\n${COMPILE_USAGE}`);
    return 2;
  }
  const args = parsed.value;

  let resolvedOut: string | undefined;
  if (args.out !== undefined) {
    const outCheck = checkSafeOutputPath(args.out, cwd, args.force);
    if (!outCheck.ok) {
      return emitCompileFailure(args.json, stdout, stderr, {
        code: "unsafe-out-path",
        error: outCheck.error,
      });
    }
    resolvedOut = outCheck.resolved;
  }

  const input = readFlowInput(args.flowPath, cwd);
  if (!input.ok) {
    return emitCompileFailure(args.json, stdout, stderr, {
      code: "read-error",
      error: input.error,
    });
  }

  const validated = parseFlowDocument(input.text, { strict: args.strictStability });
  if (!validated.ok) {
    const firstCode = validated.issues[0]?.code ?? "invalid-flow";
    const summary = validated.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
    return emitCompileFailure(args.json, stdout, stderr, {
      code: firstCode,
      error: summary,
      issues: validated.issues,
      ...(validated.stability !== undefined
        ? { diagnostics: validated.stability.diagnostics }
        : {}),
    });
  }

  let compiled: CompileFlowResult;
  try {
    compiled = compileFlow(validated.flow, {
      target: args.target,
      strictStability: args.strictStability,
    });
  } catch (err) {
    if (err instanceof FlowCompileError) {
      return emitCompileFailure(args.json, stdout, stderr, {
        code: err.code,
        error: err.message,
        ...(err.issues.length > 0 ? { issues: err.issues } : {}),
        ...(err.diagnostics.length > 0 ? { diagnostics: err.diagnostics } : {}),
      });
    }
    return emitCompileFailure(args.json, stdout, stderr, {
      code: "compile-error",
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (resolvedOut !== undefined) {
    const writeErr = writeCompiledOutput(resolvedOut, compiled.code, args.force);
    if (writeErr !== undefined) {
      return emitCompileFailure(args.json, stdout, stderr, {
        code: "write-error",
        error: writeErr,
      });
    }
  }

  if (args.json) {
    const jsonPayload: Record<string, unknown> = {
      ok: true,
      target: compiled.target,
      suggestedFilename: compiled.suggestedFilename,
      derivedCapabilities: compiled.derivedCapabilities,
      warnings: compiled.warnings,
      stability: compiled.stability.summary,
      staleness: compiled.staleness,
      ...(compiled.descriptor !== undefined ? { descriptor: compiled.descriptor } : {}),
      ...(resolvedOut !== undefined ? { out: resolvedOut } : { code: compiled.code }),
    };
    stdout(JSON.stringify(jsonPayload, null, 2) + "\n");
    return 0;
  }

  for (const w of compiled.warnings) {
    stderr(`browxai compile: warning: ${w}\n`);
  }
  if (resolvedOut !== undefined) {
    const bytes = Buffer.byteLength(compiled.code, "utf8");
    stdout(`wrote ${resolvedOut} (${compiled.target}, ${bytes} bytes)\n`);
  } else {
    stdout(compiled.code);
  }
  return 0;
}
