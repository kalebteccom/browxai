import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESS_CAPABILITIES } from "../../src/harness/manifest.js";

export type DriverMode = "live" | "mock";
export type CodexEffort = "low" | "medium" | "high" | "xhigh";
export type CodexSandbox = "read-only" | "workspace-write" | "danger-full-access";
export type CodexApprovalPolicy = "never" | "on-request" | "on-failure" | "untrusted";

export interface DogfoodRunConfig {
  readonly repoRoot: string;
  readonly packageRoot: string;
  readonly dogfoodRoot: string;
  readonly runId: string;
  readonly runRoot: string;
  readonly workspace: string;
  readonly tracesDir: string;
  readonly reportsDir: string;
  readonly browxaiSocket: string;
  readonly testbedPort: number | "auto";
  readonly testbedBaseUrl?: string;
  readonly mission: string;
  readonly kOverride?: number;
  readonly kDefault: number;
  readonly model: string;
  readonly effort: CodexEffort;
  readonly sandbox: CodexSandbox;
  readonly approvalPolicy: CodexApprovalPolicy;
  readonly timeoutMs: number;
  readonly oracleTimeoutMs: number;
  /** Set only by --max-tool-calls or its env. Otherwise each mission has its own budget. */
  readonly maxToolCalls?: number;
  readonly maxTurns: number;
  readonly codexBin: string;
  readonly headless: boolean;
  readonly keepOpen: boolean;
  readonly json: boolean;
  readonly mode: DriverMode;
  readonly runOracle: boolean;
  readonly browxaiCapabilities: readonly string[];
  readonly browxaiServerNames: readonly string[];
  readonly proxyCommand: string;
  readonly proxyArgsPrefix: readonly string[];
}

// Must be a model the driving Codex account supports. ChatGPT-account logins
// reject `gpt-5.3-codex` ("not supported when using Codex with a ChatGPT
// account"); `gpt-5.5` is the account's configured model. Override with --model.
export const DEFAULT_MODEL = "gpt-5.5";
export const DEFAULT_EFFORT: CodexEffort = "xhigh";
// Default to the read-only sandbox so model-generated shell/file commands
// remain constrained. Chromium is owned by the host-side `browxai serve
// --socket` process, so browser launch does not require Codex subprocess
// write access. Override explicitly with `--sandbox` / `DOGFOOD_CODEX_SANDBOX`
// only when intentionally opting into a wider sandbox.
export const DEFAULT_SANDBOX: CodexSandbox = "read-only";
export const DEFAULT_APPROVAL_POLICY: CodexApprovalPolicy = "never";
/** Default browxai-named MCP servers a driving Codex may already have in its
 *  `~/.codex/config.toml`. The dogfood session must point ALL of them at the
 *  harness's host-side socket proxy — otherwise the agent can pick the user's
 *  real `browxai-attached` server, which tries to attach to a non-existent
 *  Chrome and then HANGS the tool call on an elicitation request. Override via
 *  DOGFOOD_BROWXAI_SERVER_NAMES (comma-separated). */
export const DEFAULT_BROWXAI_SERVER_NAMES = ["browxai", "browxai-attached"] as const;
export const DEFAULT_K = 5;
export const DEFAULT_TIMEOUT_MS = 900_000;
export const DEFAULT_ORACLE_TIMEOUT_MS = 30_000;
/** The smallest per-mission tool budget. See `missionToolBudget`. */
export const DEFAULT_MAX_TOOL_CALLS = 40;
export const DEFAULT_MAX_TURNS = 12;

function findPackageRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    const pkg = resolve(dir, "package.json");
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, "utf8")) as { name?: unknown };
        if (parsed.name === "@browxai/capability-testbed") return dir;
      } catch {
        /* keep walking */
      }
    }
    const parent = dirname(dir);
    if (parent === dir) {
      throw new Error("could not locate @browxai/capability-testbed package root");
    }
    dir = parent;
  }
}

function resolvePackageRoot(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  try {
    return findPackageRoot(moduleDir);
  } catch {
    return findPackageRoot(process.cwd());
  }
}

export const PACKAGE_ROOT = resolvePackageRoot();
export const DOGFOOD_ROOT = resolve(PACKAGE_ROOT, "dogfood");
export const REPO_ROOT = resolve(PACKAGE_ROOT, "../..");

function nowRunId(): string {
  const iso = new Date().toISOString().replace(/[:.]/g, "-");
  return `${iso}-${randomBytes(3).toString("hex")}`;
}

function valueAfter(args: readonly string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) continue;
    if (arg === flag) {
      const v = args[i + 1];
      if (!v || v.startsWith("--")) {
        throw new Error(`missing value for ${flag}`);
      }
      return v;
    }
    if (arg.startsWith(prefix)) {
      const v = arg.slice(prefix.length);
      if (v.length === 0) {
        throw new Error(`missing value for ${flag}`);
      }
      return v;
    }
  }
  return undefined;
}

function parseServerNames(raw: string | undefined): readonly string[] {
  if (raw === undefined) return DEFAULT_BROWXAI_SERVER_NAMES;
  const parsed = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return parsed.length > 0 ? [...new Set(parsed)] : DEFAULT_BROWXAI_SERVER_NAMES;
}

