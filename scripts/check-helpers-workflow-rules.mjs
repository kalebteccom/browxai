// Static content, trigger, environment, and permission rules for
// `.github/workflows/helpers.yml`, used by `scripts/check-helpers-workflow.mjs`.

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

export function isPlainObject(value) {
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

export function checkEnvMap(envObj, location, issues) {
  if (!isPlainObject(envObj)) return;
  for (const [k, v] of Object.entries(envObj)) {
    if (/^BROWX_REQUIRE_LIVE_TPM$/i.test(k) && !isFalsyTpmEnvValue(v)) {
      issues.push(
        `${location}: env.${k} must not be set to a truthy value (${JSON.stringify(v)}) on GitHub-hosted runners`,
      );
    }
  }
}

export function walkParsedTree(node, path, issues) {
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

export function scanRawLines(text, issues) {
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
}

export function validateTriggerBlock(parsed, issues) {
  const onBlock = parsed.on;
  if (!isPlainObject(onBlock)) {
    issues.push("missing or non-mapping top-level `on:` trigger block");
    return;
  }
  const events = Object.keys(onBlock);
  if (events.length !== 1 || events[0] !== "push") {
    issues.push(`workflow must trigger ONLY on push, found events: [${events.join(", ")}]`);
  }
  const pushBlock = onBlock.push;
  if (!isPlainObject(pushBlock)) {
    issues.push("push trigger must be a mapping with `tags:`");
    return;
  }
  const pushKeys = Object.keys(pushBlock);
  if (pushKeys.length !== 1 || pushKeys[0] !== "tags") {
    issues.push(`push trigger must filter ONLY on tags, found: [${pushKeys.join(", ")}]`);
  }
  const tags = pushBlock.tags;
  if (!Array.isArray(tags) || tags.length === 0) {
    issues.push("push.tags list is empty");
    return;
  }
  for (const tag of tags) {
    if (typeof tag !== "string" || !tag.startsWith("helpers-v")) {
      issues.push(`push.tags entry "${String(tag)}" must start with "helpers-v"`);
    }
  }
}

export function normalizeNeeds(needs) {
  if (typeof needs === "string") return [needs];
  if (Array.isArray(needs)) return needs.filter((n) => typeof n === "string");
  return [];
}

export function jobReaches(jobName, target, jobsObj, visited = new Set()) {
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

export function getEnvironmentName(envField) {
  if (typeof envField === "string") return envField;
  if (isPlainObject(envField) && typeof envField.name === "string") return envField.name;
  return null;
}

export function validateJobPermissions(jobName, job, issues) {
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
