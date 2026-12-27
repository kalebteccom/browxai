// AppxManifest.xml security invariant auditor for MSIX staged payloads
// (RFC 0028 sections 7.1, 7.2, 8.2, 8.3).

import { parseXmlStrict, walkXml } from "./verify-msix-xml.mjs";

export const ALLOWED_EXTENSION_CATEGORIES = new Set([
  "windows.startupTask",
  "windows.appExecutionAlias",
]);

export const FORBIDDEN_WEBVIEW_RE = /webview2/i;

const SYNTHETIC_MSFT_PFN_SUFFIX_RE = /8wekyb3d8bbwe/i;

const APPX_FOUNDATION_NS = "http://schemas.microsoft.com/appx/manifest/foundation/windows10";
const APPX_RESCAP_NS =
  "http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities";

const FORBIDDEN_EXTENSION_LOCAL_NAMES = new Set([
  "protocol",
  "fulltrustprocess",
  "comserver",
  "appextension",
  "appservice",
]);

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
