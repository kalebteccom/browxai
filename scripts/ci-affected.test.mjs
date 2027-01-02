// Unit tests for scripts/ci-affected.mjs (fail-open CI affected-area classifier).

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  changedFilesFromGit,
  classifyFiles,
  evaluateAffected,
  needsAnyBucket,
  runCli,
} from "./ci-affected.mjs";

const tempDirs = [];

function makeTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), "browxai-ci-affected-"));
  tempDirs.push(dir);
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.invalid",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.invalid",
      },
    });
  git("init", "-b", "main");
  const writeAndCommit = (rel, content, msg) => {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
    git("add", rel);
    git("commit", "-m", msg);
  };
  writeAndCommit("README.md", "# base\n", "base commit");
  const mainHead = git("rev-parse", "HEAD").trim();
  git("update-ref", "refs/remotes/origin/main", mainHead);
  git("checkout", "-b", "feature");
  return { dir, git, writeAndCommit };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe("classifyFiles", () => {
  it("fails open on empty or missing file lists", () => {
    for (const input of [[], null, undefined, ["", "   "]]) {
      const res = classifyFiles(input);
      expect(res.failOpen).toBe(true);
      expect(res.code).toBe(true);
      expect(res.desktop).toBe(true);
      expect(res.desktopDeps).toBe(true);
      expect(res.desktopRust).toBe(true);
      expect(res.websiteLayout).toBe(true);
      expect(res.githubWorkflows).toBe(true);
      expect(res.docsOnly).toBe(false);
    }
  });

  it("fails open when any infra or shared configuration file changes", () => {
    const infraSamples = [
      ".woodpecker/tests.yml",
      ".woodpecker/browser.yml",
      ".woodpecker/desktop.yml",
      "scripts/ci-affected.mjs",
      "scripts/check-layout.mjs",
      "scripts/design-audit/serve.mjs",
      "package.json",
      "pnpm-lock.yaml",
      "vitest.config.ts",
      "vitest.keystone.config.ts",
      "tsconfig.json",
      "tsconfig.build.json",
      "eslint.config.js",
      ".npmrc",
    ];
    for (const file of infraSamples) {
      const res = classifyFiles([file]);
      expect(res.failOpen, file).toBe(true);
      expect(res.code, file).toBe(true);
      expect(res.desktop, file).toBe(true);
      expect(res.desktopDeps, file).toBe(true);
      expect(res.desktopRust, file).toBe(true);
      expect(res.websiteLayout, file).toBe(true);
      expect(res.githubWorkflows, file).toBe(true);
    }
  });

  it("classifies plain non-contract markdown and issue templates as docs-only with no code or site layout", () => {
    const res = classifyFiles([
      "CONTRIBUTING.md",
      "CODE_OF_CONDUCT.md",
      ".github/ISSUE_TEMPLATE/bug.md",
    ]);
    expect(res.failOpen).toBe(false);
    expect(res.code).toBe(false);
    expect(res.desktop).toBe(false);
    expect(res.websiteLayout).toBe(false);
    expect(res.docsOnly).toBe(true);
    expect(res.siteOnly).toBe(false);
  });

  it("classifies plain docs/guide pages and website content pages as site-only requiring website-layout but not code", () => {
    const pureSiteSamples = [
      "docs/threat-model.md",
      "docs/roadmap.md",
      "docs/ai-context/testing/qa-patterns.md",
      "website/src/content/docs/guides/recipes.md",
      "website/src/content/docs/concepts/overview.md",
      "website/src/components/Shot.astro",
      "website/src/assets/shots/snapshot.dark.1280.png",
    ];
    for (const file of pureSiteSamples) {
      const res = classifyFiles([file]);
      expect(res.failOpen, file).toBe(false);
      expect(res.code, file).toBe(false);
      expect(res.desktop, file).toBe(false);
      expect(res.websiteLayout, file).toBe(true);
      expect(res.docsOnly, file).toBe(true);
      expect(res.siteOnly, file).toBe(true);
    }
  });

  it("classifies every unit-test-read docs/markdown/website path and website build/style/config file as code", () => {
    const codeTriggeredSamples = [
      "docs/tool-reference.md",
      "docs/plugins.md",
      "CHANGELOG.md",
      "README.md",
      "AGENTS.md",
      "THIRD_PARTY_NOTICES.md",
      "packages/plugins/example/README.md",
      "website/src/content/docs/getting-started.md",
      "website/src/content/docs/guides/troubleshooting.md",
      "website/public/_headers",
      "website/public/_redirects",
      "website/public/llms.txt",
      "website/scripts/doc-pipeline.mjs",
      "website/scripts/gen-og.mjs",
      "website/scripts/lib/strip-code.mjs",
      "website/plugins/rehype-table-wrap.mjs",
      "website/src/styles/brand.css",
      "website/src/styles/extra.css",
      "website/astro.config.mjs",
      "website/package.json",
      "website/tsconfig.json",
      "website/src/content.config.ts",
      "website/src/route-data.ts",
      "website/src/lib/package-info.ts",
      "website/src/pages/[...slug].md.ts",
      "website/src/scripts/docs-enhance.ts",
    ];
    for (const file of codeTriggeredSamples) {
      const res = classifyFiles([file]);
      expect(res.failOpen, file).toBe(false);
      expect(res.code, file).toBe(true);
      expect(res.docsOnly, file).toBe(false);
    }
  });

  it("classifies non-desktop src changes as code-only", () => {
    const res = classifyFiles(["src/page/actions.ts", "src/util/workspace.ts"]);
    expect(res.failOpen).toBe(false);
    expect(res.code).toBe(true);
    expect(res.desktop).toBe(false);
    expect(res.websiteLayout).toBe(false);
    expect(res.docsOnly).toBe(false);
    expect(res.siteOnly).toBe(false);
  });

  it("classifies desktop helper, adapter, CLI, fixture and keystone paths into desktop + code, scoping desktop-rust to helpers/desktop", () => {
    const rustDesktopSamples = [
      "helpers/desktop/crates/bin/src/main.rs",
      "helpers/desktop/src/main.rs",
      "helpers/desktop/build.rs",
    ];
    for (const file of rustDesktopSamples) {
      const res = classifyFiles([file]);
      expect(res.failOpen, file).toBe(false);
      expect(res.code, file).toBe(true);
      expect(res.desktop, file).toBe(true);
      expect(res.desktopDeps, file).toBe(false);
      expect(res.desktopRust, file).toBe(true);
      expect(res.androidHelper, file).toBe(false);
      expect(res.websiteLayout, file).toBe(false);
      expect(res.githubWorkflows, file).toBe(false);
    }

    const nonRustDesktopSamples = [
      "src/engine/adapters/desktop/connect-linux.ts",
      "src/page/desktop-bridge.ts",
      "src/cli/doctor-desktop-linux.ts",
      "macos/wrappers/browxai",
      "macos/node-version.txt",
      "test/keystone/linux-app.keystone.test.ts",
      "test/keystone/native-desktop.keystone.test.ts",
      "test/fixtures/desktop/linux/fixture_app.py",
    ];
    for (const file of nonRustDesktopSamples) {
      const res = classifyFiles([file]);
      expect(res.failOpen, file).toBe(false);
      expect(res.code, file).toBe(true);
      expect(res.desktop, file).toBe(true);
      expect(res.desktopDeps, file).toBe(false);
      expect(res.desktopRust, file).toBe(false);
      expect(res.androidHelper, file).toBe(false);
      expect(res.websiteLayout, file).toBe(false);
      expect(res.githubWorkflows, file).toBe(false);
    }
  });

  it("skips code for helpers/desktop/Cargo.lock alone while keeping desktop, desktop-deps, and desktop-rust enabled", () => {
    for (const file of [
      "helpers/desktop/Cargo.lock",
      "./helpers/desktop/Cargo.lock",
      "helpers\\desktop\\Cargo.lock",
      "helpers/desktop/crates/bin/Cargo.lock",
    ]) {
      const res = classifyFiles([file]);
      expect(res.failOpen, file).toBe(false);
      expect(res.code, file).toBe(false);
      expect(res.desktop, file).toBe(true);
      expect(res.desktopDeps, file).toBe(true);
      expect(res.desktopRust, file).toBe(true);
      expect(res.androidHelper, file).toBe(false);
      expect(res.websiteLayout, file).toBe(false);
      expect(res.githubWorkflows, file).toBe(false);
      expect(res.docsOnly, file).toBe(false);
      expect(res.siteOnly, file).toBe(false);
      expect(res.buckets, file).toEqual(["desktop", "desktop-deps", "desktop-rust"]);
    }

    // Traversal segments and Cargo.toml manifests keep code enabled.
    for (const file of [
      "helpers/desktop/../Cargo.lock",
      "Cargo.lock",
      "helpers/android/Cargo.lock",
      "helpers/desktop/Cargo.toml",
      "helpers/desktop/crates/bin/Cargo.toml",
    ]) {
      const res = classifyFiles([file]);
      expect(res.failOpen, file).toBe(false);
      expect(res.code, file).toBe(true);
    }

    const manifest = classifyFiles(["helpers/desktop/Cargo.toml"]);
    expect(manifest.desktop).toBe(true);
    expect(manifest.desktopDeps).toBe(true);
    expect(manifest.desktopRust).toBe(true);
  });

  it("takes the union of affected buckets for combined diffs involving Cargo.lock, docs, TS, Rust, and infra", () => {
    const lockAndSrc = classifyFiles(["helpers/desktop/Cargo.lock", "src/index.ts"]);
    expect(lockAndSrc.failOpen).toBe(false);
    expect(lockAndSrc.code).toBe(true);
    expect(lockAndSrc.desktop).toBe(true);
    expect(lockAndSrc.desktopDeps).toBe(true);
    expect(lockAndSrc.desktopRust).toBe(true);

    const lockAndDesktopTs = classifyFiles([
      "helpers/desktop/Cargo.lock",
      "src/engine/adapters/desktop/connect-linux.ts",
    ]);
    expect(lockAndDesktopTs.failOpen).toBe(false);
    expect(lockAndDesktopTs.code).toBe(true);
    expect(lockAndDesktopTs.desktop).toBe(true);
    expect(lockAndDesktopTs.desktopDeps).toBe(true);
    expect(lockAndDesktopTs.desktopRust).toBe(true);

    const lockAndDocs = classifyFiles(["helpers/desktop/Cargo.lock", "docs/roadmap.md"]);
    expect(lockAndDocs.failOpen).toBe(false);
    expect(lockAndDocs.code).toBe(false);
    expect(lockAndDocs.desktop).toBe(true);
    expect(lockAndDocs.desktopDeps).toBe(true);
    expect(lockAndDocs.desktopRust).toBe(true);
    expect(lockAndDocs.websiteLayout).toBe(true);
    expect(lockAndDocs.docsOnly).toBe(false);
    expect(lockAndDocs.siteOnly).toBe(false);

    const docsAndRust = classifyFiles([
      "docs/roadmap.md",
      "helpers/desktop/crates/bin/src/main.rs",
    ]);
    expect(docsAndRust.failOpen).toBe(false);
    expect(docsAndRust.code).toBe(true);
    expect(docsAndRust.desktop).toBe(true);
    expect(docsAndRust.desktopRust).toBe(true);
    expect(docsAndRust.websiteLayout).toBe(true);
    expect(docsAndRust.docsOnly).toBe(false);

    const lockAndInfra = classifyFiles(["helpers/desktop/Cargo.lock", "package.json"]);
    expect(lockAndInfra.failOpen).toBe(true);
    expect(lockAndInfra.code).toBe(true);
    expect(lockAndInfra.desktop).toBe(true);
    expect(lockAndInfra.desktopDeps).toBe(true);
    expect(lockAndInfra.desktopRust).toBe(true);
    expect(lockAndInfra.androidHelper).toBe(true);
    expect(lockAndInfra.websiteLayout).toBe(true);
    expect(lockAndInfra.githubWorkflows).toBe(true);
  });

  it("classifies helpers/android paths into android-helper + code without triggering desktop", () => {
    const androidHelperSamples = [
      "helpers/android/pinch/src/com/kalebtec/browxai/pinch/PinchMain.java",
      "helpers/android/pinch/build.sh",
      "helpers/android/pinch/stubs/android/view/MotionEvent.java",
    ];
    for (const file of androidHelperSamples) {
      const res = classifyFiles([file]);
      expect(res.failOpen, file).toBe(false);
      expect(res.code, file).toBe(true);
      expect(res.desktop, file).toBe(false);
      expect(res.androidHelper, file).toBe(true);
      expect(res.websiteLayout, file).toBe(false);
      expect(needsAnyBucket(res, ["android-helper"]), file).toBe(true);
    }
  });

  it("classifies macOS app Swift sources and plist templates into macos-sources only", () => {
    const macosSamples = [
      "macos/launcher/main.swift",
      "macos/launcher/status-popover.swift",
      "macos/desktop-helper/main.swift",
      "macos/desktop-helper/peer-auth.swift",
      "macos/Info.plist.in",
      "macos/launchagent.plist.in",
      "macos/desktop-helper/Info.plist.in",
      "macos/desktop-helper/agent.plist.in",
    ];
    for (const file of macosSamples) {
      const res = classifyFiles([file]);
      expect(res.failOpen, file).toBe(false);
      expect(res.code, file).toBe(false);
      expect(res.desktop, file).toBe(false);
      expect(res.desktopDeps, file).toBe(false);
      expect(res.desktopRust, file).toBe(false);
      expect(res.androidHelper, file).toBe(false);
      expect(res.websiteLayout, file).toBe(false);
      expect(res.githubWorkflows, file).toBe(false);
      expect(res.docsOnly, file).toBe(false);
      expect(res.macosApp, file).toBe(true);
      expect(res.buckets, file).toEqual(["macos-sources"]);
      expect(needsAnyBucket(res, ["code", "macos-sources"]), file).toBe(true);
      expect(
        needsAnyBucket(res, [
          "code",
          "desktop",
          "desktop-deps",
          "desktop-rust",
          "android-helper",
          "website-layout",
        ]),
        file,
      ).toBe(false);
    }
  });

  it("keeps code on when a macOS Swift change ships with a src change", () => {
    const res = classifyFiles(["macos/launcher/status-bar.swift", "src/server.ts"]);
    expect(res.failOpen).toBe(false);
    expect(res.code).toBe(true);
    expect(res.desktop).toBe(false);
    expect(res.buckets).toEqual(["code", "macos-sources"]);
    expect(needsAnyBucket(res, ["code"])).toBe(true);
  });

  it("keeps desktop on when a macOS Swift change ships with a helpers/desktop change", () => {
    const res = classifyFiles([
      "macos/desktop-helper/input.swift",
      "helpers/desktop/crates/bin/src/main.rs",
    ]);
    expect(res.failOpen).toBe(false);
    expect(res.code).toBe(true);
    expect(res.desktop).toBe(true);
    expect(needsAnyBucket(res, ["desktop"])).toBe(true);
  });

  it("fails open when a macOS Swift change ships with scripts/macos/build-app.sh", () => {
    const res = classifyFiles(["macos/launcher/main.swift", "scripts/macos/build-app.sh"]);
    expect(res.failOpen).toBe(true);
    expect(res.code).toBe(true);
    expect(res.desktop).toBe(true);
    expect(res.websiteLayout).toBe(true);
    expect(needsAnyBucket(res, ["code"])).toBe(true);
  });

  it("skips code when a PR touches only docs and macOS Swift sources", () => {
    const res = classifyFiles(["docs/roadmap.md", "macos/desktop-helper/capture.swift"]);
    expect(res.failOpen).toBe(false);
    expect(res.code).toBe(false);
    expect(res.desktop).toBe(false);
    expect(res.websiteLayout).toBe(true);
    expect(res.docsOnly).toBe(false);
    expect(res.siteOnly).toBe(false);
    expect(needsAnyBucket(res, ["code"])).toBe(false);
    expect(needsAnyBucket(res, ["code", "website-layout"])).toBe(true);
  });

  it("enables both code and website-layout when a PR touches src/ and docs/", () => {
    const res = classifyFiles(["src/server.ts", "docs/tool-reference.md"]);
    expect(res.failOpen).toBe(false);
    expect(res.code).toBe(true);
    expect(res.desktop).toBe(false);
    expect(res.websiteLayout).toBe(true);
    expect(res.docsOnly).toBe(false);
    expect(res.siteOnly).toBe(false);
  });
});

