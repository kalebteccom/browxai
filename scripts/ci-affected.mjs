#!/usr/bin/env node
// Fail-open CI affected-area classifier for Woodpecker push workflows.
//
// Computes changed files via `git diff --name-only origin/main...HEAD` instead
// of Woodpecker `when.path` (which diffs only against the previous push on a
// branch and can miss earlier commits in the same PR).
//
// Usage:
//   node scripts/ci-affected.mjs needs <code|desktop|desktop-deps|desktop-rust|android-helper|website-layout|github-workflows|macos-sources> [...]
//     Exit 0: at least one requested bucket is needed (or fail-open triggered).
//     Exit 1: none of the requested buckets are needed (safe to skip step).
//     Exit 2: invalid CLI arguments (never treated as skip by callers).
//   node scripts/ci-affected.mjs summary
//     Prints JSON classification to stdout and exits 0.
//
// Buckets:
//   code              unit tests, browser keystones, static-1, package-contents.
//                     Any file that is not docs/website/markdown (isNonCodeFile),
//                     not a macOS app source (isMacosAppSource), and not a desktop
//                     Cargo lockfile (isDesktopCargoLock) sets it.
//   desktop           desktop helper builds and keystones (isDesktopFile). macOS
//                     app sources do not set it; other macos/ paths do.
//   desktop-deps      Cargo dependency/audit/deny checks for helpers/desktop
//                     (isDesktopDepsFile). Daily live RustSec checks stay in
//                     advisory-check.yml.
//   desktop-rust      Rust helper workspace files under helpers/desktop/ compiled
//                     by helper-check-windows (isDesktopRustFile). TS-only desktop
//                     changes leave it false.
//   macos-sources         macOS app sources (isMacosAppSource). Only the unit suite
//                     asks for it: tests under test/architecture/ and test/scripts/
//                     read the Swift files. Nothing in CI compiles them.
//   android-helper    helpers/android build (isAndroidHelperFile).
//   website-layout    docs site build and layout audit (isWebsiteLayoutFile).
//   github-workflows  GitHub Actions and Dependabot static analysis (zizmor).
// Infra files (isInfraFile, including scripts/macos/**) fail open and set all.

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const VALID_BUCKETS = Object.freeze([
  "code",
  "desktop",
  "desktop-deps",
  "desktop-rust",
  "android-helper",
  "website-layout",
  "github-workflows",
  "macos-sources",
]);

const GIT_TIMEOUT_MS = 15_000;
const GIT_FETCH_TIMEOUT_MS = 60_000;
const BASE_REF = "origin/main";
const MAIN_REFSPEC = "+refs/heads/main:refs/remotes/origin/main";

const INFRA_EXACT = new Set(["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"]);

/**
 * Tracked docs, markdown, and website paths read or executed by unit tests
 * under `test/architecture/` and `test/scripts/` (derived by scanning every
 * test file for repo reads). These MUST classify as `code: true` so `tests.yml`
 * never skips a PR that edits them:
 * - docs/tool-reference.md: test/architecture/batch-allow-completeness.test.ts,
 *   test/scripts/first-run-block.test.ts (via scripts/first-run/path-facts.mjs)
 * - docs/plugins.md: test/scripts/first-run-block.test.ts (path-facts.mjs)
 * - CHANGELOG.md: test/scripts/upgrading-notes.test.ts
 * - README.md: test/scripts/first-run-block.test.ts (doc-facts.mjs, path-facts.mjs)
 * - AGENTS.md: canonical repo policy and frozen surface contract
 * - website/src/content/docs/getting-started.md & guides/troubleshooting.md:
 *   test/scripts/first-run-block.test.ts (doc-facts.mjs, path-facts.mjs)
 * - website/public/_headers: test/scripts/netlify-headers.test.ts
 * - website/public/_redirects, website/public/llms.txt: published routing & guard contract
 */
export const CODE_TRIGGERED_NON_CODE_EXACT = Object.freeze(
  new Set([
    "docs/tool-reference.md",
    "docs/plugins.md",
    "CHANGELOG.md",
    "README.md",
    "AGENTS.md",
    "THIRD_PARTY_NOTICES.md",
    "website/src/content/docs/getting-started.md",
    "website/src/content/docs/guides/troubleshooting.md",
    "website/public/_headers",
    "website/public/_redirects",
    "website/public/llms.txt",
    "website/src/content.config.ts",
    "website/src/route-data.ts",
  ]),
);

