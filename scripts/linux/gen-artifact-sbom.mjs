#!/usr/bin/env node
// Per-artifact CycloneDX SBOM for one Linux release tarball (RFC 0026 section 7).
//
// Lists the production packages found under <app>/node_modules plus the bundled
// Node binary. The output is a pure function of its inputs: no random serial
// number, a timestamp taken from SOURCE_DATE_EPOCH, components sorted by purl.
// Two runs on the same tree give byte-identical JSON, which the tarball's
// reproducibility check depends on.
//
// Usage:
//   gen-artifact-sbom.mjs --app DIR --arch x64|arm64 --node-version X.Y.Z \
//     --node-file NAME --node-sha256 HEX --node-tarball-sha256 HEX \
//     --source-date-epoch N --out FILE

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const SPDX_ID = /^[A-Za-z0-9][A-Za-z0-9.+-]*$/;

/** purl for an npm package: the scope's "@" is percent-encoded. */
export function npmPurl(name, version) {
  const encoded = name.startsWith("@") ? `%40${name.slice(1)}` : name;
  return `pkg:npm/${encoded}@${version}`;
}

function licenseEntries(raw) {
  const text = typeof raw === "string" ? raw : typeof raw?.type === "string" ? raw.type : "";
  if (text === "") return undefined;
  if (/\s(OR|AND|WITH)\s/.test(text)) return [{ expression: text }];
  if (SPDX_ID.test(text)) return [{ license: { id: text } }];
  return [{ license: { name: text } }];
}

function readPackage(dir) {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return undefined;
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    if (typeof pkg.name === "string" && typeof pkg.version === "string") return pkg;
  } catch {
    return undefined;
  }
  return undefined;
}

/** Every package under one node_modules directory, and under nested ones. */
function collect(nodeModules, into) {
  if (!existsSync(nodeModules)) return;
  for (const entry of readdirSync(nodeModules, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dirs = entry.name.startsWith("@")
      ? readdirSync(join(nodeModules, entry.name), { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => join(nodeModules, entry.name, d.name))
      : [join(nodeModules, entry.name)];
    for (const dir of dirs) {
      const pkg = readPackage(dir);
      if (pkg) {
        const purl = npmPurl(pkg.name, pkg.version);
        if (!into.has(purl)) {
          const component = {
            type: "library",
            "bom-ref": purl,
            name: pkg.name,
            version: pkg.version,
            purl,
          };
          const licenses = licenseEntries(pkg.license ?? pkg.licenses?.[0]);
          if (licenses) component.licenses = licenses;
          into.set(purl, component);
        }
      }
      collect(join(dir, "node_modules"), into);
    }
  }
}

export function buildSbom(opts) {
  const rootPkg = JSON.parse(readFileSync(join(opts.app, "package.json"), "utf8"));
  const components = new Map();
  collect(join(opts.app, "node_modules"), components);
  const nodePurl = `pkg:generic/nodejs@${opts.nodeVersion}?os=linux&arch=${opts.arch}`;
  components.set(nodePurl, {
    type: "application",
    "bom-ref": nodePurl,
    name: "node",
    version: opts.nodeVersion,
    purl: nodePurl,
    hashes: [{ alg: "SHA-256", content: opts.nodeSha256 }],
    licenses: [{ license: { id: "MIT" } }],
    externalReferences: [
      {
        type: "distribution",
        url: `https://nodejs.org/dist/v${opts.nodeVersion}/${opts.nodeFile}`,
        hashes: [{ alg: "SHA-256", content: opts.nodeTarballSha256 }],
      },
    ],
  });
  const rootPurl = npmPurl(rootPkg.name, rootPkg.version);
  return {
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    version: 1,
    metadata: {
      timestamp: new Date(Number(opts.sourceDateEpoch) * 1000).toISOString(),
      component: {
        type: "application",
        "bom-ref": rootPurl,
        name: rootPkg.name,
        version: rootPkg.version,
        purl: rootPurl,
      },
    },
    components: [...components.values()].sort((a, b) => (a.purl < b.purl ? -1 : 1)),
  };
}

function parseArgs(argv) {
  const out = {};
  const keys = {
    "--app": "app",
    "--arch": "arch",
    "--node-version": "nodeVersion",
    "--node-file": "nodeFile",
    "--node-sha256": "nodeSha256",
    "--node-tarball-sha256": "nodeTarballSha256",
    "--source-date-epoch": "sourceDateEpoch",
    "--out": "out",
  };
  for (let i = 0; i < argv.length; i += 2) {
    const key = keys[argv[i]];
    if (!key || argv[i + 1] === undefined) throw new Error(`bad argument: ${argv[i]}`);
    out[key] = argv[i + 1];
  }
  for (const name of Object.values(keys)) {
    if (!out[name])
      throw new Error(`missing --${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
  }
  if (!/^[0-9a-f]{64}$/.test(out.nodeSha256) || !/^[0-9a-f]{64}$/.test(out.nodeTarballSha256)) {
    throw new Error("node SHA-256 values must be 64 lowercase hex characters");
  }
  if (!/^[0-9]+$/.test(out.sourceDateEpoch))
    throw new Error("--source-date-epoch must be an integer");
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    writeFileSync(opts.out, `${JSON.stringify(buildSbom(opts), null, 2)}\n`);
  } catch (err) {
    process.stderr.write(
      `gen-artifact-sbom: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}