describe("changedFilesFromGit and fail-open behavior", () => {
  it("fails open when origin/main cannot be resolved or fetched", () => {
    const res = evaluateAffected({
      runGit: () => ({ ok: false, stdout: "", stderr: "fatal: not a git repo" }),
    });
    expect(res.failOpen).toBe(true);
    expect(res.code).toBe(true);
    expect(res.desktop).toBe(true);
    expect(res.websiteLayout).toBe(true);
  });

  it("recovers when origin/main is missing initially and merge-base requires deepen", () => {
    let fetchedBase = false;
    let deepened = false;
    const calls = [];
    const out = changedFilesFromGit({
      runGit: (args) => {
        calls.push(args.join(" "));
        if (args[0] === "rev-parse" && args[1] === "--verify") {
          return fetchedBase ? { ok: true, stdout: "abc123\n" } : { ok: false, stdout: "" };
        }
        if (
          args[0] === "fetch" &&
          args.includes("+refs/heads/main:refs/remotes/origin/main") &&
          !fetchedBase
        ) {
          fetchedBase = true;
          return { ok: true, stdout: "" };
        }
        if (args[0] === "merge-base") {
          return deepened ? { ok: true, stdout: "abc123\n" } : { ok: false, stdout: "" };
        }
        if (args[0] === "fetch" && args.includes("--deepen=200")) {
          deepened = true;
          return { ok: true, stdout: "" };
        }
        if (args[0] === "diff") {
          return { ok: true, stdout: "website/src/content/docs/guides/recipes.md\n" };
        }
        return { ok: false, stdout: "" };
      },
    });
    expect(out).toEqual({ ok: true, files: ["website/src/content/docs/guides/recipes.md"] });
    expect(calls.some((c) => c.includes("--depth=50"))).toBe(true);
    expect(calls.some((c) => c.includes("+refs/heads/main:refs/remotes/origin/main"))).toBe(true);
    expect(calls.some((c) => c.includes("--deepen=200"))).toBe(true);
  });

  it("fails open when merge-base still fails after deepen and unshallow", () => {
    const out = evaluateAffected({
      runGit: (args) => {
        if (args[0] === "rev-parse" && args[1] === "--verify") {
          return { ok: true, stdout: "abc123\n" };
        }
        if (args[0] === "rev-parse" && args[1] === "--is-shallow-repository") {
          return { ok: true, stdout: "true\n" };
        }
        if (args[0] === "fetch") return { ok: true, stdout: "" };
        return { ok: false, stdout: "", stderr: "no merge base" };
      },
    });
    expect(out.failOpen).toBe(true);
    expect(out.reason).toContain("merge-base");
  });

  it("diffs across all commits on a branch against origin/main, not just the latest commit", () => {
    const { dir, writeAndCommit } = makeTempRepo();
    // Commit 1 touches src/; Commit 2 touches only CONTRIBUTING.md.
    // origin/main...HEAD MUST still see src/a.ts so code tests are never skipped.
    writeAndCommit("src/a.ts", "export const a = 1;\n", "add code");
    writeAndCommit("CONTRIBUTING.md", "# updated\n", "docs follow-up");

    const res = evaluateAffected({ cwd: dir });
    expect(res.failOpen).toBe(false);
    expect(res.code).toBe(true);
    expect(res.files).toEqual(["CONTRIBUTING.md", "src/a.ts"]);
    expect(needsAnyBucket(res, ["code"])).toBe(true);
    expect(needsAnyBucket(res, ["website-layout"])).toBe(false);
  });

  it("reports both old and new paths for renames so moving a code file to docs still runs code", () => {
    const { dir, git, writeAndCommit } = makeTempRepo();
    git("checkout", "main");
    writeAndCommit("src/renamed.ts", "export const renamed = true;\n", "add source on main");
    const mainHead = git("rev-parse", "HEAD").trim();
    git("update-ref", "refs/remotes/origin/main", mainHead);
    git("checkout", "-b", "rename-branch");
    mkdirSync(join(dir, "docs"), { recursive: true });
    git("mv", "src/renamed.ts", "docs/renamed.md");
    git("commit", "-m", "rename source to docs");

    const res = evaluateAffected({ cwd: dir });
    expect(res.failOpen).toBe(false);
    expect(res.files).toEqual(["docs/renamed.md", "src/renamed.ts"]);
    expect(res.code).toBe(true);
    expect(res.websiteLayout).toBe(true);
  });

  it("clears remote.origin.partialclonefilter before fetching so downstream file:// clones succeed", () => {
    const originDir = mkdtempSync(join(tmpdir(), "browxai-ci-partial-origin-"));
    const workDir = mkdtempSync(join(tmpdir(), "browxai-ci-partial-work-"));
    const cloneDir = mkdtempSync(join(tmpdir(), "browxai-ci-partial-clone-"));
    tempDirs.push(originDir, workDir, cloneDir);
    const run = (cwd, ...args) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.invalid",
        },
      });
    run(originDir, "init", "-b", "main");
    run(originDir, "config", "uploadpack.allowfilter", "true");
    run(originDir, "config", "uploadpack.allowanysha1inwant", "true");
    mkdirSync(join(originDir, "a/b"), { recursive: true });
    writeFileSync(join(originDir, "a/b/base.txt"), "base\n");
    run(originDir, "add", ".");
    run(originDir, "commit", "-m", "base");
    run(originDir, "checkout", "-b", "feat");
    writeFileSync(join(originDir, "a/b/feat1.txt"), "feat1\n");
    run(originDir, "add", ".");
    run(originDir, "commit", "-m", "feat1");
    writeFileSync(join(originDir, "a/b/feat2.txt"), "feat2\n");
    run(originDir, "add", ".");
    run(originDir, "commit", "-m", "feat2");
    const featHead = run(originDir, "rev-parse", "HEAD").trim();
    run(originDir, "checkout", "main");

    run(workDir, "init", "-b", "feat");
    run(workDir, "remote", "add", "origin", `file://${originDir}`);
    run(workDir, "fetch", "--no-tags", "--depth=1", "--filter=tree:0", "origin", `+${featHead}:`);
    run(workDir, "reset", "--hard", featHead);

    const res = changedFilesFromGit({ cwd: workDir, disablePartialCloneFilter: true });
    expect(res.ok).toBe(true);
    expect(res.files).toEqual(["a/b/feat1.txt", "a/b/feat2.txt"]);

    rmSync(cloneDir, { recursive: true, force: true });
    execFileSync("git", ["clone", "--no-local", `file://${workDir}`, cloneDir], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  });

  it("lists a renamed file under its old path too", () => {
    const { dir, git, writeAndCommit } = makeTempRepo();
    const page = "website/src/content/docs/guides/moved.md";
    writeAndCommit(page, "# A page\n\nLong enough to count as a rename.\n", "add page");
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("mv", page, "moved.md");
    git("commit", "-m", "move page");

    const res = evaluateAffected({ cwd: dir });
    expect(res.files).toEqual(["moved.md", page]);
    expect(needsAnyBucket(res, ["website-layout"])).toBe(true);
  });
});