/** Normalize a repo-relative path to POSIX forward slashes without leading `./`. */
export function normalizePath(file) {
  return String(file).trim().replaceAll("\\", "/").replace(/^\.\//, "");
}

/** Files whose changes force every CI bucket to run (strictly fail-open). */
export function isInfraFile(rawFile) {
  const p = normalizePath(rawFile);
  if (!p) return false;
  if (INFRA_EXACT.has(p)) return true;
  if (p.startsWith(".woodpecker/")) return true;
  if (p.startsWith("scripts/")) return true;
  if (/^vitest[^/]*\.ts$/.test(p)) return true;
  if (/^tsconfig[^/]*\.json$/.test(p)) return true;
  if (/^\.?eslint[^/]*$/.test(p)) return true;
  return false;
}

/**
 * Non-code-looking paths under `docs/`, `website/`, or root `*.md` that are
 * read/executed by unit tests or are executable website build/runtime/style
 * files, so they must trigger the `code` bucket.
 */
export function isCodeTriggeredNonCode(rawFile) {
  const p = normalizePath(rawFile);
  if (!p) return false;
  if (CODE_TRIGGERED_NON_CODE_EXACT.has(p)) return true;
  if (/^packages\/plugins\/[^/]+\/README\.md$/.test(p)) return true;
  if (p.startsWith("website/scripts/")) return true;
  if (p.startsWith("website/plugins/")) return true;
  if (p.startsWith("website/src/styles/")) return true;
  if (p.startsWith("website/src/lib/")) return true;
  if (p.startsWith("website/src/pages/")) return true;
  if (p.startsWith("website/src/scripts/")) return true;
  if (/^website\/[^/]+\.(?:mjs|js|cjs|ts|json|toml)$/.test(p)) return true;
  return false;
}

/** Docs, website content, markdown, and issue templates that do not affect unit tests. */
export function isNonCodeFile(rawFile) {
  const p = normalizePath(rawFile);
  if (!p) return false;
  if (isCodeTriggeredNonCode(p)) return false;
  if (p.startsWith("docs/")) return true;
  if (p.startsWith("website/")) return true;
  if (p.startsWith(".github/ISSUE_TEMPLATE/")) return true;
  if (p.endsWith(".md")) return true;
  return false;
}

/**
 * macOS app sources: the Swift files of the launcher and desktop helper, and the
 * plist templates. Only scripts/macos/build-app.sh compiles them, and it stays
 * infra. Unit tests read some of them as text, so they set `macos-sources`, which
 * runs the unit suite. They set neither the `code` nor the `desktop` bucket.
 * Other macos/ files (wrappers, node-version.txt, anything new) keep setting both.
 */
export function isMacosAppSource(rawFile) {
  const p = normalizePath(rawFile);
  if (!p) return false;
  if (/^macos\/(?:launcher|desktop-helper)\/[^/]+\.swift$/.test(p)) return true;
  if (/^macos\/(?:desktop-helper\/)?[^/]+\.plist\.in$/.test(p)) return true;
  return false;
}

/** Desktop helper, adapter, CLI, fixture, and keystone paths. */
export function isDesktopFile(rawFile) {
  const p = normalizePath(rawFile);
  if (!p) return false;
  if (p.startsWith("helpers/desktop/")) return true;
  if (p.startsWith("src/engine/adapters/desktop/")) return true;
  if (/^src\/engine\/[^/]*desktop[^/]*$/.test(p)) return true;
  if (/^src\/page\/[^/]*desktop[^/]*$/.test(p)) return true;
  if (/^src\/cli\/[^/]*desktop[^/]*$/.test(p)) return true;
  if (p.startsWith("macos/") && !isMacosAppSource(p)) return true;
  if (/^test\/keystone\/.*(?:desktop|(?:linux|macos|windows)-app)/.test(p)) return true;
  if (p.startsWith("test/fixtures/desktop/")) return true;
  if (p === ".woodpecker/desktop.yml") return true;
  return false;
}

/**
 * Desktop helper Cargo lockfiles that no JS/TS unit test, browser keystone,
 * static JS check, or package build reads. They still trigger `desktop`,
 * `desktop-deps`, and `desktop-rust`, while leaving `code` false.
 */
export function isDesktopCargoLock(rawFile) {
  const p = normalizePath(rawFile);
  if (!p || /(?:^|\/)\.\.(?:\/|$)/.test(p)) return false;
  return /^helpers\/desktop\/(?:.*\/)?Cargo\.lock$/.test(p);
}

/**
 * Desktop helper Rust workspace files compiled by `helper-check-windows`
 * (`cargo check` / `cargo clippy` for `x86_64-pc-windows-msvc`). TS-only
 * desktop changes (adapters, CLI, fixtures, keystones, macos/ wrappers)
 * leave this false so `helper-check-windows` can skip.
 */
export function isDesktopRustFile(rawFile) {
  const p = normalizePath(rawFile);
  if (!p) return false;
  if (p.startsWith("helpers/desktop/")) return true;
  if (p === ".woodpecker/desktop.yml") return true;
  return false;
}

/** Desktop helper Cargo manifest, lockfile, audit/deny policy, and toolchain paths. */
export function isDesktopDepsFile(rawFile) {
  const p = normalizePath(rawFile);
  if (!p) return false;
  if (/^helpers\/desktop\/(?:.*\/)?Cargo\.(?:toml|lock)$/.test(p)) return true;
  if (p.startsWith("helpers/desktop/.cargo/")) return true;
  if (p === "helpers/desktop/deny.toml" || p === "helpers/desktop/.deny.toml") return true;
  if (p === "helpers/desktop/rust-toolchain.toml" || p === "helpers/desktop/rust-toolchain") {
    return true;
  }
  if (p === ".woodpecker/desktop.yml") return true;
  return false;
}

/** GitHub Actions workflow, action, zizmor, and Dependabot files scanned by zizmor. */
export function isGithubWorkflowFile(rawFile) {
  const p = normalizePath(rawFile);
  if (!p) return false;
  if (p.startsWith(".github/workflows/")) return true;
  if (p.startsWith(".github/actions/")) return true;
  if (p === ".github/dependabot.yml" || p === ".github/dependabot.yaml") return true;
  if (/^(?:\.github\/)?\.?zizmor\.ya?ml$/.test(p)) return true;
  if (/(?:^|\/)action\.ya?ml$/.test(p)) return true;
  return false;
}

/** Android multi-touch helper source, build script, and workflow paths. */
export function isAndroidHelperFile(rawFile) {
  const p = normalizePath(rawFile);
  if (!p) return false;
  if (p.startsWith("helpers/android/")) return true;
  if (p === ".woodpecker/android-helper.yml") return true;
  return false;
}

/** Files that affect the built docs site or layout audit. */
export function isWebsiteLayoutFile(rawFile) {
  const p = normalizePath(rawFile);
  if (!p) return false;
  if (p.startsWith("website/")) return true;
  if (p.startsWith("docs/")) return true;
  if (/^scripts\/check-layout/.test(p)) return true;
  if (p.startsWith("scripts/design-audit/")) return true;
  return false;
}

function makeFailOpen(reason, files = []) {
  return {
    failOpen: true,
    reason,
    code: true,
    desktop: true,
    desktopDeps: true,
    desktopRust: true,
    androidHelper: true,
    websiteLayout: true,
    githubWorkflows: true,
    macosApp: true,
    docsOnly: false,
    siteOnly: false,
    buckets: [...VALID_BUCKETS],
    files,
  };
}

/** Classify a list of repo-relative changed file paths into CI buckets. */
export function classifyFiles(rawFiles) {
  if (!Array.isArray(rawFiles)) {
    return makeFailOpen("changed file list unavailable");
  }
  const files = rawFiles.map(normalizePath).filter(Boolean);
  if (files.length === 0) {
    return makeFailOpen("changed file list is empty");
  }

  for (const file of files) {
    if (isInfraFile(file)) {
      return makeFailOpen(`infra/shared file changed: ${file}`, files);
    }
  }

  let code = false;
  let desktop = false;
  let desktopDeps = false;
  let desktopRust = false;
  let androidHelper = false;
  let websiteLayout = false;
  let githubWorkflows = false;
  let macosApp = false;

  for (const file of files) {
    if (!isNonCodeFile(file) && !isMacosAppSource(file) && !isDesktopCargoLock(file)) {
      code = true;
    }
    if (isDesktopFile(file)) desktop = true;
    if (isDesktopDepsFile(file)) desktopDeps = true;
    if (isDesktopRustFile(file)) desktopRust = true;
    if (isAndroidHelperFile(file)) androidHelper = true;
    if (isWebsiteLayoutFile(file)) websiteLayout = true;
    if (isGithubWorkflowFile(file)) githubWorkflows = true;
    if (isMacosAppSource(file)) macosApp = true;
  }

  const docsOnly = files.every(isNonCodeFile);
  const siteOnly = docsOnly && websiteLayout;
  const buckets = [];
  if (code) buckets.push("code");
  if (desktop) buckets.push("desktop");
  if (desktopDeps) buckets.push("desktop-deps");
  if (desktopRust) buckets.push("desktop-rust");
  if (androidHelper) buckets.push("android-helper");
  if (websiteLayout) buckets.push("website-layout");
  if (githubWorkflows) buckets.push("github-workflows");
  if (macosApp) buckets.push("macos-sources");

  return {
    failOpen: false,
    reason: null,
    code,
    desktop,
    desktopDeps,
    desktopRust,
    androidHelper,
    websiteLayout,
    githubWorkflows,
    macosApp,
    docsOnly,
    siteOnly,
    buckets,
    files,
  };
}

function defaultRunGit(args, cwd, timeoutMs = GIT_TIMEOUT_MS) {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { ok: true, stdout };
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err ? String(err.stderr ?? "") : "";
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, stdout: "", stderr: stderr || message };
  }
}

