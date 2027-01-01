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
const APPX_UAP5_NS = "http://schemas.microsoft.com/appx/manifest/uap/windows10/5";
const APPX_DESKTOP_NS = "http://schemas.microsoft.com/appx/manifest/desktop/windows10";
const APPX_RESCAP_NS =
  "http://schemas.microsoft.com/appx/manifest/foundation/windows10/restrictedcapabilities";

const ALLOWED_RESOURCE_LANGUAGES = new Set(["en-US", "es-ES"]);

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

  let sawWebView = FORBIDDEN_WEBVIEW_RE.test(xmlText);
  let sawSyntheticPfn = SYNTHETIC_MSFT_PFN_SUFFIX_RE.test(xmlText);

  let root;
  try {
    root = parseXmlStrict(xmlText);
  } catch (err) {
    if (sawWebView) {
      errors.push("AppxManifest.xml must not reference WebView2");
    }
    if (sawSyntheticPfn) {
      errors.push("AppxManifest.xml must not contain synthetic Microsoft package family suffixes");
    }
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
      node.ns,
      node.text,
      ...Object.entries(node.attrs).flatMap(([k, v]) => [k, v]),
    ].join(" ");
    if (FORBIDDEN_WEBVIEW_RE.test(combinedText)) {
      sawWebView = true;
    }
    if (SYNTHETIC_MSFT_PFN_SUFFIX_RE.test(combinedText)) {
      sawSyntheticPfn = true;
    }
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

  if (sawWebView) {
    errors.push("AppxManifest.xml must not reference WebView2");
  }
  if (sawSyntheticPfn) {
    errors.push("AppxManifest.xml must not contain synthetic Microsoft package family suffixes");
  }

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
    if (!/^CN=.+/.test(publisher)) {
      errors.push("AppxManifest.xml Identity Publisher must match non-empty CN=.+");
    }
    let versionParts = null;
    if (!/^\d+\.\d+\.\d+\.\d+$/.test(version)) {
      errors.push(`AppxManifest.xml Identity Version must be 4-part numeric (got "${version}")`);
    } else {
      versionParts = version.split(".").map((p) => Number.parseInt(p, 10));
      if (versionParts.some((n) => !Number.isFinite(n) || n < 0 || n > 65535)) {
        errors.push(
          `AppxManifest.xml Identity Version parts must each be in range 0..65535 (got "${version}")`,
        );
      }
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
      if (opts.requirePlaceholderVersion && version !== "0.0.0.0") {
        errors.push(`expected placeholder Identity Version "0.0.0.0", got "${version}"`);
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
      } else if (versionParts && versionParts[3] !== 0) {
        errors.push(
          `release mode requires 4th Identity Version part to be 0 for Microsoft Store (got "${version}")`,
        );
      }
      if (!publisherDisplayName || placeholderDisplay) {
        errors.push(
          `release mode refuses missing or placeholder PublisherDisplayName "${publisherDisplayName}"`,
        );
      }
    }
  }

  // Dependencies / TargetDeviceFamily check
  const depsBlocks = root.children.filter(
    (c) => c.localName === "Dependencies" && c.ns === APPX_FOUNDATION_NS,
  );
  if (depsBlocks.length !== 1) {
    errors.push(
      `AppxManifest.xml must contain exactly one <Dependencies> (got ${depsBlocks.length})`,
    );
  } else {
    const desktopFamilies = depsBlocks[0].children.filter(
      (c) =>
        c.localName === "TargetDeviceFamily" &&
        c.ns === APPX_FOUNDATION_NS &&
        (c.attrs.Name ?? "") === "Windows.Desktop",
    );
    if (desktopFamilies.length !== 1) {
      errors.push(
        'AppxManifest.xml <Dependencies> must contain exactly one <TargetDeviceFamily Name="Windows.Desktop">',
      );
    }
  }

  // Resources check
  const resourcesBlocks = root.children.filter(
    (c) => c.localName === "Resources" && c.ns === APPX_FOUNDATION_NS,
  );
  if (resourcesBlocks.length !== 1) {
    errors.push(
      `AppxManifest.xml must contain exactly one <Resources> (got ${resourcesBlocks.length})`,
    );
  } else {
    const resChildren = resourcesBlocks[0].children.filter(
      (c) => c.localName === "Resource" && c.ns === APPX_FOUNDATION_NS,
    );
    if (resChildren.length === 0) {
      errors.push("AppxManifest.xml <Resources> must declare at least one <Resource Language=...>");
    }
    for (const resNode of resChildren) {
      const lang = (resNode.attrs.Language ?? "").trim();
      if (!ALLOWED_RESOURCE_LANGUAGES.has(lang)) {
        errors.push(
          `AppxManifest.xml declares unsupported <Resource Language="${lang}"> (allowed: ${[...ALLOWED_RESOURCE_LANGUAGES].join(", ")})`,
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
  } else if (apps[0].attrs.EntryPoint !== "Windows.FullTrustApplication") {
    errors.push(
      `AppxManifest.xml <Application> EntryPoint must be "Windows.FullTrustApplication" (got "${apps[0].attrs.EntryPoint ?? ""}")`,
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
    if (startupExt.ns !== APPX_DESKTOP_NS) {
      errors.push(
        `AppxManifest.xml windows.startupTask Extension must use namespace ${APPX_DESKTOP_NS} (got "${startupExt.ns}")`,
      );
    }
    if (startupExt.attrs.Executable !== "Browxai.App.exe") {
      errors.push(
        `AppxManifest.xml StartupTask Extension Executable must be "Browxai.App.exe" (got "${startupExt.attrs.Executable ?? ""}")`,
      );
    }
    if (startupExt.attrs.EntryPoint !== "Windows.FullTrustApplication") {
      errors.push(
        `AppxManifest.xml StartupTask Extension EntryPoint must be "Windows.FullTrustApplication" (got "${startupExt.attrs.EntryPoint ?? ""}")`,
      );
    }
    const tasks = startupExt.children.filter(
      (c) => c.localName === "StartupTask" && c.ns === APPX_DESKTOP_NS,
    );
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
      if (!(task.attrs.DisplayName ?? "").trim()) {
        errors.push("AppxManifest.xml StartupTask DisplayName must be non-empty");
      }
    }
  }

  if (aliasExtensions.length !== 1) {
    errors.push(
      `AppxManifest.xml must declare exactly one windows.appExecutionAlias Extension (got ${aliasExtensions.length})`,
    );
  } else {
    const aliasExt = aliasExtensions[0];
    if (aliasExt.ns !== APPX_UAP5_NS) {
      errors.push(
        `AppxManifest.xml windows.appExecutionAlias Extension must use namespace ${APPX_UAP5_NS} (got "${aliasExt.ns}")`,
      );
    }
    if (aliasExt.attrs.Executable !== "Resources\\bin\\browxai.exe") {
      errors.push(
        `AppxManifest.xml AppExecutionAlias Executable must be "Resources\\bin\\browxai.exe" (got "${aliasExt.attrs.Executable ?? ""}")`,
      );
    }
    if (aliasExt.attrs.EntryPoint !== "Windows.FullTrustApplication") {
      errors.push(
        `AppxManifest.xml AppExecutionAlias Extension EntryPoint must be "Windows.FullTrustApplication" (got "${aliasExt.attrs.EntryPoint ?? ""}")`,
      );
    }
    const aliasContainers = aliasExt.children.filter(
      (c) => c.localName === "AppExecutionAlias" && c.ns === APPX_UAP5_NS,
    );
    const aliases = aliasContainers.flatMap((c) =>
      c.children.filter((x) => x.localName === "ExecutionAlias" && x.ns === APPX_UAP5_NS),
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
    capBlocks.length !== 1 ||
    allCapabilities.length !== 1 ||
    !capBlocks[0].children.includes(allCapabilities[0]) ||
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
