// `browxai plugin init <name>`: write a new plugin package to disk.
//
// Offline by construction. The command writes files and nothing else: it opens
// no connection, spawns no process and runs no package manager. It prints the
// install and build commands for the author to run.
//
// Target directory rules, checked before any byte is written:
//   - a `..` segment in `--dir` is refused;
//   - the target and every existing directory between the base (the working
//     directory, or the parent of an absolute `--dir`) and the target must not
//     be a symlink;
//   - an existing target must be an empty directory.
// Files are created with the exclusive flag, so a path that appears between the
// check and the write is never overwritten or followed. A failed write removes
// the files and directories this run created.

import {
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { planScaffold, unscopedName, type ScaffoldPlan } from "./scaffold.js";

export const INIT_USAGE =
  `Usage: browxai plugin init <name> [--dir <path>] [--namespace <ns>]\n\n` +
  `  <name>            npm package name, for example browxai-plugin-notes or @acme/browxai-plugin-notes\n` +
  `  --dir <path>      directory to create (default: ./<name without its scope>); must be new or empty\n` +
  `  --namespace <ns>  tool prefix (default: derived from the name)\n\n` +
  `Writes package.json, tsconfig.json, schema.d.ts, src/index.ts, src/index.test.ts,\n` +
  `README.md, CHANGELOG.md and .gitignore. Opens no connection and installs nothing.\n`;

interface InitArgs {
  readonly name: string;
  readonly dir: string | undefined;
  readonly namespace: string | undefined;
}

type ParsedArgs =
  | { readonly kind: "run"; readonly args: InitArgs }
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly error: string };

/** Read `--flag value` or `--flag=value` at `i`. `next` is the index to continue from. */
function readFlag(
  rest: ReadonlyArray<string>,
  i: number,
  flag: string,
): { value: string; next: number } | undefined {
  const token = rest[i] ?? "";
  if (token === flag) {
    const value = rest[i + 1];
    return value === undefined ? undefined : { value, next: i + 2 };
  }
  if (token.startsWith(`${flag}=`)) return { value: token.slice(flag.length + 1), next: i + 1 };
  return undefined;
}

export function parseInitArgs(rest: ReadonlyArray<string>): ParsedArgs {
  let name: string | undefined;
  let dir: string | undefined;
  let namespace: string | undefined;
  for (let i = 0; i < rest.length;) {
    const token = rest[i] ?? "";
    if (token === "--help" || token === "-h") return { kind: "help" };
    const isDir = token === "--dir" || token.startsWith("--dir=");
    const isNs = token === "--namespace" || token.startsWith("--namespace=");
    if (isDir || isNs) {
      const flag = isDir ? "--dir" : "--namespace";
      const read = readFlag(rest, i, flag);
      if (!read || read.value === "") return { kind: "error", error: `${flag} needs a value` };
      if (isDir) dir = read.value;
      else namespace = read.value;
      i = read.next;
      continue;
    }
    if (token.startsWith("-")) return { kind: "error", error: `unknown option ${token}` };
    if (name !== undefined) return { kind: "error", error: `unexpected argument ${token}` };
    name = token;
    i += 1;
  }
  if (name === undefined) return { kind: "error", error: "missing <name> argument" };
  return { kind: "run", args: { name, dir, namespace } };
}

/** A refusal reason, or the resolved absolute target and the base the symlink walk starts at. */
type TargetResult =
  | { readonly ok: true; readonly target: string; readonly base: string }
  | { readonly ok: false; readonly error: string };