/**
 * Resolve changed files against `origin/main...HEAD`, fetching or deepening a
 * shallow clone when needed. In CI partial clones (e.g. Woodpecker's
 * `--filter=tree:0`), clears `remote.origin.partialclonefilter` before fetching
 * so deepened commits include trees and blobs for downstream `git clone file://`
 * consumers such as TruffleHog. Returns `{ ok: false, reason }` on any git
 * failure so callers fail open.
 */
export function changedFilesFromGit(opts = {}) {
  const cwd = opts.cwd ?? process.cwd();
  const runGit = opts.runGit ?? defaultRunGit;
  const runFetch =
    runGit === defaultRunGit
      ? (args) => defaultRunGit(args, cwd, GIT_FETCH_TIMEOUT_MS)
      : (args) => runGit(args, cwd);
  const baseRef = opts.baseRef ?? BASE_REF;
  const disablePartialCloneFilter = Boolean(
    opts.disablePartialCloneFilter ?? (process.env.CI || process.env.WOODPECKER),
  );
  let partialFilterCleared = false;
  const clearPartialCloneFilter = () => {
    if (!disablePartialCloneFilter || partialFilterCleared) return;
    partialFilterCleared = true;
    const filter = runGit(["config", "--get", "remote.origin.partialclonefilter"], cwd);
    if (filter.ok && filter.stdout.trim()) {
      runGit(["config", "--unset-all", "remote.origin.partialclonefilter"], cwd);
    }
  };

  let baseCheck = runGit(["rev-parse", "--verify", "--quiet", baseRef], cwd);
  if (!baseCheck.ok) {
    clearPartialCloneFilter();
    // Shallow Woodpecker clones often omit origin/main; fetch it with bounded depth.
    const fetched = runFetch(["fetch", "--no-tags", "--depth=50", "origin", MAIN_REFSPEC]);
    if (!fetched.ok) {
      runFetch(["fetch", "--no-tags", "origin", MAIN_REFSPEC]);
    }
    baseCheck = runGit(["rev-parse", "--verify", "--quiet", baseRef], cwd);
    if (!baseCheck.ok) {
      return { ok: false, reason: `${baseRef} could not be resolved or fetched` };
    }
  }

  let mergeBase = runGit(["merge-base", baseRef, "HEAD"], cwd);
  if (!mergeBase.ok) {
    clearPartialCloneFilter();
    // Deepen shallow histories to find the fork point.
    runFetch(["fetch", "--no-tags", "--deepen=200", "origin"]);
    runFetch(["fetch", "--no-tags", "--deepen=200", "origin", MAIN_REFSPEC]);
    mergeBase = runGit(["merge-base", baseRef, "HEAD"], cwd);
    if (!mergeBase.ok) {
      const shallow = runGit(["rev-parse", "--is-shallow-repository"], cwd);
      if (shallow.ok && shallow.stdout.trim() === "true") {
        runFetch(["fetch", "--no-tags", "--unshallow", "origin"]);
        mergeBase = runGit(["merge-base", baseRef, "HEAD"], cwd);
      }
    }
    if (!mergeBase.ok) {
      return { ok: false, reason: `git merge-base ${baseRef} HEAD failed` };
    }
  }

  // --no-renames lists a moved file under its old path too, so a page moved out of website/ still
  // sets the website-layout bucket.
  const diff = runGit(["diff", "--name-only", "--no-renames", `${baseRef}...HEAD`], cwd);
  if (!diff.ok) {
    return { ok: false, reason: `git diff --name-only ${baseRef}...HEAD failed` };
  }

  const files = diff.stdout.split(/\r?\n/).map(normalizePath).filter(Boolean);
  if (files.length === 0) {
    return { ok: false, reason: `git diff ${baseRef}...HEAD returned no files` };
  }
  return { ok: true, files };
}

