#!/usr/bin/env node
// Static safety guard for `.github/workflows/helpers.yml`.
//
// Parses the workflow with a real YAML 1.2 parser (`yaml`, already installed
// in the repository lockfile) so flow mappings, YAML anchors/aliases, merge
// keys, duplicate keys, and nested `env:` maps cannot bypass checks.
//
// Enforces:
//   - Triggered ONLY on `push.tags` matching `helpers-v*` (never pull_request,
//     never branches, never workflow_dispatch).
//   - Top-level `permissions: {}` and explicit minimal per-job permissions.
//   - First job `check-workflow` runs `node scripts/check-helpers-workflow.mjs`
//     with `contents: read`, and every other job depends on it directly or
//     transitively.
//   - Every `uses:` action is from the allowlist (actions already in release.yml
//     plus actions/attest-build-provenance) and pinned by a 40-hex commit SHA
//     with a version comment.
//   - Every `actions/checkout` sets `persist-credentials: false`, and
//     `actions/setup-node` never enables `cache:`.
//   - `id-token: write` and `attestations: write` appear ONLY on `attest`, and
//     `contents: write` ONLY on `publish-release`, both behind `environment: release`.
//   - No `npm publish` / `pnpm publish`, no `secrets` or `vars` references, no
//     signing certificates/tools/thumbprints, no truthy `BROWX_REQUIRE_LIVE_TPM`
//     (in YAML `env:` maps or shell/PowerShell/.NET scripts), and no `${{ ... }}`
//     template interpolation inside `run:` scripts.
//   - Unsigned Windows build (`build-windows-x64`) is uploaded ONLY as workflow
//     artifact `helper-win32-x64-unsigned` (14-day retention) and attested from
//     a separate directory; NO `.exe` or unsigned Windows `.zip` ever enters
//     `release-assets`, `SHA256SUMS.txt`, or `publish-release`; NO wildcard
//     `*.exe` globs appear anywhere; and `publish-release` keeps the GitHub
//     Release in `draft: true`.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import {
  checkEnvMap,
  getEnvironmentName,
  isPlainObject,
  jobReaches,
  normalizeNeeds,
  scanRawLines,
  validateJobPermissions,
  validateTriggerBlock,
  walkParsedTree,
} from "./check-helpers-workflow-rules.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_ACTIONS = new Set([
  "actions/checkout",
  "actions/upload-artifact",
  "actions/download-artifact",
  "actions/attest-build-provenance",
  "actions/setup-node",
  "pnpm/action-setup",
  "softprops/action-gh-release",
]);

const PINNED_USES_VALUE_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([0-9a-f]{40})$/;

function validateJobsAndSteps(jobsObj, issues) {
  let usesCount = 0;

  for (const [jobName, job] of Object.entries(jobsObj)) {
    if (!isPlainObject(job)) {
      issues.push(`job "${jobName}" must be a mapping`);
      continue;
    }

    if (job.uses !== undefined) {
      issues.push(`job "${jobName}": reusable workflow calls (\`job.uses\`) are disallowed`);
    }

    validateJobPermissions(jobName, job, issues);
    checkEnvMap(job.env, `job "${jobName}"`, issues);

    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (let sIdx = 0; sIdx < steps.length; sIdx += 1) {
      const step = steps[sIdx];
      if (!isPlainObject(step)) continue;
      const stepLoc = `job "${jobName}" step ${sIdx + 1}`;

      checkEnvMap(step.env, stepLoc, issues);

      if (step.uses !== undefined) {
        usesCount += 1;
        if (typeof step.uses !== "string") {
          issues.push(`${stepLoc}: \`uses:\` must be a string`);
        } else {
          const pinned = PINNED_USES_VALUE_RE.exec(step.uses.trim());
          if (!pinned) {
            issues.push(`${stepLoc}: action not pinned by 40-hex SHA: ${step.uses}`);
          } else {
            const actionName = pinned[1];
            if (!ALLOWED_ACTIONS.has(actionName)) {
              issues.push(`${stepLoc}: disallowed action "${actionName}"`);
            }
            const withObj = isPlainObject(step.with) ? step.with : {};
            if (actionName === "actions/checkout") {
              if (withObj["persist-credentials"] !== false) {
                issues.push(`${stepLoc}: actions/checkout must set persist-credentials: false`);
              }
            }
            if (actionName === "actions/setup-node") {
              if (withObj.cache !== undefined && withObj.cache !== null && withObj.cache !== "") {
                issues.push(
                  `${stepLoc}: actions/setup-node must not enable cache in helpers workflow`,
                );
              }
            }
          }
        }
      }

      if (step.run !== undefined) {
        if (typeof step.run !== "string") {
          issues.push(`${stepLoc}: \`run:\` must be a string`);
        } else if (step.run.includes("${{")) {
          issues.push(`${stepLoc}: \`\${{ ... }}\` expression inside run block`);
        }
      }
    }
  }

  if (usesCount === 0) {
    issues.push("no `uses:` actions found in workflow");
  }
}