function resolveTarget(dirArg: string, cwd: string): TargetResult {
  if (dirArg.includes("\0")) return { ok: false, error: "--dir contains a NUL byte" };
  if (dirArg.split(/[\\/]+/).includes("..")) {
    return { ok: false, error: `--dir ${JSON.stringify(dirArg)} contains a ".." segment` };
  }
  const target = resolve(cwd, dirArg);
  // An absolute path names its own parent as trusted: only the target itself is checked.
  const base = isAbsolute(dirArg) ? dirname(target) : cwd;
  return { ok: true, target, base };
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Refusal reason for `target`, or `undefined` when it is safe to write into. */
export function targetProblem(target: string, base: string): string | undefined {
  const paths: string[] = [];
  let current = base;
  const rel = relative(base, target);
  for (const part of rel === "" ? [] : rel.split(sep)) {
    current = join(current, part);
    paths.push(current);
  }
  if (paths.length === 0) paths.push(base);
  for (const path of paths) {
    const st = lstatOrUndefined(path);
    if (st === undefined) return undefined;
    if (st.isSymbolicLink()) return `${path} is a symlink: refusing to write through it`;
    if (!st.isDirectory()) return `${path} exists and is not a directory`;
  }
  if (readdirSync(target).length > 0) {
    return `${target} already exists and is not empty: refusing to overwrite it`;
  }
  return undefined;
}

/** Writes the plan under `target`. Returns an error message and removes what it created, or `undefined`. */
function writePlan(plan: ScaffoldPlan, target: string): string | undefined {
  const createdFiles: string[] = [];
  const createdDirs: string[] = [];
  const ensureDir = (dir: string): void => {
    if (lstatOrUndefined(dir) !== undefined) return;
    ensureDir(dirname(dir));
    mkdirSync(dir);
    createdDirs.push(dir);
  };
  try {
    ensureDir(target);
    for (const [path, content] of plan.files) {
      const full = join(target, ...path.split("/"));
      ensureDir(dirname(full));
      writeFileSync(full, content, { encoding: "utf8", flag: "wx", mode: 0o644 });
      createdFiles.push(full);
    }
    return undefined;
  } catch (err) {
    for (const file of createdFiles.reverse()) {
      try {
        unlinkSync(file);
      } catch {
        /* best effort */
      }
    }
    for (const dir of createdDirs.reverse()) {
      try {
        rmdirSync(dir);
      } catch {
        /* best effort */
      }
    }
    return err instanceof Error ? err.message : String(err);
  }
}

const out = (text: string): void => {
  process.stdout.write(text);
};
const fail = (message: string, code: number): number => {
  process.stderr.write(`browxai plugin init: ${message}\n`);
  return code;
};

/** The `init` verb handler: 0 on success, 2 for a bad argument or name, 1 for a refused or failed write. */
export function runPluginInit(rest: ReadonlyArray<string>, cwd: string = process.cwd()): number {
  const parsed = parseInitArgs(rest);
  if (parsed.kind === "help") {
    out(INIT_USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    process.stderr.write(`browxai plugin init: ${parsed.error}\n${INIT_USAGE}`);
    return 2;
  }
  const { name, dir, namespace } = parsed.args;
  const planned = planScaffold(name, namespace);
  if (!planned.ok) return fail(planned.error, 2);
  const { plan } = planned;

  const resolved = resolveTarget(dir ?? plan.dirName, cwd);
  if (!resolved.ok) return fail(resolved.error, 1);
  const problem = targetProblem(resolved.target, resolved.base);
  if (problem !== undefined) return fail(problem, 1);
  const writeError = writePlan(plan, resolved.target);
  if (writeError !== undefined) return fail(`could not write the package: ${writeError}`, 1);

  out(`browxai plugin: created ${plan.name} (namespace ${plan.namespace}) in ${resolved.target}\n`);
  for (const [path] of plan.files) out(`  ${path}\n`);
  if (!unscopedName(plan.name).startsWith("browxai-plugin-")) {
    out(
      "Note: community plugins are conventionally named browxai-plugin-<name> or @<org>/browxai-plugin-<name>.\n",
    );
  }
  out(
    `\nNext, nothing has been installed or run:\n` +
      `  cd ${resolved.target}\n` +
      `  pnpm install\n` +
      `  pnpm build\n` +
      `  pnpm test\n` +
      `  browxai plugin install file:${resolved.target}\n`,
  );
  return 0;
}
