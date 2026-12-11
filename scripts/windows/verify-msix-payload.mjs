#!/usr/bin/env node
// MSIX staged payload auditor and deterministic SHA-256 manifest verifier
// (RFC 0028 sections 7.1, 7.2, 8.2, 8.3).
//
// Enforces:
//   - Zero symlinks / reparse points anywhere in the staged tree (including node_modules)
//   - Zero WebView2 files (*WebView2*, WebView2Loader*)
//   - Strict native binary allowlist for .exe, .dll, and .node files
//   - Zero signing/certificate/secret files (*.pfx, *.cer, *.p12, *.snk, *.pem, *.key, .env, ...)
//   - Required MSIX layout files present and non-empty (including browxai-desktop-helper.exe)
//   - Strict XML-parsed AppxManifest.xml invariants (zero DTD/ENTITY, strictly rescap:runFullTrust,
//     exact Extension Category allowlist, zero FileSystemWriteVirtualization/unvirtualizedResources/
//     allowElevation, StartupTask Enabled="false", exact AppExecutionAlias target, identity checks)
//   - Deterministic sorted per-file SHA-256 manifest generation and fail-closed verification
//
// Usage:
//   node scripts/windows/verify-msix-payload.mjs --stage <dir> [--write-manifest <file>] [--require-placeholder-identity | --release-mode]
//   node scripts/windows/verify-msix-payload.mjs --stage <dir> --verify-manifest <file> [--release-mode]

import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** Canonical POSIX relative path of the required desktop helper binary inside the MSIX tree. */
export const STAGED_DESKTOP_HELPER_REL_PATH = "Resources/helpers/browxai-desktop-helper.exe";

export const REQUIRED_STAGED_FILES = [
  "AppxManifest.xml",
  "Browxai.App.exe",
  "Assets/Square44x44Logo.png",
  "Assets/Square150x150Logo.png",
  "Assets/StoreLogo.png",
  "Resources/node/node.exe",
  "Resources/node/node-LICENSE",
  "Resources/app/package.json",
  "Resources/app/dist/cli.js",
  "Resources/bin/browxai.exe",
  STAGED_DESKTOP_HELPER_REL_PATH,
  "Resources/THIRD_PARTY_NOTICES.md",
  "Resources/sbom.cdx.json",
];

export const ALLOWED_STAGED_EXES = new Set([
  "Browxai.App.exe",
  "Resources/node/node.exe",
  "Resources/bin/browxai.exe",
  STAGED_DESKTOP_HELPER_REL_PATH,
]);

export const ALLOWED_STAGED_NODE_ADDONS = new Set([]);

export const ALLOWED_EXTENSION_CATEGORIES = new Set([
  "windows.startupTask",
  "windows.appExecutionAlias",
]);

const ALLOWED_ROOT_DLL_PATTERNS = [
  /^Browxai\.(App|Core|Platform\.Windows)\.dll$/,
  /^WinRT\.Runtime\.dll$/,
  /^Microsoft\.WinUI\.dll$/,
  /^Microsoft\.Windows\.SDK\.NET\.dll$/,
  /^Microsoft\.InteractiveExperiences\.Projection\.dll$/,
  /^Microsoft\.WindowsAppRuntime(\.[A-Za-z0-9]+)*\.dll$/,
  /^Microsoft\.WindowsAppSDK(\.[A-Za-z0-9]+)*\.dll$/,
  /^Microsoft\.Windows\.(ApplicationModel|AppLifecycle|AppNotifications|Globalization|Management|PushNotifications|Security|Storage|System|Workloads)(\.[A-Za-z0-9]+)*\.dll$/,
  /^Microsoft\.(UI|Graphics)(\.[A-Za-z0-9]+)*\.dll$/,
  /^Microsoft\.Internal\.FrameworkUdk\.dll$/,
  /^System\.[A-Za-z0-9.]+\.dll$/,
  /^(vcruntime140(_1)?|msvcp140(_1|_2|_atomic_wait|_codecvt_ids)?|concrt140)\.dll$/i,
];

const ALLOWED_LOCALE_SATELLITE_DLL_RE = /^(en-US|es-ES)\/Browxai\.[A-Za-z0-9.]+\.resources\.dll$/;
const ALLOWED_NATIVE_RUNTIME_DLL_PREFIX = "runtimes/win-x64/native/";

const FORBIDDEN_SECRET_OR_SIGNING_FILE_RE =
  /(\.(pfx|cer|p12|snk|key|pem|spc|pvk)$|^\.env(\..+)?$|^\.npmrc$|^\.netrc$|^id_rsa|^credentials\.json$|^secrets\.json$|\.storageState\.json$)/i;