/** Run git diff discovery and bucket classification with strict fail-open semantics. */
export function evaluateAffected(opts = {}) {
  try {
    const discovered = changedFilesFromGit(opts);
    if (!discovered.ok) {
      return makeFailOpen(discovered.reason);
    }
    return classifyFiles(discovered.files);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return makeFailOpen(`unexpected error: ${message}`);
  }
}

/** Check whether at least one requested bucket is required by `result`. */
export function needsAnyBucket(result, requested) {
  if (result.failOpen) return true;
  for (const bucket of requested) {
    if (bucket === "code" && result.code) return true;
    if (bucket === "desktop" && result.desktop) return true;
    if (bucket === "desktop-deps" && result.desktopDeps) return true;
    if (bucket === "desktop-rust" && result.desktopRust) return true;
    if (bucket === "android-helper" && result.androidHelper) return true;
    if (bucket === "website-layout" && result.websiteLayout) return true;
    if (bucket === "github-workflows" && result.githubWorkflows) return true;
    if (bucket === "macos-sources" && result.macosApp) return true;
  }
  return false;
}

/** Execute CLI arguments and return `{ code, stdout, stderr }`. */
export function runCli(argv, opts = {}) {
  const [sub, ...rest] = argv;
  if (sub === "summary") {
    const result = evaluateAffected(opts);
    return { code: 0, stdout: `${JSON.stringify(result, null, 2)}\n`, stderr: "" };
  }

  if (sub === "needs") {
    if (rest.length === 0) {
      return {
        code: 2,
        stdout: "",
        stderr: `ci-affected: usage: node scripts/ci-affected.mjs needs <${VALID_BUCKETS.join("|")}> [...]\n`,
      };
    }
    for (const bucket of rest) {
      if (!VALID_BUCKETS.includes(bucket)) {
        return {
          code: 2,
          stdout: "",
          stderr: `ci-affected: unknown bucket "${bucket}" (expected one of: ${VALID_BUCKETS.join(", ")})\n`,
        };
      }
    }
    const result = evaluateAffected(opts);
    const label = rest.join("|");
    if (needsAnyBucket(result, rest)) {
      const detail = result.failOpen
        ? `fail-open (${result.reason})`
        : `changed ${result.files.length} file(s), buckets=[${result.buckets.join(",")}]`;
      return { code: 0, stdout: `ci-affected: run ${label} (${detail})\n`, stderr: "" };
    }
    const mode = result.siteOnly ? "site-only" : result.docsOnly ? "docs-only" : "scoped";
    return {
      code: 1,
      stdout: `ci-affected: skip ${label} (${mode}, changed ${result.files.length} file(s), buckets=[${result.buckets.join(",") || "none"}])\n`,
      stderr: "",
    };
  }

  return {
    code: 2,
    stdout: "",
    stderr: `ci-affected: unknown subcommand "${sub ?? ""}". Expected: needs | summary.\n`,
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const { code, stdout, stderr } = runCli(process.argv.slice(2));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exit(code);
}
