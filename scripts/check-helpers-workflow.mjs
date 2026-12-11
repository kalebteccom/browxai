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
//   - `id-token: write` and `attestations: write` appear ONLY on `attest`.
//   - `contents: write` appears ONLY on `publish-release` behind `environment: release`.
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
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

function loadYamlModule() {
  const req = createRequire(import.meta.url);
  const candidates = [
    () => req("yaml"),
    () => createRequire(req.resolve("vitest"))("yaml"),
    () => createRequire(req.resolve("prettier"))("yaml"),
    () => createRequire(req.resolve("eslint"))("yaml"),
    () => req(join(ROOT, "node_modules", ".pnpm", "node_modules", "yaml")),
  ];
  for (const load of candidates) {
    try {
      const mod = load();
      if (mod && typeof mod.parseDocument === "function") {
        return mod;
      }
    } catch {
      // Try next installed resolution path.
    }
  }
  throw new Error(
    "unable to load installed `yaml` parser; run `pnpm install --frozen-lockfile --ignore-scripts`",
  );
}

const YAML = loadYamlModule();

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

const PINNED_USES_LINE_RE =
  /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([0-9a-f]{40})\s+#\s+v[0-9]+\.[0-9]+\.[0-9]+(?:\s+#\s+zizmor:\s+ignore\[cache-poisoning\])?$/;