const FORBIDDEN_WEBVIEW_RE = /webview2/i;

const FORBIDDEN_DIST_ENTRY_RE =
  /(\.map$|\.test\.|\.spec\.|^__tests__$|^__fixtures__$|^node_modules$)/i;

const BANNED_LIFECYCLE_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preuninstall",
  "uninstall",
  "postuninstall",
];

const SHA256_LINE_RE = /^([0-9a-f]{64}) {2}(.+)$/;
const SYNTHETIC_MSFT_PFN_SUFFIX_RE = /8wekyb3d8bbwe/i;

const APPX_FOUNDATION_NS = "http://schemas.microsoft.com/appx/manifest/foundation/windows10";
const APPX_RESCAP_NS =
  "http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities";

const XML_MAX_BYTES = 256 * 1024;
const XML_MAX_DEPTH = 32;
const XML_MAX_ELEMENTS = 1000;
const XML_QNAME_RE = /^[A-Za-z_][A-Za-z0-9._-]*(?::[A-Za-z_][A-Za-z0-9._-]*)?$/;

const FORBIDDEN_EXTENSION_LOCAL_NAMES = new Set([
  "protocol",
  "fulltrustprocess",
  "comserver",
  "appextension",
  "appservice",
]);

function isAllowedStagedDll(relPath) {
  if (FORBIDDEN_WEBVIEW_RE.test(relPath)) return false;
  if (ALLOWED_LOCALE_SATELLITE_DLL_RE.test(relPath)) return true;
  if (relPath.startsWith(ALLOWED_NATIVE_RUNTIME_DLL_PREFIX)) {
    const rest = relPath.slice(ALLOWED_NATIVE_RUNTIME_DLL_PREFIX.length);
    if (rest.includes("/")) return false;
    return ALLOWED_ROOT_DLL_PATTERNS.some((re) => re.test(rest));
  }
  if (relPath.includes("/")) return false;
  return ALLOWED_ROOT_DLL_PATTERNS.some((re) => re.test(relPath));
}

function decodeXmlEntities(raw, context) {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch !== "&") {
      out += ch;
      i += 1;
      continue;
    }
    const semi = raw.indexOf(";", i + 1);
    if (semi === -1) {
      throw new Error(`unterminated XML entity in ${context}`);
    }
    const ref = raw.slice(i + 1, semi);
    if (ref === "amp") out += "&";
    else if (ref === "lt") out += "<";
    else if (ref === "gt") out += ">";
    else if (ref === "quot") out += '"';
    else if (ref === "apos") out += "'";
    else if (/^#[0-9]+$/.test(ref)) {
      const cp = Number.parseInt(ref.slice(1), 10);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw new Error(`invalid numeric XML character reference "&${ref};"`);
      }
      out += String.fromCodePoint(cp);
    } else if (/^#x[0-9a-fA-F]+$/.test(ref)) {
      const cp = Number.parseInt(ref.slice(2), 16);
      if (!Number.isFinite(cp) || cp <= 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        throw new Error(`invalid hex XML character reference "&${ref};"`);
      }
      out += String.fromCodePoint(cp);
    } else {
      throw new Error(`disallowed or unknown XML entity "&${ref};" in ${context}`);
    }
    i = semi + 1;
  }
  return out;
}

/**
 * Strict, bounded, zero-dependency recursive-descent XML parser for AppxManifest.xml.
 * Refuses DTD, ENTITY declarations, CDATA, non-xml processing instructions,
 * duplicate attributes, undeclared namespace prefixes, and excessive depth/size.
 */