describe("runCli", () => {
  const makeStubGit = (files) => (args) => {
    if (args[0] === "rev-parse") return { ok: true, stdout: "abc123\n" };
    if (args[0] === "merge-base") return { ok: true, stdout: "abc123\n" };
    if (args[0] === "diff") return { ok: true, stdout: `${files.join("\n")}\n` };
    return { ok: false, stdout: "" };
  };

  it("returns exit 1 with a skip line for code on site-only changes and exit 0 for website-layout", () => {
    const runGit = makeStubGit(["website/src/components/Shot.astro"]);
    const codeCheck = runCli(["needs", "code"], { runGit });
    expect(codeCheck.code).toBe(1);
    expect(codeCheck.stdout).toContain("ci-affected: skip code");

    const layoutCheck = runCli(["needs", "website-layout"], { runGit });
    expect(layoutCheck.code).toBe(0);
    expect(layoutCheck.stdout).toContain("ci-affected: run website-layout");

    const eitherCheck = runCli(["needs", "code", "website-layout"], { runGit });
    expect(eitherCheck.code).toBe(0);
  });

  it("returns exit 1 when neither code nor website-layout is needed on non-contract markdown only", () => {
    const runGit = makeStubGit(["CONTRIBUTING.md"]);
    const eitherCheck = runCli(["needs", "code", "website-layout"], { runGit });
    expect(eitherCheck.code).toBe(1);
    expect(eitherCheck.stdout).toContain("ci-affected: skip code|website-layout");
  });

  it("returns exit 0 on fail-open and exit 2 on invalid arguments", () => {
    const failOpen = runCli(["needs", "code"], {
      runGit: () => ({ ok: false, stdout: "", stderr: "offline" }),
    });
    expect(failOpen.code).toBe(0);
    expect(failOpen.stdout).toContain("fail-open");

    expect(runCli(["needs", "bogus"]).code).toBe(2);
    expect(runCli(["needs"]).code).toBe(2);
    expect(runCli([]).code).toBe(2);
  });

  it("runs only macos-sources on a Swift-only change", () => {
    const runGit = makeStubGit(["macos/launcher/status-mcp-config.swift"]);
    for (const bucket of [
      "code",
      "desktop",
      "desktop-deps",
      "desktop-rust",
      "android-helper",
      "website-layout",
    ]) {
      const check = runCli(["needs", bucket], { runGit });
      expect(check.code, bucket).toBe(1);
      expect(check.stdout, bucket).toContain(`ci-affected: skip ${bucket} (scoped`);
      expect(check.stdout, bucket).toContain("buckets=[macos-sources]");
    }
    expect(runCli(["needs", "code", "macos-sources"], { runGit }).code).toBe(0);
  });

  it("gates code off and desktop/desktop-deps/desktop-rust on for helpers/desktop/Cargo.lock alone", () => {
    const runGit = makeStubGit(["helpers/desktop/Cargo.lock"]);
    const codeCheck = runCli(["needs", "code"], { runGit });
    expect(codeCheck.code).toBe(1);
    expect(codeCheck.stdout).toContain("ci-affected: skip code");

    for (const bucket of ["desktop", "desktop-deps", "desktop-rust"]) {
      const check = runCli(["needs", bucket], { runGit });
      expect(check.code, bucket).toBe(0);
      expect(check.stdout, bucket).toContain(`ci-affected: run ${bucket}`);
    }
  });

  it("gates desktop-rust on helpers/desktop files and skips it on TS-only desktop PRs", () => {
    for (const file of [
      "helpers/desktop/Cargo.lock",
      "helpers/desktop/Cargo.toml",
      "helpers/desktop/build.rs",
      "helpers/desktop/crates/bin/src/main.rs",
    ]) {
      const res = runCli(["needs", "desktop-rust"], { runGit: makeStubGit([file]) });
      expect(res.code, file).toBe(0);
      expect(res.stdout, file).toContain("ci-affected: run desktop-rust");
    }

    for (const file of [
      "src/engine/adapters/desktop/connect-linux.ts",
      "src/cli/doctor-desktop-linux.ts",
      "test/keystone/linux-app.keystone.test.ts",
      "src/page/actions.ts",
    ]) {
      const res = runCli(["needs", "desktop-rust"], { runGit: makeStubGit([file]) });
      expect(res.code, file).toBe(1);
      expect(res.stdout, file).toContain("ci-affected: skip desktop-rust");
    }
  });

  it("gates android-helper bucket on helpers/android changes and skips unrelated code", () => {
    const runHelper = runCli(["needs", "android-helper"], {
      runGit: makeStubGit(["helpers/android/pinch/build.sh"]),
    });
    expect(runHelper.code).toBe(0);
    expect(runHelper.stdout).toContain("ci-affected: run android-helper");

    const skipHelper = runCli(["needs", "android-helper"], {
      runGit: makeStubGit(["src/page/actions.ts"]),
    });
    expect(skipHelper.code).toBe(1);
    expect(skipHelper.stdout).toContain("ci-affected: skip android-helper");
  });

  it("gates desktop-deps on Cargo/audit/deny/toolchain files without triggering on adapter or Rust src changes", () => {
    for (const file of [
      "helpers/desktop/Cargo.toml",
      "helpers/desktop/Cargo.lock",
      "helpers/desktop/crates/bin/Cargo.toml",
      "helpers/desktop/deny.toml",
      "helpers/desktop/.deny.toml",
      "helpers/desktop/.cargo/audit.toml",
      "helpers/desktop/.cargo/config.toml",
      "helpers/desktop/rust-toolchain.toml",
      "helpers/desktop/rust-toolchain",
    ]) {
      const res = runCli(["needs", "desktop-deps"], { runGit: makeStubGit([file]) });
      expect(res.code, file).toBe(0);
      expect(res.stdout, file).toContain("ci-affected: run desktop-deps");
    }

    for (const file of [
      "helpers/desktop/crates/bin/src/main.rs",
      "src/engine/adapters/desktop/connect-linux.ts",
    ]) {
      const res = runCli(["needs", "desktop-deps"], { runGit: makeStubGit([file]) });
      expect(res.code, file).toBe(1);
      expect(res.stdout, file).toContain("ci-affected: skip desktop-deps");
    }
  });

  it("gates github-workflows on workflows, actions, zizmor config, and dependabot files", () => {
    for (const file of [
      ".github/workflows/release.yml",
      ".github/actions/setup/action.yml",
      "sub/action.yml",
      ".github/dependabot.yml",
      ".github/dependabot.yaml",
      "zizmor.yml",
      ".github/zizmor.yml",
    ]) {
      const res = runCli(["needs", "github-workflows"], { runGit: makeStubGit([file]) });
      expect(res.code, file).toBe(0);
      expect(res.stdout, file).toContain("ci-affected: run github-workflows");
    }

    const skip = runCli(["needs", "github-workflows"], {
      runGit: makeStubGit(["src/page/actions.ts"]),
    });
    expect(skip.code).toBe(1);
    expect(skip.stdout).toContain("ci-affected: skip github-workflows");
  });
});