const FORBIDDEN_CONTENT_RULES = [
  {
    pattern: /\b(?:npm|pnpm)\s+publish\b/,
    reason: "helpers workflow must never run npm/pnpm publish",
  },
  {
    pattern: /\bsecrets\b/i,
    reason: "helpers workflow must not reference repository secrets",
  },
  {
    pattern: /\bvars\b/i,
    reason: "helpers workflow must not reference repository/environment vars",
  },
  {
    pattern: /\.(?:pfx|p12|cer|spc|pvk|snk)\b/i,
    reason: "helpers workflow must not reference signing certificate or key files",
  },
  {
    pattern:
      /\b(?:signtool(?:\.exe)?|Set-AuthenticodeSignature|osslsigncode|azuresigntool|trusted-signing|jsign)\b/i,
    reason: "helpers workflow must not invoke code-signing tools in CI",
  },
  {
    pattern:
      /\b(?:SIGNING_CERT|CODE_SIGN|CERT_THUMBPRINT|SIGN_THUMBPRINT|CSC_LINK|WIN_CSC_LINK|CSC_KEY_PASSWORD|WIN_CSC_KEY_PASSWORD)\b/i,
    reason: "helpers workflow must not reference signing credential or thumbprint variables",
  },
  {
    pattern: /(?:^|[\s"'`=/\\])[^\s"'`]*[*?[\]][^\s"'`]*\.exe\b/i,
    reason: "helpers workflow must not use wildcard *.exe globs when staging or uploading assets",
  },
  {
    pattern: /\bbrowxai-desktop-helper-win32-x64\.exe\b/i,
    reason:
      "helpers workflow must never stage or reference a non-unsigned browxai-desktop-helper-win32-x64.exe",
  },
  {
    pattern: /release-assets[/\\][^\s"'`]*\.exe\b/i,
    reason:
      "helpers workflow must never stage any .exe under release-assets (unsigned Windows builds stay in workflow artifacts only)",
  },
  {
    pattern: /release-assets[/\\][^\s"'`]*win32[^\s"'`]*\.zip\b/i,
    reason: "helpers workflow must never stage unsigned Windows archives under release-assets",
  },
];

const DIST_HELPERS_EXE_RE = /dist-helpers[/\\]([^\s"'`]+\.exe)\b/gi;

const ALLOWED_DIST_WINDOWS_EXE = "browxai-desktop-helper-win32-x64-unsigned.exe";

const TPM_SCRIPT_PATTERNS = [
  /\bBROWX_REQUIRE_LIVE_TPM\b['"]?\s*(?:=|:)\s*['"$]?(?:1|true|yes|on)\b/i,
  /\bBROWX_REQUIRE_LIVE_TPM\b['"]?\s*,\s*['"$]?(?:1|true|yes|on)\b/i,
  /\b(?:SetEnvironmentVariable|Set-Item|New-Item|setx)\b[^\n;]*\bBROWX_REQUIRE_LIVE_TPM\b[^\n;]*['"$]?(?:1|true|yes|on)\b/i,
  /\$env:BROWX_REQUIRE_LIVE_TPM\s*=\s*(?!["']?(?:0|false)?["']?(?:\s|$|;|#)|\$false\b|\$null\b)\S+/i,
  /\bexport\s+BROWX_REQUIRE_LIVE_TPM\s*=\s*(?!["']?(?:0|false)?["']?(?:\s|$|;|#))\S+/i,
];

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripYamlComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== "\\") {
      inDouble = !inDouble;
    } else if (ch === "#" && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(line[i - 1])) {
        return line.slice(0, i);
      }
    }
  }
  return line;
}

function isFalsyTpmEnvValue(val) {
  if (val === null || val === undefined || val === false || val === 0) return true;
  if (typeof val === "string") {
    const trimmed = val.trim().toLowerCase();
    return trimmed === "" || trimmed === "0" || trimmed === "false";
  }
  return false;
}

function checkTextForForbiddenPatterns(text, location, issues) {
  for (const rule of FORBIDDEN_CONTENT_RULES) {
    if (rule.pattern.test(text)) {
      issues.push(`${location}: ${rule.reason}`);
    }
  }

  DIST_HELPERS_EXE_RE.lastIndex = 0;
  let m;
  while ((m = DIST_HELPERS_EXE_RE.exec(text)) !== null) {
    if (m[1] !== ALLOWED_DIST_WINDOWS_EXE) {
      issues.push(
        `${location}: dist-helpers may only stage ${ALLOWED_DIST_WINDOWS_EXE}, found dist-helpers/${m[1]}`,
      );
    }
  }

  for (const pat of TPM_SCRIPT_PATTERNS) {
    if (pat.test(text)) {
      issues.push(
        `${location}: helpers workflow must not set BROWX_REQUIRE_LIVE_TPM to a truthy value on GitHub-hosted runners`,
      );
      break;
    }
  }
}

function checkEnvMap(envObj, location, issues) {
  if (!isPlainObject(envObj)) return;
  for (const [k, v] of Object.entries(envObj)) {
    if (/^BROWX_REQUIRE_LIVE_TPM$/i.test(k) && !isFalsyTpmEnvValue(v)) {
      issues.push(
        `${location}: env.${k} must not be set to a truthy value (${JSON.stringify(v)}) on GitHub-hosted runners`,
      );
    }
  }
}

function walkParsedTree(node, path, issues) {
  if (typeof node === "string") {
    checkTextForForbiddenPatterns(node, path, issues);
    return;
  }
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      walkParsedTree(node[i], `${path}[${i}]`, issues);
    }
    return;
  }
  if (isPlainObject(node)) {
    for (const [key, val] of Object.entries(node)) {
      const childPath = path ? `${path}.${key}` : key;
      if (/^secrets$/i.test(key)) {
        issues.push(`${childPath}: helpers workflow must not define or inherit \`secrets:\``);
      }
      if (/^vars$/i.test(key)) {
        issues.push(`${childPath}: helpers workflow must not define or reference \`vars:\``);
      }
      if (/\bsecrets\b/i.test(key)) {
        issues.push(`${childPath}: helpers workflow must not reference repository secrets`);
      }
      if (/\bvars\b/i.test(key)) {
        issues.push(
          `${childPath}: helpers workflow must not reference repository/environment vars`,
        );
      }
      walkParsedTree(val, childPath, issues);
    }
  }
}

function normalizeNeeds(needs) {
  if (typeof needs === "string") return [needs];
  if (Array.isArray(needs)) return needs.filter((n) => typeof n === "string");
  return [];
}

function jobReaches(jobName, target, jobsObj, visited = new Set()) {
  if (jobName === target) return true;
  if (visited.has(jobName)) return false;
  visited.add(jobName);
  const job = jobsObj[jobName];
  if (!isPlainObject(job)) return false;
  for (const dep of normalizeNeeds(job.needs)) {
    if (dep === target || jobReaches(dep, target, jobsObj, visited)) {
      return true;
    }
  }
  return false;
}

function getEnvironmentName(envField) {
  if (typeof envField === "string") return envField;
  if (isPlainObject(envField) && typeof envField.name === "string") return envField.name;
  return null;
}

function validateJobPermissions(jobName, job, issues) {
  if (!Object.prototype.hasOwnProperty.call(job, "permissions")) {
    issues.push(`job "${jobName}" is missing an explicit \`permissions:\` block`);
    return;
  }
  const perms = job.permissions;
  if (typeof perms === "string") {
    issues.push(`job "${jobName}": disallowed string permissions "${perms}"`);
    return;
  }
  if (!isPlainObject(perms)) {
    issues.push(`job "${jobName}": \`permissions\` must be a mapping`);
    return;
  }

  const entries = Object.entries(perms);
  if (entries.length === 0) {
    issues.push(`job "${jobName}": \`permissions\` mapping must list explicit minimal scopes`);
    return;
  }

  for (const [scope, level] of entries) {
    if (typeof level !== "string") {
      issues.push(`job "${jobName}": permission "${scope}" must be a string level`);
      continue;
    }
    if ((scope === "id-token" || scope === "attestations") && level === "write") {
      if (jobName !== "attest") {
        issues.push(`${scope}: write is allowed only on job "attest", found on "${jobName}"`);
      }
    } else if (scope === "contents" && level === "write") {
      if (jobName !== "publish-release") {
        issues.push(
          `contents: write is allowed only on job "publish-release", found on "${jobName}"`,
        );
      }
    } else if (level === "write") {
      issues.push(`job "${jobName}": disallowed write permission "${scope}: write"`);
    } else if (scope !== "contents" || level !== "read") {
      issues.push(`job "${jobName}": unexpected permission "${scope}: ${level}"`);
    }
  }

  if (jobName === "attest") {
    if (
      perms.contents !== "read" ||
      perms["id-token"] !== "write" ||
      perms.attestations !== "write"
    ) {
      issues.push(
        `job "attest" must declare contents: read, id-token: write, and attestations: write`,
      );
    }
  } else if (jobName === "publish-release") {
    if (perms.contents !== "write" || entries.length !== 1) {
      issues.push(`job "publish-release" must hold only \`contents: write\``);
    }
  } else {
    if (perms.contents !== "read" || entries.length !== 1) {
      issues.push(
        `job "${jobName}" must hold only \`contents: read\`, found: [${entries.map(([k, v]) => `${k}: ${v}`).join(", ")}]`,
      );
    }
  }
}

/** Validate the helpers release workflow YAML text; returns an array of issues. */
export function validateHelpersWorkflow(text) {
  const issues = [];

  // 0. Parse with real YAML 1.2 parser (strict uniqueKeys + merge key resolution)
  let doc;
  let parsed;
  try {
    doc = YAML.parseDocument(text, { merge: true, uniqueKeys: true });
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
  const onBlock = parsed.on;
  if (!isPlainObject(onBlock)) {
    issues.push("missing or non-mapping top-level `on:` trigger block");
  } else {
    const events = Object.keys(onBlock);
    if (events.length !== 1 || events[0] !== "push") {
      issues.push(`workflow must trigger ONLY on push, found events: [${events.join(", ")}]`);
    }
    const pushBlock = onBlock.push;
    if (!isPlainObject(pushBlock)) {
      issues.push("push trigger must be a mapping with `tags:`");
    } else {
      const pushKeys = Object.keys(pushBlock);
      if (pushKeys.length !== 1 || pushKeys[0] !== "tags") {
        issues.push(`push trigger must filter ONLY on tags, found: [${pushKeys.join(", ")}]`);
      }
      const tags = pushBlock.tags;
      if (!Array.isArray(tags) || tags.length === 0) {
        issues.push("push.tags list is empty");
      } else {
        for (const tag of tags) {
          if (typeof tag !== "string" || !tag.startsWith("helpers-v")) {
            issues.push(`push.tags entry "${String(tag)}" must start with "helpers-v"`);
          }
        }
      }
    }
  }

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
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const code = stripYamlComment(line);
    if (/\bsecrets\b/i.test(code)) {
      issues.push(`line ${i + 1}: helpers workflow must not reference repository secrets`);
    }
    if (/\bvars\b/i.test(code)) {
      issues.push(`line ${i + 1}: helpers workflow must not reference repository/environment vars`);
    }
    const usesLineMatch = /^\s*(?:-\s+)?uses:\s*(.+)$/.exec(line);
    if (usesLineMatch) {
      const spec = usesLineMatch[1].trim();
      if (!PINNED_USES_LINE_RE.test(spec)) {
        issues.push(`line ${i + 1}: action not pinned by 40-hex SHA + version comment: ${spec}`);
      }
    }
  }

  // 4. Validate jobs
  const jobsObj = parsed.jobs;
  if (!isPlainObject(jobsObj) || Object.keys(jobsObj).length === 0) {
    issues.push("missing top-level `jobs:` section");
    return issues;
  }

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

  // 5. Required first guard job `check-workflow` and dependency DAG
  const checkJob = jobsObj["check-workflow"];
  if (!isPlainObject(checkJob)) {
    issues.push('missing required guard job "check-workflow"');
  } else {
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

  // 6. Windows unsigned release prep invariants (RFC 0027)
  const winBuild = jobsObj["build-windows-x64"];
  if (!isPlainObject(winBuild)) {
    issues.push('missing required job "build-windows-x64" for unsigned Windows helper build');
  } else {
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

  const attestJob = jobsObj.attest;
  if (!isPlainObject(attestJob)) {
    issues.push('missing required job "attest"');
  } else {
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
      issues.push(
        'job "attest" must download `helper-win32-x64-unsigned` outside `release-assets`',
      );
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

  const publishJob = jobsObj["publish-release"];
  if (!isPlainObject(publishJob)) {
    issues.push('missing required job "publish-release"');
  } else {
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