export function parseXmlStrict(input) {
  if (typeof input !== "string") {
    throw new Error("XML input must be a string");
  }
  if (Buffer.byteLength(input, "utf8") > XML_MAX_BYTES) {
    throw new Error(`XML exceeds maximum allowed size (${XML_MAX_BYTES} bytes)`);
  }
  if (input.includes("\0")) {
    throw new Error("XML contains null byte");
  }

  const src = input.startsWith("\uFEFF") ? input.slice(1) : input;
  const len = src.length;
  let pos = 0;
  let elementCount = 0;

  function isWs(ch) {
    return ch === " " || ch === "\t" || ch === "\r" || ch === "\n";
  }

  function skipWs() {
    while (pos < len && isWs(src[pos])) pos += 1;
  }

  function skipComment() {
    if (!src.startsWith("<!--", pos)) return false;
    const end = src.indexOf("-->", pos + 4);
    if (end === -1) throw new Error("unterminated XML comment");
    const body = src.slice(pos + 4, end);
    if (body.includes("--")) {
      throw new Error('XML comment must not contain "--"');
    }
    pos = end + 3;
    return true;
  }

  function readName() {
    const start = pos;
    while (pos < len && /[A-Za-z0-9._:-]/.test(src[pos])) pos += 1;
    const name = src.slice(start, pos);
    if (!XML_QNAME_RE.test(name)) {
      throw new Error(`invalid XML name at offset ${start}: "${name}"`);
    }
    return name;
  }

  function readQuotedValue(attrName) {
    const quote = src[pos];
    if (quote !== '"' && quote !== "'") {
      throw new Error(`expected quoted value for attribute "${attrName}" at offset ${pos}`);
    }
    pos += 1;
    const start = pos;
    while (pos < len && src[pos] !== quote) {
      if (src[pos] === "<") {
        throw new Error(`unescaped "<" inside attribute "${attrName}"`);
      }
      pos += 1;
    }
    if (pos >= len) {
      throw new Error(`unterminated attribute "${attrName}"`);
    }
    const raw = src.slice(start, pos);
    pos += 1;
    return decodeXmlEntities(raw, `attribute "${attrName}"`);
  }

  function parseProlog() {
    skipWs();
    if (src.startsWith("<?xml", pos) && (isWs(src[pos + 5] ?? "") || src[pos + 5] === "?")) {
      const end = src.indexOf("?>", pos + 5);
      if (end === -1) throw new Error("unterminated XML declaration");
      pos = end + 2;
    }
    while (pos < len) {
      skipWs();
      if (skipComment()) continue;
      if (src.startsWith("<!", pos)) {
        throw new Error("XML DTD, ENTITY, and declaration directives are forbidden");
      }
      if (src.startsWith("<?", pos)) {
        throw new Error("XML processing instructions are forbidden");
      }
      break;
    }
  }

  function parseElement(depth, inheritedNs) {
    if (depth > XML_MAX_DEPTH) {
      throw new Error(`XML nesting depth exceeds maximum (${XML_MAX_DEPTH})`);
    }
    elementCount += 1;
    if (elementCount > XML_MAX_ELEMENTS) {
      throw new Error(`XML element count exceeds maximum (${XML_MAX_ELEMENTS})`);
    }
    if (src[pos] !== "<") {
      throw new Error(`expected "<" at offset ${pos}`);
    }
    pos += 1;
    const tag = readName();
    const rawAttrs = new Map();
    const nsMap = new Map(inheritedNs);

    while (pos < len) {
      const beforeWs = pos;
      skipWs();
      if (src.startsWith("/>", pos) || src[pos] === ">") break;
      if (pos === beforeWs) {
        throw new Error(`expected whitespace before attribute in <${tag}> at offset ${pos}`);
      }
      const attrName = readName();
      if (rawAttrs.has(attrName)) {
        throw new Error(`duplicate attribute "${attrName}" on <${tag}>`);
      }
      skipWs();
      if (src[pos] !== "=") {
        throw new Error(`expected "=" after attribute "${attrName}" on <${tag}>`);
      }
      pos += 1;
      skipWs();
      const attrVal = readQuotedValue(attrName);
      rawAttrs.set(attrName, attrVal);
      if (attrName === "xmlns") {
        nsMap.set("", attrVal);
      } else if (attrName.startsWith("xmlns:")) {
        const prefix = attrName.slice("xmlns:".length);
        if (!prefix) throw new Error(`empty xmlns prefix on <${tag}>`);
        nsMap.set(prefix, attrVal);
      }
    }

    const colonIdx = tag.indexOf(":");
    const prefix = colonIdx === -1 ? "" : tag.slice(0, colonIdx);
    const localName = colonIdx === -1 ? tag : tag.slice(colonIdx + 1);
    if (prefix && !nsMap.has(prefix)) {
      throw new Error(`undeclared XML namespace prefix "${prefix}" on <${tag}>`);
    }
    const ns = nsMap.get(prefix) ?? "";

    const attrs = {};
    for (const [k, v] of rawAttrs.entries()) {
      const cIdx = k.indexOf(":");
      if (cIdx !== -1) {
        const aPrefix = k.slice(0, cIdx);
        if (aPrefix !== "xmlns" && aPrefix !== "xml" && !nsMap.has(aPrefix)) {
          throw new Error(`undeclared XML attribute namespace prefix "${aPrefix}" on "${k}"`);
        }
      }
      attrs[k] = v;
    }

    if (src.startsWith("/>", pos)) {
      pos += 2;
      return { tag, prefix, localName, ns, attrs, children: [], text: "" };
    }
    if (src[pos] !== ">") {
      throw new Error(`unterminated start tag <${tag}> at offset ${pos}`);
    }
    pos += 1;

    const children = [];
    const textParts = [];

    while (pos < len) {
      if (src.startsWith("</", pos)) {
        pos += 2;
        const closeTag = readName();
        skipWs();
        if (src[pos] !== ">") {
          throw new Error(`expected ">" closing </${closeTag}> at offset ${pos}`);
        }
        pos += 1;
        if (closeTag !== tag) {
          throw new Error(`mismatched closing tag </${closeTag}> for <${tag}>`);
        }
        return {
          tag,
          prefix,
          localName,
          ns,
          attrs,
          children,
          text: textParts.join(""),
        };
      }
      if (skipComment()) continue;
      if (src.startsWith("<!", pos)) {
        throw new Error("XML DTD, ENTITY, or CDATA directives are forbidden");
      }
      if (src.startsWith("<?", pos)) {
        throw new Error("XML processing instructions are forbidden");
      }
      if (src[pos] === "<") {
        children.push(parseElement(depth + 1, nsMap));
        continue;
      }
      const start = pos;
      while (pos < len && src[pos] !== "<") pos += 1;
      const chunk = src.slice(start, pos);
      if (chunk.includes("]]>")) {
        throw new Error('illegal "]]>" sequence in XML text content');
      }
      textParts.push(decodeXmlEntities(chunk, `text inside <${tag}>`));
    }

    throw new Error(`unclosed XML element <${tag}>`);
  }

  parseProlog();
  if (pos >= len || src[pos] !== "<") {
    throw new Error("XML document has no root element");
  }
  const root = parseElement(1, new Map());
  while (pos < len) {
    skipWs();
    if (skipComment()) continue;
    if (pos < len) {
      throw new Error(`unexpected trailing content after </${root.tag}> at offset ${pos}`);
    }
  }
  return root;
}