function validateCheckWorkflowJob(jobsObj, issues) {
  const checkJob = jobsObj["check-workflow"];
  if (!isPlainObject(checkJob)) {
    issues.push('missing required guard job "check-workflow"');
    return;
  }
  const checkRuns = (Array.isArray(checkJob.steps) ? checkJob.steps : [])
    .map((s) => (isPlainObject(s) && typeof s.run === "string" ? s.run : ""))
    .join("\n");
  if (!/\bnode\s+scripts\/check-helpers-workflow\.mjs\b/.test(checkRuns)) {
    issues.push('job "check-workflow" must run `node scripts/check-helpers-workflow.mjs`');
  }
  for (const jobName of Object.keys(jobsObj)) {
    if (jobName === "check-workflow") continue;
    if (!jobReaches(jobName, "check-workflow", jobsObj)) {
      issues.push(
        `job "${jobName}" must depend on "check-workflow" directly or transitively via \`needs:\``,
      );
    }
  }
}

function validateWindowsBuildJob(jobsObj, issues) {
  const winBuild = jobsObj["build-windows-x64"];
  if (!isPlainObject(winBuild)) {
    issues.push('missing required job "build-windows-x64" for unsigned Windows helper build');
    return;
  }
  if (winBuild["runs-on"] !== "windows-latest") {
    issues.push('job "build-windows-x64" must run on windows-latest');
  }
  const winSteps = Array.isArray(winBuild.steps) ? winBuild.steps : [];
  const winRuns = winSteps
    .map((s) => (isPlainObject(s) && typeof s.run === "string" ? s.run : ""))
    .join("\n");
  if (!/cargo test --locked\b/.test(winRuns)) {
    issues.push('job "build-windows-x64" must run `cargo test --locked`');
  }
  if (
    !/cargo build --release --locked\b[^\n]*--bin browxai-desktop-helper/.test(winRuns) ||
    !/\/BREPRO\b/.test(winRuns)
  ) {
    issues.push(
      'job "build-windows-x64" must run deterministic `cargo build --release --locked` with `/BREPRO` for browxai-desktop-helper',
    );
  }
  if (!/Get-FileHash\s+-Algorithm\s+SHA256/.test(winRuns)) {
    issues.push('job "build-windows-x64" must compute SHA-256 digests');
  }
  const uploadStep = winSteps.find(
    (s) =>
      isPlainObject(s) &&
      typeof s.uses === "string" &&
      s.uses.startsWith("actions/upload-artifact@") &&
      isPlainObject(s.with) &&
      s.with.name === "helper-win32-x64-unsigned",
  );
  const uploadPath =
    uploadStep && isPlainObject(uploadStep.with) && typeof uploadStep.with.path === "string"
      ? uploadStep.with.path
      : "";
  if (
    !uploadStep ||
    !uploadPath.includes("dist-helpers/browxai-desktop-helper-win32-x64-unsigned.exe") ||
    !uploadPath.includes("dist-helpers/browxai-desktop-helper-win32-x64-unsigned.zip")
  ) {
    issues.push(
      'job "build-windows-x64" must upload unsigned Windows exe and archive under `helper-win32-x64-unsigned`',
    );
  }
}

