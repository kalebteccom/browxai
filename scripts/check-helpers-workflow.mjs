#!/usr/bin/env node
// Static safety guard for `.github/workflows/helpers.yml`.
//
// Enforces:
//   - Triggered ONLY on `push.tags` matching `helpers-v*` (never pull_request,
//     never branches, never workflow_dispatch).
//   - Top-level `permissions: {}` and explicit minimal per-job permissions.
//   - Every `uses:` action is from the allowlist (actions already in release.yml
//     plus actions/attest-build-provenance) and pinned by a 40-hex commit SHA
//     with a version comment.
//   - Every `actions/checkout` sets `persist-credentials: false`, and
//     `actions/setup-node` never enables `cache:`.
//   - `id-token: write` and `attestations: write` appear ONLY on `attest`.
//   - `contents: write` appears ONLY on `publish-release` behind `environment: release`.
//   - No `npm publish` / `pnpm publish`, no custom secrets (`secrets.*`), no
//     signing certificates/tools/thumbprints, no `BROWX_REQUIRE_LIVE_TPM=1`,
//     no `${{ ... }}` template interpolation inside `run:` shell scripts.
//   - Windows unsigned build (`build-windows-x64`), reproducibility + SHA-256
//     checksums, SLSA attestation, and `scripts/render-helper-pins-snippet.mjs`
//     pin-snippet generation are present, and CI never publishes a non-unsigned
//     `browxai-desktop-helper-win32-x64.exe`.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_ACTIONS = new Set([
  "actions/checkout",
  "actions/upload-artifact",
  "actions/download-artifact",
  "actions/attest-build-provenance",
  "actions/setup-node",
  "pnpm/action-setup",
  "softprops/action-gh-release",
]);

const PINNED_USES_RE =
  /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([0-9a-f]{40})\s+#\s+v[0-9]+\.[0-9]+\.[0-9]+(?:\s+#\s+zizmor:\s+ignore\[cache-poisoning\])?$/;

const FORBIDDEN_SIGNING_RE = [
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
    pattern: /\bBROWX_REQUIRE_LIVE_TPM\s*(?:=|:)\s*["']?1["']?/,
    reason: "helpers workflow must not set BROWX_REQUIRE_LIVE_TPM=1 on GitHub-hosted runners",
  },
  {
    pattern: /release-assets\/browxai-desktop-helper-win32-x64\.exe\b/,
    reason:
      "helpers workflow must only stage unsigned Windows artifacts (browxai-desktop-helper-win32-x64-unsigned.exe)",
  },
];