function walkXml(node, visitor) {
  visitor(node);
  for (const child of node.children) {
    walkXml(child, visitor);
  }
}

function isPlaceholderIdentityName(name) {
  return name === "Kalebtec.Browxai.Placeholder" || /\.placeholder$/i.test(name);
}

function isPlaceholderIdentityPublisher(publisher) {
  return publisher === "CN=PlaceholderPublisher" || /placeholder/i.test(publisher);
}

function isPlaceholderPublisherDisplayName(displayName) {
  return /placeholder/i.test(displayName);
}

/**
 * Audit an AppxManifest.xml document for RFC 0028 security invariants using
 * a strict recursive-descent XML parser.
 * Returns an array of failure descriptions (empty means valid).
 */
export function auditAppxManifestXml(xmlText, opts = {}) {
  const errors = [];
  if (opts.requirePlaceholderIdentity && opts.releaseMode) {
    errors.push("--require-placeholder-identity and --release-mode cannot be combined");
  }

  if (FORBIDDEN_WEBVIEW_RE.test(xmlText)) {
    errors.push("AppxManifest.xml must not reference WebView2");
  }
  if (SYNTHETIC_MSFT_PFN_SUFFIX_RE.test(xmlText)) {
    errors.push("AppxManifest.xml must not contain synthetic Microsoft package family suffixes");
  }

  let root;
  try {
    root = parseXmlStrict(xmlText);
  } catch (err) {
    errors.push(
      `AppxManifest.xml parse error: ${err instanceof Error ? err.message : String(err)}`,
    );
    return errors;
  }

  if (root.localName !== "Package" || root.ns !== APPX_FOUNDATION_NS) {
    errors.push(
      `AppxManifest.xml root must be <Package> in namespace ${APPX_FOUNDATION_NS} (got <${root.tag}>)`,
    );
  }

  // Global AST sweep for forbidden elements, virtualization bypasses, and elevation flags.
  const allExtensions = [];
  const allCapabilities = [];
  let sawVirtualizationBypass = false;
  let sawAllowElevation = false;
  let sawUnvirtualizedResources = false;

  walkXml(root, (node) => {
    const lowerLocal = node.localName.toLowerCase();
    if (lowerLocal === "filesystemwritevirtualization") {
      sawVirtualizationBypass = true;
    }
    if (lowerLocal === "extension") {
      allExtensions.push(node);
    }
    if (
      lowerLocal === "capability" ||
      lowerLocal === "devicecapability" ||
      lowerLocal === "customcapability"
    ) {
      allCapabilities.push(node);
    }
    if (FORBIDDEN_EXTENSION_LOCAL_NAMES.has(lowerLocal)) {
      errors.push(`AppxManifest.xml declares forbidden extension element <${node.tag}>`);
    }

    const combinedText = [
      node.tag,
      node.text,
      ...Object.entries(node.attrs).flatMap(([k, v]) => [k, v]),
    ].join(" ");
    if (/filesystemwritevirtualization/i.test(combinedText)) {
      sawVirtualizationBypass = true;
    }
    if (/allowelevation/i.test(combinedText)) {
      sawAllowElevation = true;
    }
    if (/unvirtualizedresources/i.test(combinedText)) {
      sawUnvirtualizedResources = true;
    }
  });

  if (sawVirtualizationBypass) {
    errors.push(
      "AppxManifest.xml must not declare FileSystemWriteVirtualization (accept MSIX AppData virtualization without bypass)",
    );
  }
  if (sawAllowElevation) {
    errors.push("AppxManifest.xml must not declare allowElevation");
  }
  if (sawUnvirtualizedResources) {
    errors.push("AppxManifest.xml must not request unvirtualizedResources");
  }

  // Identity & PublisherDisplayName checks
  const identities = root.children.filter(
    (c) => c.localName === "Identity" && c.ns === APPX_FOUNDATION_NS,
  );
  const propertiesNodes = root.children.filter(
    (c) => c.localName === "Properties" && c.ns === APPX_FOUNDATION_NS,
  );
  const pubDisplayNode =
    propertiesNodes.length === 1
      ? propertiesNodes[0].children.find(
          (c) => c.localName === "PublisherDisplayName" && c.ns === APPX_FOUNDATION_NS,
        )
      : undefined;
  const publisherDisplayName = pubDisplayNode ? pubDisplayNode.text.trim() : "";

  if (identities.length !== 1) {
    errors.push(`AppxManifest.xml must contain exactly one <Identity> (got ${identities.length})`);
  } else {
    const idAttrs = identities[0].attrs;
    const name = (idAttrs.Name ?? "").trim();
    const publisher = (idAttrs.Publisher ?? "").trim();
    const version = (idAttrs.Version ?? "").trim();
    const arch = (idAttrs.ProcessorArchitecture ?? "").trim();

    if (!name) errors.push("AppxManifest.xml Identity is missing Name");
    if (!publisher || !publisher.startsWith("CN=")) {
      errors.push("AppxManifest.xml Identity Publisher must start with CN=");
    }
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(version)) {
      errors.push(`AppxManifest.xml Identity Version must be 4-part numeric (got "${version}")`);
    }
    if (arch !== "x64") {
      errors.push(`AppxManifest.xml ProcessorArchitecture must be x64 (got "${arch}")`);
    }

    const placeholderName = isPlaceholderIdentityName(name);
    const placeholderPub = isPlaceholderIdentityPublisher(publisher);
    const placeholderVersion = version === "0.0.0.0";
    const placeholderDisplay = isPlaceholderPublisherDisplayName(publisherDisplayName);

    if (placeholderName !== placeholderPub) {
      errors.push(
        `AppxManifest.xml has mixed placeholder and release Identity (Name="${name}", Publisher="${publisher}")`,
      );
    }
    if (!placeholderName && !placeholderPub && publisherDisplayName && placeholderDisplay) {
      errors.push(
        `AppxManifest.xml mixes release Identity with placeholder PublisherDisplayName "${publisherDisplayName}"`,
      );
    }

    if (opts.requirePlaceholderIdentity) {
      if (name !== "Kalebtec.Browxai.Placeholder") {
        errors.push(`expected placeholder Identity Name, got "${name}"`);
      }
      if (publisher !== "CN=PlaceholderPublisher") {
        errors.push(`expected placeholder Identity Publisher, got "${publisher}"`);
      }
    }

    if (opts.releaseMode) {
      if (placeholderName) {
        errors.push(`release mode refuses placeholder Identity Name "${name}"`);
      }
      if (placeholderPub) {
        errors.push(`release mode refuses placeholder Identity Publisher "${publisher}"`);
      }
      if (placeholderVersion) {
        errors.push('release mode refuses placeholder Identity Version "0.0.0.0"');
      }
      if (!publisherDisplayName || placeholderDisplay) {
        errors.push(
          `release mode refuses missing or placeholder PublisherDisplayName "${publisherDisplayName}"`,
        );
      }
    }
  }

  // Application check
  const applicationsBlocks = root.children.filter(
    (c) => c.localName === "Applications" && c.ns === APPX_FOUNDATION_NS,
  );
  const apps =
    applicationsBlocks.length === 1
      ? applicationsBlocks[0].children.filter(
          (c) => c.localName === "Application" && c.ns === APPX_FOUNDATION_NS,
        )
      : [];
  if (apps.length !== 1 || apps[0].attrs.Executable !== "Browxai.App.exe") {
    errors.push(
      'AppxManifest.xml must declare exactly one <Application> targeting Executable="Browxai.App.exe"',
    );
  }

  // Extension Category allowlist + StartupTask & AppExecutionAlias checks
  const startupExtensions = [];
  const aliasExtensions = [];
  for (const ext of allExtensions) {
    const category = (ext.attrs.Category ?? "").trim();
    if (!category || !ALLOWED_EXTENSION_CATEGORIES.has(category)) {
      errors.push(
        `AppxManifest.xml declares disallowed Extension Category "${category || "(missing)"}" (allowed: ${[...ALLOWED_EXTENSION_CATEGORIES].join(", ")})`,
      );
      continue;
    }
    if (category === "windows.startupTask") startupExtensions.push(ext);
    if (category === "windows.appExecutionAlias") aliasExtensions.push(ext);
  }

  if (startupExtensions.length !== 1) {
    errors.push(
      `AppxManifest.xml must declare exactly one windows.startupTask Extension (got ${startupExtensions.length})`,
    );
  } else {
    const startupExt = startupExtensions[0];
    if (startupExt.attrs.Executable !== "Browxai.App.exe") {
      errors.push(
        `AppxManifest.xml StartupTask Extension Executable must be "Browxai.App.exe" (got "${startupExt.attrs.Executable ?? ""}")`,
      );
    }
    const tasks = startupExt.children.filter((c) => c.localName === "StartupTask");
    if (tasks.length !== 1) {
      errors.push("AppxManifest.xml windows.startupTask Extension must contain one StartupTask");
    } else {
      const task = tasks[0];
      if (task.attrs.TaskId !== "BrowxaiStartupTask") {
        errors.push('AppxManifest.xml StartupTask TaskId must be "BrowxaiStartupTask"');
      }
      if (task.attrs.Enabled !== "false") {
        errors.push('AppxManifest.xml StartupTask must default to Enabled="false"');
      }
    }
  }

  if (aliasExtensions.length !== 1) {
    errors.push(
      `AppxManifest.xml must declare exactly one windows.appExecutionAlias Extension (got ${aliasExtensions.length})`,
    );
  } else {
    const aliasExt = aliasExtensions[0];
    if (aliasExt.attrs.Executable !== "Resources\\bin\\browxai.exe") {
      errors.push(
        `AppxManifest.xml AppExecutionAlias Executable must be "Resources\\bin\\browxai.exe" (got "${aliasExt.attrs.Executable ?? ""}")`,
      );
    }
    const aliasContainers = aliasExt.children.filter((c) => c.localName === "AppExecutionAlias");
    const aliases = aliasContainers.flatMap((c) =>
      c.children.filter((x) => x.localName === "ExecutionAlias"),
    );
    if (
      aliasContainers.length !== 1 ||
      aliases.length !== 1 ||
      aliases[0].attrs.Alias !== "browxai.exe"
    ) {
      errors.push(
        'AppxManifest.xml must declare strictly one ExecutionAlias "browxai.exe" targeting "Resources\\bin\\browxai.exe"',
      );
    }
  }

  // Capabilities check (counts both self-closing and non-self-closing elements anywhere in tree)
  const capBlocks = root.children.filter(
    (c) => c.localName === "Capabilities" && c.ns === APPX_FOUNDATION_NS,
  );
  if (capBlocks.length !== 1) {
    errors.push(
      `AppxManifest.xml must contain exactly one <Capabilities> (got ${capBlocks.length})`,
    );
  } else {
    const extraNonCapChildren = capBlocks[0].children.filter((c) => {
      const low = c.localName.toLowerCase();
      return low !== "capability" && low !== "devicecapability" && low !== "customcapability";
    });
    for (const child of extraNonCapChildren) {
      errors.push(`unexpected element inside <Capabilities>: <${child.tag}>`);
    }
  }

  const declared = allCapabilities.map((c) => `${c.tag}:${c.attrs.Name ?? ""}`);
  if (
    allCapabilities.length !== 1 ||
    allCapabilities[0].localName !== "Capability" ||
    allCapabilities[0].ns !== APPX_RESCAP_NS ||
    allCapabilities[0].attrs.Name !== "runFullTrust"
  ) {
    errors.push(
      `AppxManifest.xml must declare strictly rescap:Capability Name="runFullTrust" only (got: ${declared.join(", ") || "none"})`,
    );
  }

  return errors;
}

