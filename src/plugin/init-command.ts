// `browxai plugin init <name>`: write a new plugin package to disk.
//
// Offline by construction. The command writes files and nothing else: it opens
// no connection, spawns no process and runs no package manager. It prints the
// install and build commands for the author to run.
//
// Target directory rules and the writer live in `./init-write.ts`.

import { planScaffold, unscopedName } from "./scaffold.js";
import {
  resolveTarget,
  shellQuote,
  targetIdentity,
  targetProblem,
  writePlan,
} from "./init-write.js";

export const INIT_USAGE =
  `Usage: browxai plugin init <name> [--dir <path>] [--namespace <ns>]\n\n` +
  `  <name>            npm package name, for example browxai-plugin-notes or @acme/browxai-plugin-notes\n` +
  `  --dir <path>      directory to create (default: ./<name without its scope>); must be new or empty\n` +
  `  --namespace <ns>  tool prefix (default: derived from the name)\n\n` +
  `Writes package.json, tsconfig.json, schema.d.ts, src/index.ts, src/index.test.ts,\n` +
  `README.md, CHANGELOG.md and .gitignore. Opens no connection and installs nothing.\n` +
  `Refuses a non-empty directory, a symlink, a ".." segment, a Windows device name and a\n` +
  `drive-relative path.\n`;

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
  let afterDoubleDash = false;
  for (let i = 0; i < rest.length;) {
    const token = rest[i] ?? "";
    if (!afterDoubleDash) {
      if (token === "--") {
        afterDoubleDash = true;
        i += 1;
        continue;
      }
      if (token === "--help" || token === "-h") return { kind: "help" };
      const isDir = token === "--dir" || token.startsWith("--dir=");
      const isNs = token === "--namespace" || token.startsWith("--namespace=");
      if (isDir || isNs) {
        const flag = isDir ? "--dir" : "--namespace";
        const read = readFlag(rest, i, flag);
        if (!read || read.value === "") return { kind: "error", error: `${flag} needs a value` };
        if (token === flag && read.value.startsWith("-")) {
          return {
            kind: "error",
            error: `${flag} value cannot start with "-" (pass ${flag}=${read.value} if intentional)`,
          };
        }
        if (isDir) dir = read.value;
        else namespace = read.value;
        i = read.next;
        continue;
      }
      if (token.startsWith("-")) return { kind: "error", error: `unknown option ${token}` };
    }
    if (name !== undefined) return { kind: "error", error: `unexpected argument ${token}` };
    name = token;
    i += 1;
  }
  if (name === undefined) return { kind: "error", error: "missing <name> argument" };
  return { kind: "run", args: { name, dir, namespace } };
}

const out = (text: string): void => {
  process.stdout.write(text);
};
const fail = (message: string, code: number): number => {
  process.stderr.write(`browxai plugin init: ${message}\n`);
  return code;
};

/** The `init` verb handler: 0 on success, 2 for a bad argument or name, 1 for a refused or failed write. */
export function runPluginInit(rest: ReadonlyArray<string>, cwd: string | undefined): number {
  const parsed = parseInitArgs(rest);
  if (parsed.kind === "help") {
    out(INIT_USAGE);
    return 0;
  }
  if (parsed.kind === "error") {
    process.stderr.write(`browxai plugin init: ${parsed.error}\n${INIT_USAGE}`);
    return 2;
  }
  // The CLI entry passes its working directory. A caller without one gets a refusal,
  // since the target is resolved against the caller's directory and nothing else.
  if (cwd === undefined) return fail("no working directory was given", 2);
  const { name, dir, namespace } = parsed.args;
  const planned = planScaffold(name, namespace);
  if (!planned.ok) return fail(planned.error, 2);
  const { plan } = planned;

  const resolved = resolveTarget(dir ?? plan.dirName, cwd);
  if (!resolved.ok) return fail(resolved.error, 1);
  const problem = targetProblem(resolved.target, resolved.base);
  if (problem !== undefined) return fail(problem, 1);
  const writeError = writePlan(
    plan,
    resolved.target,
    resolved.base,
    targetIdentity(resolved.target),
  );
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
      `  cd ${shellQuote(resolved.target)}\n` +
      `  pnpm install\n` +
      `  pnpm build\n` +
      `  pnpm test\n` +
      `  browxai plugin install ${shellQuote(`file:${resolved.target}`)}\n`,
  );
  return 0;
}