function leadingSpaces(line) {
  let i = 0;
  while (i < line.length && line[i] === " ") i += 1;
  return i;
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

/** Validate the helpers release workflow YAML text; returns an array of issues. */
export function validateHelpersWorkflow(text) {
  const issues = [];
  const lines = text.split(/\r?\n/);

  // 1. Trigger block: ONLY push -> tags -> helpers-v*
  const onIdx = lines.findIndex((l) => /^on:\s*$/.test(l));
  if (onIdx < 0) {
    issues.push("missing top-level `on:` trigger block");
  } else {
    const onLines = [];
    for (let i = onIdx + 1; i < lines.length; i += 1) {
      const l = lines[i];
      if (l.trim() === "" || l.trim().startsWith("#")) continue;
      if (leadingSpaces(l) === 0) break;
      onLines.push(l);
    }
    const events = onLines
      .filter((l) => leadingSpaces(l) === 2)
      .map((l) => l.trim().replace(/:.*$/, ""));
    if (events.length !== 1 || events[0] !== "push") {
      issues.push(`workflow must trigger ONLY on push, found events: [${events.join(", ")}]`);
    }
    const pushKeys = onLines
      .filter((l) => leadingSpaces(l) === 4)
      .map((l) => l.trim().replace(/:.*$/, ""));
    if (pushKeys.length !== 1 || pushKeys[0] !== "tags") {
      issues.push(`push trigger must filter ONLY on tags, found: [${pushKeys.join(", ")}]`);
    }
    const tagValues = onLines
      .filter((l) => leadingSpaces(l) >= 6 && l.trim().startsWith("- "))
      .map((l) =>
        l
          .trim()
          .slice(2)
          .trim()
          .replace(/^["']|["']$/g, ""),
      );
    if (tagValues.length === 0) {
      issues.push("push.tags list is empty");
    }
    for (const tag of tagValues) {
      if (!tag.startsWith("helpers-v")) {
        issues.push(`push.tags entry "${tag}" must start with "helpers-v"`);
      }
    }
  }

  // 2. Top-level permissions: {}
  if (!lines.some((l) => /^permissions:\s*\{\s*\}\s*$/.test(l))) {
    issues.push("missing top-level `permissions: {}`");
  }

  // 3. No npm/pnpm publish, no custom secrets, no signing secrets/certs/tools
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const code = stripYamlComment(line);
    if (/\b(?:npm|pnpm)\s+publish\b/.test(code)) {
      issues.push(`line ${i + 1}: helpers workflow must never run npm/pnpm publish`);
    }
    if (/\bsecrets\./.test(code)) {
      issues.push(`line ${i + 1}: helpers workflow must not reference repository secrets`);
    }
    for (const rule of FORBIDDEN_SIGNING_RE) {
      if (rule.pattern.test(code)) {
        issues.push(`line ${i + 1}: ${rule.reason}`);
      }
    }
  }

  // 4. Parse jobs for per-job permissions, uses pinning, checkout credentials, and run template safety
  const jobsIdx = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (jobsIdx < 0) {
    issues.push("missing top-level `jobs:` section");
    return issues;
  }

  let currentJob = null;
  let inPermissions = false;
  let inRunBlock = false;
  let runBlockIndent = 0;
  let usesCount = 0;

  /** @type {Map<string, { lines: string[], permissions: string[], hasPermissionsBlock: boolean, environment: string | null }>} */
  const jobs = new Map();

  for (let i = jobsIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    const indent = leadingSpaces(line);

    if (inRunBlock) {
      if (trimmed !== "" && indent <= runBlockIndent) {
        inRunBlock = false;
      } else {
        if (currentJob) {
          jobs.get(currentJob).lines.push(line);
        }
        if (line.includes("${{")) {
          issues.push(`line ${i + 1} (${currentJob}): \`\${{ ... }}\` expression inside run block`);
        }
        continue;
      }
    }

    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (indent === 0) break;

    if (indent === 2 && /^[A-Za-z0-9_-]+:\s*$/.test(trimmed)) {
      currentJob = trimmed.slice(0, -1);
      inPermissions = false;
      jobs.set(currentJob, {
        lines: [],
        permissions: [],
        hasPermissionsBlock: false,
        environment: null,
      });
      continue;
    }

    if (currentJob) {
      jobs.get(currentJob).lines.push(line);
    }

    if (indent === 4 && /^environment:\s*(\S+)/.test(trimmed)) {
      const m = /^environment:\s*(\S+)/.exec(trimmed);
      if (currentJob && m) {
        jobs.get(currentJob).environment = m[1];
      }
    }

    if (indent === 4 && /^permissions:\s*(.*)$/.test(trimmed)) {
      const m = /^permissions:\s*(.*)$/.exec(trimmed);
      const inlinePerm = m ? stripYamlComment(m[1]).trim() : "";
      if (currentJob) {
        jobs.get(currentJob).hasPermissionsBlock = true;
      }
      if (inlinePerm === "write-all" || inlinePerm === "read-all") {
        issues.push(`line ${i + 1} (${currentJob}): disallowed broad permissions "${inlinePerm}"`);
      }
      inPermissions = inlinePerm === "";
      continue;
    }
    if (inPermissions && indent <= 4) {
      inPermissions = false;
    }
    if (inPermissions && indent === 6) {
      const m = /^([a-z-]+):\s*(\S+)/.exec(stripYamlComment(trimmed));
      if (m) {
        const [, scope, level] = m;
        if (currentJob) {
          jobs.get(currentJob).permissions.push(`${scope}: ${level}`);
        }
        if ((scope === "id-token" || scope === "attestations") && level === "write") {
          if (currentJob !== "attest") {
            issues.push(
              `line ${i + 1}: ${scope}: write is allowed only on job "attest", found on "${currentJob}"`,
            );
          }
        } else if (scope === "contents" && level === "write") {
          if (currentJob !== "publish-release") {
            issues.push(
              `line ${i + 1}: contents: write is allowed only on job "publish-release", found on "${currentJob}"`,
            );
          }
        } else if (level === "write") {
          issues.push(
            `line ${i + 1} (${currentJob}): disallowed write permission "${scope}: write"`,
          );
        }
      }
    }

    const usesMatch = /^(?:-\s+)?uses:\s*(.+)$/.exec(trimmed);
    if (usesMatch) {
      usesCount += 1;
      const spec = usesMatch[1].trim();
      const pinned = PINNED_USES_RE.exec(spec);
      if (!pinned) {
        issues.push(
          `line ${i + 1} (${currentJob}): action not pinned by 40-hex SHA + version comment: ${spec}`,
        );
      } else {
        const actionName = pinned[1];
        if (!ALLOWED_ACTIONS.has(actionName)) {
          issues.push(`line ${i + 1} (${currentJob}): disallowed action "${actionName}"`);
        }
        if (actionName === "actions/checkout") {
          let foundPersistFalse = false;
          for (let j = i + 1; j < lines.length; j += 1) {
            const next = lines[j];
            const nt = next.trim();
            if (nt === "" || nt.startsWith("#")) continue;
            if (leadingSpaces(next) <= indent) break;
            if (/^persist-credentials:\s*false\b/.test(nt)) {
              foundPersistFalse = true;
              break;
            }
          }
          if (!foundPersistFalse) {
            issues.push(
              `line ${i + 1} (${currentJob}): actions/checkout must set persist-credentials: false`,
            );
          }
        }
        if (actionName === "actions/setup-node") {
          for (let j = i + 1; j < lines.length; j += 1) {
            const next = lines[j];
            const nt = next.trim();
            if (nt === "" || nt.startsWith("#")) continue;
            if (leadingSpaces(next) <= indent) break;
            if (/^cache:\s*\S+/.test(stripYamlComment(nt))) {
              issues.push(
                `line ${j + 1} (${currentJob}): actions/setup-node must not enable cache in helpers workflow`,
              );
              break;
            }
          }
        }
      }
    }

    const runBlockMatch = /^(?:-\s+)?run:\s*[|>][+-]?\s*$/.exec(trimmed);
    if (runBlockMatch) {
      inRunBlock = true;
      runBlockIndent = indent;
      continue;
    }
    const runInlineMatch = /^(?:-\s+)?run:\s*(.+)$/.exec(trimmed);
    if (runInlineMatch && runInlineMatch[1].includes("${{")) {
      issues.push(
        `line ${i + 1} (${currentJob}): \`\${{ ... }}\` expression inside inline run command`,
      );
    }
  }

  if (usesCount === 0) {
    issues.push("no `uses:` actions found in workflow");
  }

  // 5. Minimal per-job permissions check across all jobs
  for (const [name, info] of jobs.entries()) {
    if (!info.hasPermissionsBlock) {
      issues.push(`job "${name}" is missing an explicit \`permissions:\` block`);
    }
    if ((name.startsWith("build-") || name.startsWith("test-")) && info.hasPermissionsBlock) {
      const unexpected = info.permissions.filter((p) => p !== "contents: read");
      if (info.permissions.length === 0 || unexpected.length > 0) {
        issues.push(
          `job "${name}" must hold only \`contents: read\`, found: [${info.permissions.join(", ")}]`,
        );
      }
    }
  }

  // 6. Windows unsigned release prep invariants (RFC 0027)
  const winBuild = jobs.get("build-windows-x64");
  if (!winBuild) {
    issues.push('missing required job "build-windows-x64" for unsigned Windows helper build');
  } else {
    const winBody = winBuild.lines.join("\n");
    if (!/^\s*runs-on:\s*windows-latest\s*$/m.test(winBody)) {
      issues.push('job "build-windows-x64" must run on windows-latest');
    }
    if (!/cargo test --locked\b/.test(winBody)) {
      issues.push('job "build-windows-x64" must run `cargo test --locked`');
    }
    if (
      !/cargo build --release --locked\b[^\n]*--bin browxai-desktop-helper/.test(winBody) ||
      !/\/BREPRO\b/.test(winBody)
    ) {
      issues.push(
        'job "build-windows-x64" must run reproducible `cargo build --release --locked` with `/BREPRO` for browxai-desktop-helper',
      );
    }
    if (!/Get-FileHash\s+-Algorithm\s+SHA256/.test(winBody)) {
      issues.push('job "build-windows-x64" must compute SHA-256 digests');
    }
    if (
      !winBody.includes("name: helper-win32-x64-unsigned") ||
      !winBody.includes("dist-helpers/browxai-desktop-helper-win32-x64-unsigned.exe") ||
      !winBody.includes("dist-helpers/browxai-desktop-helper-win32-x64-unsigned.zip")
    ) {
      issues.push(
        'job "build-windows-x64" must upload unsigned Windows exe and archive under `helper-win32-x64-unsigned`',
      );
    }
  }

  const attestJob = jobs.get("attest");
  if (!attestJob) {
    issues.push('missing required job "attest"');
  } else {
    const attestBody = attestJob.lines.join("\n");
    if (!/needs:\s*\[[^\]]*\bbuild-windows-x64\b[^\]]*\]/.test(attestBody)) {
      issues.push('job "attest" must depend on "build-windows-x64"');
    }
    if (
      !attestBody.includes("name: helper-win32-x64-unsigned") ||
      !attestBody.includes("release-assets/browxai-desktop-helper-win32-x64-unsigned.exe") ||
      !attestBody.includes("release-assets/browxai-desktop-helper-win32-x64-unsigned.zip")
    ) {
      issues.push('job "attest" must download and attest the unsigned Windows helper assets');
    }
  }

  const publishJob = jobs.get("publish-release");
  if (!publishJob) {
    issues.push('missing required job "publish-release"');
  } else {
    if (publishJob.environment !== "release") {
      issues.push('job "publish-release" must target `environment: release`');
    }
    const pubBody = publishJob.lines.join("\n");
    if (!pubBody.includes("name: helper-win32-x64-unsigned")) {
      issues.push('job "publish-release" must download `helper-win32-x64-unsigned`');
    }
    if (
      !pubBody.includes("SHA256SUMS.txt") ||
      !pubBody.includes("browxai-desktop-helper-win32-x64-unsigned.exe") ||
      !pubBody.includes("browxai-desktop-helper-win32-x64-unsigned.zip")
    ) {
      issues.push(
        'job "publish-release" must include the unsigned Windows helper assets in SHA256SUMS.txt and release uploads',
      );
    }
    if (
      !pubBody.includes("scripts/render-helper-pins-snippet.mjs") ||
      !pubBody.includes("--win32-x64-unsigned")
    ) {
      issues.push(
        'job "publish-release" must generate the HELPER_PINS snippet via `scripts/render-helper-pins-snippet.mjs` with `--win32-x64-unsigned`',
      );
    }
  }

  return issues;
}

const isMain =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  const wfPath = join(root, ".github", "workflows", "helpers.yml");
  const text = readFileSync(wfPath, "utf8");
  const issues = validateHelpersWorkflow(text);
  if (issues.length > 0) {
    console.error("check-helpers-workflow: FAILED:");
    for (const issue of issues) console.error(`  - ${issue}`);
    process.exit(1);
  }
  console.log("check-helpers-workflow: .github/workflows/helpers.yml ok");
}