function walkStageTree(rootDir) {
  const files = [];
  const symlinks = [];
  const dirs = [];

  function visit(currentDir) {
    const entries = readdirSync(currentDir).sort();
    for (const name of entries) {
      const full = join(currentDir, name);
      const relPath = relative(rootDir, full).split("\\").join("/");
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) {
        symlinks.push(relPath);
        continue;
      }
      if (stat.isDirectory()) {
        dirs.push(relPath);
        visit(full);
      } else if (stat.isFile()) {
        files.push({ relPath, full, size: stat.size });
      }
    }
  }

  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error("stage path must be a real directory (not a symlink)");
  }
  visit(rootDir);
  return { files, symlinks, dirs };
}

function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * Audit a staged MSIX payload tree against all RFC 0028 W5 security gates.
 */
export function auditStagedMsixTree(stageDir, opts = {}) {
  const errors = [];
  const root = resolve(stageDir);
  let walked;
  try {
    walked = walkStageTree(root);
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
      fileCount: 0,
    };
  }

  for (const link of walked.symlinks) {
    errors.push(`symlink / reparse point forbidden in staged tree: ${link}`);
  }

  const fileSet = new Set(walked.files.map((f) => f.relPath));

  for (const required of REQUIRED_STAGED_FILES) {
    if (!fileSet.has(required)) {
      errors.push(`missing required staged file: ${required}`);
    }
  }

  for (const dir of walked.dirs) {
    if (dir === "Resources/app/node_modules/.pnpm") {
      errors.push("unhoisted pnpm store directory forbidden: Resources/app/node_modules/.pnpm");
    }
    if (dir.startsWith("Resources/app/dist/")) {
      const seg = basename(dir);
      if (FORBIDDEN_DIST_ENTRY_RE.test(seg)) {
        errors.push(`forbidden directory in staged dist: ${dir}`);
      }
    }
  }

  for (const { relPath, size } of walked.files) {
    const name = basename(relPath);
    if (FORBIDDEN_WEBVIEW_RE.test(relPath)) {
      errors.push(`WebView2 file forbidden in staged MSIX payload: ${relPath}`);
    }
    if (/\.exe$/i.test(name) && !ALLOWED_STAGED_EXES.has(relPath)) {
      errors.push(`unexpected .exe binary not in allowlist: ${relPath}`);
    }
    if (/\.node$/i.test(name) && !ALLOWED_STAGED_NODE_ADDONS.has(relPath)) {
      errors.push(`unexpected .node native addon not in allowlist: ${relPath}`);
    }
    if (
      /\.dll$/i.test(name) &&
      !FORBIDDEN_WEBVIEW_RE.test(relPath) &&
      !isAllowedStagedDll(relPath)
    ) {
      errors.push(`unexpected .dll binary not in allowlist: ${relPath}`);
    }
    if (FORBIDDEN_SECRET_OR_SIGNING_FILE_RE.test(name)) {
      const insideNodeModules = relPath.startsWith("Resources/app/node_modules/");
      if (!insideNodeModules || /\.(pfx|cer|p12|snk|spc|pvk)$/i.test(name)) {
        errors.push(`signing or secret-shaped file forbidden in staged MSIX payload: ${relPath}`);
      }
    }
    if (relPath.startsWith("Resources/app/dist/") && FORBIDDEN_DIST_ENTRY_RE.test(name)) {
      errors.push(`forbidden file in staged dist: ${relPath}`);
    }
    if (REQUIRED_STAGED_FILES.includes(relPath) && size === 0) {
      errors.push(`required staged file is empty: ${relPath}`);
    }
  }

  if (fileSet.has("AppxManifest.xml")) {
    const manifestText = readFileSync(join(root, "AppxManifest.xml"), "utf8");
    errors.push(...auditAppxManifestXml(manifestText, opts));
  }

  if (fileSet.has("Resources/app/package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(root, "Resources/app/package.json"), "utf8"));
      const scripts = pkg?.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
      const banned = BANNED_LIFECYCLE_SCRIPTS.filter((k) => k in scripts);
      if (banned.length > 0) {
        errors.push(`lifecycle scripts forbidden in staged package.json: ${banned.join(", ")}`);
      }
    } catch {
      errors.push("Resources/app/package.json is not valid JSON");
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    fileCount: walked.files.length,
  };
}

