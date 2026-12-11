// Checks the `browxai doctor --json` output of the reference image.
//
//   node check-doctor.mjs DOCTOR_JSON VERSION
//
// doctor prints {"version", "ok", "checks": [{"name", "ok", "detail", ...}]}. Which
// rows exist depends on the box and on how browxai was installed, and a browser or
// sandbox row can fail in a locked-down container. So this reads rows defensively
// and requires two of them only:
//
//   runtime  present and ok
//   node     present and ok
//
// The version in the output, when there is one, has to equal VERSION. Every other
// row is printed with its name and status and never fails the check. Exit 0 when
// the required rows pass, 1 with one plain line on stderr otherwise.

import { readFileSync } from "node:fs";

function fail(message) {
  process.stderr.write(`check-doctor: ${message}\n`);
  process.exit(1);
}

const [path, version] = process.argv.slice(2);
if (!path || !version || process.argv.length !== 4) {
  fail("usage: check-doctor.mjs DOCTOR_JSON VERSION");
}

let doc;
try {
  doc = JSON.parse(readFileSync(path, "utf8"));
} catch (error) {
  fail(`cannot read doctor JSON from ${path}: ${error instanceof Error ? error.message : error}`);
}

const checks = doc !== null && typeof doc === "object" ? doc.checks : undefined;
if (!Array.isArray(checks)) fail("the doctor JSON has no checks list");

const rows = new Map();
for (const row of checks) {
  if (row !== null && typeof row === "object" && typeof row.name === "string") {
    rows.set(row.name, row);
  }
}
const names = [...rows.keys()].sort().join(", ");

if (typeof doc.version === "string" && doc.version !== version) {
  fail(`doctor reports version ${doc.version}, expected ${version}`);
}

for (const required of ["runtime", "node"]) {
  const row = rows.get(required);
  if (row === undefined) fail(`no ${required} row in the doctor output (rows: ${names})`);
  if (row.ok !== true) fail(`${required} row is not ok: ${JSON.stringify(row)}`);
}

for (const name of [...rows.keys()].sort()) {
  if (name === "runtime" || name === "node") continue;
  const row = rows.get(name);
  const flags = ["info", "warn"].filter((flag) => row[flag]);
  const suffix = flags.length > 0 ? ` (${flags.join(", ")})` : "";
  process.stdout.write(`  info row ${name}: ${row.ok === true ? "ok" : "NOT OK"}${suffix}\n`);
}