function validateAttestJob(jobsObj, issues) {
  const attestJob = jobsObj.attest;
  if (!isPlainObject(attestJob)) {
    issues.push('missing required job "attest"');
    return;
  }
  if (getEnvironmentName(attestJob.environment) !== "release") {
    issues.push('job "attest" must target `environment: release`');
  }
  const attestNeeds = normalizeNeeds(attestJob.needs);
  if (!attestNeeds.includes("build-windows-x64")) {
    issues.push('job "attest" must depend on "build-windows-x64"');
  }
  const attestSteps = Array.isArray(attestJob.steps) ? attestJob.steps : [];
  const winDownload = attestSteps.find(
    (s) =>
      isPlainObject(s) &&
      typeof s.uses === "string" &&
      s.uses.startsWith("actions/download-artifact@") &&
      isPlainObject(s.with) &&
      s.with.name === "helper-win32-x64-unsigned",
  );
  if (!winDownload) {
    issues.push('job "attest" must download `helper-win32-x64-unsigned`');
  } else if (
    isPlainObject(winDownload.with) &&
    typeof winDownload.with.path === "string" &&
    /(?:^|[/\\])release-assets(?:$|[/\\])/.test(winDownload.with.path)
  ) {
    issues.push('job "attest" must download `helper-win32-x64-unsigned` outside `release-assets`');
  }
  const attestStep = attestSteps.find(
    (s) =>
      isPlainObject(s) &&
      typeof s.uses === "string" &&
      s.uses.startsWith("actions/attest-build-provenance@"),
  );
  const subjectPath =
    attestStep &&
    isPlainObject(attestStep.with) &&
    typeof attestStep.with["subject-path"] === "string"
      ? attestStep.with["subject-path"]
      : "";
  if (
    !subjectPath.includes("browxai-desktop-helper-win32-x64-unsigned.exe") ||
    !subjectPath.includes("browxai-desktop-helper-win32-x64-unsigned.zip")
  ) {
    issues.push('job "attest" must attest the unsigned Windows helper workflow artifact');
  }
}

function validatePublishReleaseJob(jobsObj, issues) {
  const publishJob = jobsObj["publish-release"];
  if (!isPlainObject(publishJob)) {
    issues.push('missing required job "publish-release"');
    return;
  }
  if (getEnvironmentName(publishJob.environment) !== "release") {
    issues.push('job "publish-release" must target `environment: release`');
  }
  const pubSteps = Array.isArray(publishJob.steps) ? publishJob.steps : [];
  const allowedPublishArtifacts = new Set([
    "helper-linux-x64",
    "helper-linux-arm64",
    "helper-android-pinch",
  ]);
  let foundGhRelease = false;
  for (const s of pubSteps) {
    if (!isPlainObject(s)) continue;
    if (typeof s.uses === "string" && s.uses.startsWith("actions/download-artifact@")) {
      const w = isPlainObject(s.with) ? s.with : {};
      if (
        typeof w.name !== "string" ||
        !allowedPublishArtifacts.has(w.name) ||
        w.pattern !== undefined ||
        w["merge-multiple"] === true
      ) {
        issues.push(
          `job "publish-release" may download only Linux/Android artifacts (${[...allowedPublishArtifacts].join(", ")}), found: ${JSON.stringify(w)}`,
        );
      }
    }
    if (
      typeof s.uses === "string" &&
      s.uses.startsWith("softprops/action-gh-release@") &&
      isPlainObject(s.with)
    ) {
      foundGhRelease = true;
      if (s.with.draft !== true) {
        issues.push(
          'job "publish-release" must keep the GitHub Release in `draft: true` until operator review/signing',
        );
      }
      const filesStr = typeof s.with.files === "string" ? s.with.files : "";
      if (/\.exe\b|win32-x64-unsigned/i.test(filesStr)) {
        issues.push(
          'job "publish-release" must NOT upload unsigned Windows `.exe` or `.zip` files to GitHub Releases',
        );
      }
    }
  }
  if (!foundGhRelease) {
    issues.push('job "publish-release" must include a `softprops/action-gh-release` step');
  }
  const pubRuns = pubSteps
    .map((s) => (isPlainObject(s) && typeof s.run === "string" ? s.run : ""))
    .join("\n");
  if (/browxai-desktop-helper-win32-x64-unsigned\.(?:exe|zip)/i.test(pubRuns)) {
    issues.push(
      'job "publish-release" must NOT include unsigned Windows files in SHA256SUMS.txt or release assets',
    );
  }
  if (!pubRuns.includes("SHA256SUMS.txt")) {
    issues.push('job "publish-release" must generate `SHA256SUMS.txt`');
  }
  if (!pubRuns.includes("scripts/render-helper-pins-snippet.mjs")) {
    issues.push(
      'job "publish-release" must generate the HELPER_PINS snippet via `scripts/render-helper-pins-snippet.mjs`',
    );
  }
}