/**
 * Generate deterministic sorted `<sha256>  <posix-rel-path>` manifest text for `stageDir`.
 */
export function generatePayloadManifest(stageDir) {
  const root = resolve(stageDir);
  const walked = walkStageTree(root);
  if (walked.symlinks.length > 0) {
    throw new Error(`refusing to hash staged tree containing symlinks: ${walked.symlinks[0]}`);
  }
  const lines = walked.files
    .map((f) => ({ relPath: f.relPath, hash: sha256File(f.full) }))
    .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))
    .map(({ relPath, hash }) => `${hash}  ${relPath}`);
  return `${lines.join("\n")}\n`;
}

/**
 * Verify every file in `stageDir` matches `manifestText` (fail-closed on any missing,
 * extra, symlinked, or modified file).
 */
export function verifyPayloadManifest(stageDir, manifestText) {
  const errors = [];
  const expected = new Map();
  const rawLines = manifestText.replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line === "") continue;
    const m = SHA256_LINE_RE.exec(line);
    if (!m) {
      errors.push(`malformed manifest line ${i + 1}`);
      continue;
    }
    const hash = m[1];
    const relPath = m[2];
    if (
      relPath.startsWith("/") ||
      relPath.includes("\\") ||
      relPath.split("/").includes("..") ||
      relPath.split("/").includes(".")
    ) {
      errors.push(`unsafe relative path in manifest line ${i + 1}: ${relPath}`);
      continue;
    }
    if (expected.has(relPath)) {
      errors.push(`duplicate manifest path: ${relPath}`);
      continue;
    }
    expected.set(relPath, hash);
  }
  if (expected.size === 0) {
    errors.push("payload manifest contains no entries");
  }
  if (errors.length > 0) return { ok: false, errors };

  const root = resolve(stageDir);
  let walked;
  try {
    walked = walkStageTree(root);
  } catch (err) {
    return { ok: false, errors: [err instanceof Error ? err.message : String(err)] };
  }
  for (const link of walked.symlinks) {
    errors.push(`symlink forbidden in verified tree: ${link}`);
  }

  const seen = new Set();
  for (const { relPath, full } of walked.files) {
    seen.add(relPath);
    const want = expected.get(relPath);
    if (!want) {
      errors.push(`unexpected extra file not in manifest: ${relPath}`);
      continue;
    }
    const actual = sha256File(full);
    if (actual !== want) {
      errors.push(`SHA-256 mismatch for ${relPath}: expected ${want}, got ${actual}`);
    }
  }
  for (const relPath of expected.keys()) {
    if (!seen.has(relPath)) {
      errors.push(`missing file listed in manifest: ${relPath}`);
    }
  }

  return { ok: errors.length === 0, errors };
}

