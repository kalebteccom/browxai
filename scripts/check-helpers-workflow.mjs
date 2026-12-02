#!/usr/bin/env node
// Static safety guard for `.github/workflows/helpers.yml`.
//
// Enforces:
//   - Triggered ONLY on `push.tags` matching `helpers-v*` (never pull_request,
//     never branches, never workflow_dispatch).
//   - Top-level `permissions: {}`.
//   - Every `uses:` action is from the allowlist (actions already in release.yml
//     plus actions/attest-build-provenance) and pinned by a 40-hex commit SHA
//     with a version comment.
//   - Every `actions/checkout` sets `persist-credentials: false`.
//   - `id-token: write` and `attestations: write` appear ONLY on the `attest` job.
//   - `contents: write` appears ONLY on the `publish-release` job.
//   - No `npm publish` / `pnpm publish`, no custom secrets (`secrets.*`), and no
//     `${{ ... }}` template interpolation inside `run:` shell scripts.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_ACTIONS = new Set([
  "actions/checkout",
  "actions/upload-artifact",
  "actions/download-artifact",
  "actions/attest-build-provenance",
  "softprops/action-gh-release",
]);

const PINNED_USES_RE =
  /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([0-9a-f]{40})\s+#\s+v[0-9]+\.[0-9]+\.[0-9]+$/;

function leadingSpaces(line) {
  let i = 0;
  while (i < line.length && line[i] === " ") i += 1;
  return i;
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

  // 3. No npm/pnpm publish, no custom secrets
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const code = line.replace(/#.*$/, "");
    if (/\b(?:npm|pnpm)\s+publish\b/.test(code)) {
      issues.push(`line ${i + 1}: helpers workflow must never run npm/pnpm publish`);
    }
    if (/\bsecrets\./.test(code)) {
      issues.push(`line ${i + 1}: helpers workflow must not reference repository secrets`);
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

  for (let i = jobsIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    const indent = leadingSpaces(line);

    if (inRunBlock) {
      if (trimmed !== "" && indent <= runBlockIndent) {
        inRunBlock = false;
      } else {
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
      continue;
    }

    if (indent === 4 && /^permissions:\s*$/.test(trimmed)) {
      inPermissions = true;
      continue;
    }
    if (inPermissions && indent <= 4) {
      inPermissions = false;
    }
    if (inPermissions && indent === 6) {
      const m = /^([a-z-]+):\s*(\S+)/.exec(trimmed);
      if (m) {
        const [, scope, level] = m;
        if ((scope === "id-token" || scope === "attestations") && level === "write") {
          if (currentJob !== "attest") {
            issues.push(
              `line ${i + 1}: ${scope}: write is allowed only on job "attest", found on "${currentJob}"`,
            );
          }
        }
        if (scope === "contents" && level === "write") {
          if (currentJob !== "publish-release") {
            issues.push(
              `line ${i + 1}: contents: write is allowed only on job "publish-release", found on "${currentJob}"`,
            );
          }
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
