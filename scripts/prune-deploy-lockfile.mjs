#!/usr/bin/env node
// Copy the lockfile `pnpm deploy` wrote, keeping only the `.` importer.
//
//   node scripts/prune-deploy-lockfile.mjs <deploy lock.yaml> <output pnpm-lock.yaml>
//
// The packaging scripts run a frozen install from that lockfile in a directory that
// holds one package.json. pnpm 10 also writes the other workspace importers into it,
// and a workspace dependency on browxai (`version: 'file:'`) has no package entry, so
// the frozen install refuses the whole file. Every other line is copied byte for byte.

import { readFileSync, writeFileSync } from "node:fs";

function fail(message) {
  console.error(`prune-deploy-lockfile: ${message}`);
  process.exit(1);
}

const [input, output, extra] = process.argv.slice(2);
if (!input || !output || extra !== undefined) fail("usage: <input lockfile> <output lockfile>");

// latin1 maps every byte to one character, so the copied lines keep their bytes.
const lines = readFileSync(input, "latin1").split(/(?<=\n)/);
const text = (line) => line.replace(/\r?\n$/, "");

if (text(lines[0] ?? "") !== "lockfileVersion: '9.0'") fail("expected lockfileVersion '9.0'");

const starts = lines.flatMap((line, i) => (text(line) === "importers:" ? [i] : []));
if (starts.length !== 1) fail(`expected one importers section, found ${starts.length}`);

const kept = lines.slice(0, starts[0] + 1);
let importer = null;
let rootDependencies = false;
let i = starts[0] + 1;
// The section ends at the next top-level key.
for (; i < lines.length && !/^\S/.test(lines[i]); i++) {
  const line = text(lines[i]);
  const key = /^ {2}(\S.*?):(?: \{\})?$/.exec(line);
  if (key) importer = key[1];
  else if (line !== "" && !(importer !== null && /^ {4}/.test(line))) {
    fail(`unexpected line ${i + 1} in the importers section: ${line}`);
  }
  if (importer === null || importer === ".") kept.push(lines[i]);
  if (importer === "." && line === "    dependencies:") rootDependencies = true;
}
if (!rootDependencies) fail("no `.` importer with dependencies");

writeFileSync(output, kept.concat(lines.slice(i)).join(""), "latin1");