function parseCliArgs(argv) {
  const opts = {
    stage: "",
    writeManifest: "",
    verifyManifest: "",
    requirePlaceholderIdentity: false,
    releaseMode: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--stage" && i + 1 < argv.length) {
      opts.stage = argv[++i];
    } else if (arg === "--write-manifest" && i + 1 < argv.length) {
      opts.writeManifest = argv[++i];
    } else if (arg === "--verify-manifest" && i + 1 < argv.length) {
      opts.verifyManifest = argv[++i];
    } else if (arg === "--require-placeholder-identity") {
      opts.requirePlaceholderIdentity = true;
    } else if (arg === "--release-mode") {
      opts.releaseMode = true;
    } else {
      throw new Error(`unknown or incomplete argument: ${arg}`);
    }
  }
  if (!opts.stage) throw new Error("--stage <dir> is required");
  if (opts.requirePlaceholderIdentity && opts.releaseMode) {
    throw new Error("--require-placeholder-identity and --release-mode cannot be combined");
  }
  return opts;
}

function main(argv) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`verify-msix-payload: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  const audit = auditStagedMsixTree(opts.stage, {
    requirePlaceholderIdentity: opts.requirePlaceholderIdentity,
    releaseMode: opts.releaseMode,
  });
  if (!audit.ok) {
    for (const e of audit.errors) console.error(`FAIL: ${e}`);
    return 1;
  }

  if (opts.verifyManifest) {
    const manifestText = readFileSync(opts.verifyManifest, "utf8");
    const verified = verifyPayloadManifest(opts.stage, manifestText);
    if (!verified.ok) {
      for (const e of verified.errors) console.error(`FAIL: ${e}`);
      return 1;
    }
  }

  if (opts.writeManifest) {
    const manifest = generatePayloadManifest(opts.stage);
    writeFileSync(opts.writeManifest, manifest, "utf8");
  }

  console.log(`verify-msix-payload: ok (${audit.fileCount} files audited)`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.exit(main(process.argv.slice(2)));
}