function parseBooleanEnv(raw: string | undefined): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function boolFlag(args: readonly string[], flag: string): boolean {
  return args.includes(flag);
}

function parsePositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
  return n;
}

function parseEnum<T extends string>(raw: string, name: string, allowed: readonly T[]): T {
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  throw new Error(`${name} must be one of ${allowed.join(", ")}`);
}

function envOrFlag(
  args: readonly string[],
  flag: string,
  env: NodeJS.ProcessEnv,
  envName: string,
): string | undefined {
  return valueAfter(args, flag) ?? env[envName];
}

export function resolveDogfoodConfig(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): DogfoodRunConfig {
  const runId = nowRunId();
  const runRoot = resolve(
    envOrFlag(argv, "--run-root", env, "DOGFOOD_RUN_ROOT") ?? resolve(DOGFOOD_ROOT, "runs", runId),
  );
  const workspace = resolve(
    valueAfter(argv, "--workspace") ?? env.BROWX_WORKSPACE ?? resolve(runRoot, "workspace"),
  );
  const socket = resolve(valueAfter(argv, "--browxai-socket") ?? resolve(runRoot, "browxai.sock"));
  const rawPort = envOrFlag(argv, "--testbed-port", env, "DOGFOOD_TESTBED_PORT") ?? "auto";
  const testbedPort =
    rawPort === "auto" ? "auto" : (parsePositiveInt(rawPort, "--testbed-port") ?? "auto");

  const rawHeadless = env.DOGFOOD_HEADLESS;
  const headless = boolFlag(argv, "--headless")
    ? true
    : boolFlag(argv, "--headed")
      ? false
      : parseBooleanEnv(rawHeadless);

  const mode: DriverMode = boolFlag(argv, "--mock") ? "mock" : "live";
  const runOracle = mode === "live" && !boolFlag(argv, "--skip-oracle");

  return {
    repoRoot: REPO_ROOT,
    packageRoot: PACKAGE_ROOT,
    dogfoodRoot: DOGFOOD_ROOT,
    runId,
    runRoot,
    workspace,
    tracesDir: resolve(runRoot, "traces"),
    reportsDir: resolve(runRoot, "reports"),
    browxaiSocket: socket,
    testbedPort,
    mission: valueAfter(argv, "--mission") ?? "all",
    kOverride: parsePositiveInt(envOrFlag(argv, "--k", env, "DOGFOOD_K"), "--k"),
    kDefault: DEFAULT_K,
    model: envOrFlag(argv, "--model", env, "DOGFOOD_CODEX_MODEL") ?? DEFAULT_MODEL,
    effort: parseEnum(
      envOrFlag(argv, "--effort", env, "DOGFOOD_CODEX_EFFORT") ?? DEFAULT_EFFORT,
      "--effort",
      ["low", "medium", "high", "xhigh"] as const,
    ),
    sandbox: parseEnum(
      envOrFlag(argv, "--sandbox", env, "DOGFOOD_CODEX_SANDBOX") ?? DEFAULT_SANDBOX,
      "--sandbox",
      ["read-only", "workspace-write", "danger-full-access"] as const,
    ),
    approvalPolicy: parseEnum(
      envOrFlag(argv, "--approval-policy", env, "DOGFOOD_CODEX_APPROVAL_POLICY") ??
        DEFAULT_APPROVAL_POLICY,
      "--approval-policy",
      ["never", "on-request", "on-failure", "untrusted"] as const,
    ),
    timeoutMs:
      parsePositiveInt(valueAfter(argv, "--timeout-ms"), "--timeout-ms") ?? DEFAULT_TIMEOUT_MS,
    oracleTimeoutMs:
      parsePositiveInt(valueAfter(argv, "--oracle-timeout-ms"), "--oracle-timeout-ms") ??
      DEFAULT_ORACLE_TIMEOUT_MS,
    maxToolCalls: parsePositiveInt(
      envOrFlag(argv, "--max-tool-calls", env, "DOGFOOD_MAX_TOOL_CALLS"),
      "--max-tool-calls",
    ),
    maxTurns:
      parsePositiveInt(envOrFlag(argv, "--max-turns", env, "DOGFOOD_MAX_TURNS"), "--max-turns") ??
      DEFAULT_MAX_TURNS,
    codexBin: envOrFlag(argv, "--codex-bin", env, "DOGFOOD_CODEX_BIN") ?? "codex",
    headless,
    keepOpen: boolFlag(argv, "--keep-open"),
    json: boolFlag(argv, "--json"),
    mode,
    runOracle,
    browxaiCapabilities: HARNESS_CAPABILITIES,
    browxaiServerNames: parseServerNames(env.DOGFOOD_BROWXAI_SERVER_NAMES),
    proxyCommand: process.execPath,
    proxyArgsPrefix: [
      resolve(PACKAGE_ROOT, "dogfood/dist/dogfood/src/runtime/browxai-socket-proxy.js"),
    ],
  };
}

export function hostRunCommand(): string {
  return [
    "node packages/capability-testbed/dogfood/bin/dogfood.js",
    "--mission forms-input-providers",
    "--k 1",
    "--max-tool-calls 25",
    "--max-turns 8",
    "--timeout-ms 300000",
  ].join(" ");
}