/** Validate the helpers release workflow YAML text; returns an array of issues. */
export function validateHelpersWorkflow(text) {
  const issues = [];

  // 0. Parse with real YAML 1.2 parser (strict uniqueKeys + merge key resolution)
  let doc;
  let parsed;
  try {
    doc = parseDocument(text, { merge: true, uniqueKeys: true });
    if (doc.errors && doc.errors.length > 0) {
      for (const err of doc.errors) {
        issues.push(`YAML parse error: ${err.message}`);
      }
      return issues;
    }
    parsed = doc.toJS({ merge: true });
  } catch (err) {
    issues.push(`YAML parse error: ${err instanceof Error ? err.message : String(err)}`);
    return issues;
  }

  if (!isPlainObject(parsed)) {
    issues.push("workflow root must be a YAML mapping");
    return issues;
  }

  // 1. Trigger block: ONLY push -> tags -> helpers-v*
  validateTriggerBlock(parsed, issues);

  // 2. Top-level permissions: {}
  if (
    !Object.prototype.hasOwnProperty.call(parsed, "permissions") ||
    !isPlainObject(parsed.permissions) ||
    Object.keys(parsed.permissions).length !== 0
  ) {
    issues.push("missing or non-empty top-level `permissions: {}`");
  }

  // 3. Workflow-level env + full parsed tree scan for forbidden tokens/secrets/vars/TPM/globs
  checkEnvMap(parsed.env, "workflow", issues);
  walkParsedTree(parsed, "", issues);

  // Defense-in-depth raw line scan (comments stripped) for version comments on `uses:` and any
  // unreferenced anchors or stray secrets/vars references.
  scanRawLines(text, issues);

  // 4. Validate jobs
  const jobsObj = parsed.jobs;
  if (!isPlainObject(jobsObj) || Object.keys(jobsObj).length === 0) {
    issues.push("missing top-level `jobs:` section");
    return issues;
  }

  validateJobsAndSteps(jobsObj, issues);

  // 5. Required first guard job `check-workflow` and dependency DAG
  validateCheckWorkflowJob(jobsObj, issues);

  // 6. Windows unsigned release prep invariants (RFC 0027)
  validateWindowsBuildJob(jobsObj, issues);
  validateAttestJob(jobsObj, issues);
  validatePublishReleaseJob(jobsObj, issues);

  return [...new Set(issues)];
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const wfPath = join(ROOT, ".github", "workflows", "helpers.yml");
  const text = readFileSync(wfPath, "utf8");
  const issues = validateHelpersWorkflow(text);
  if (issues.length > 0) {
    console.error("check-helpers-workflow: FAILED:");
    for (const issue of issues) console.error(`  - ${issue}`);
    process.exit(1);
  }
  console.log("check-helpers-workflow: .github/workflows/helpers.yml ok");
}
