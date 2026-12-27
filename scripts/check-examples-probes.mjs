// scripts/check-examples-probes.mjs
//
// Offline CLI probe specs and runner for scripts/check-examples.mjs.
// Runs only safe offline checks (--version, --help, doctor, and usage text)
// against dist/cli.js; never launches a browser, starts a server, or opens a
// network connection.

import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Generous per-probe bound: runProbes launches every CLI probe concurrently, so
// on a loaded CI runner cold Node startups can exceed an 8 s cap even when
// dist/cli.js is healthy.
const PROBE_TIMEOUT_MS = 45_000;

// One offline probe per registered subcommand. `exit` lists the accepted exit codes.
export const PROBES = {
  doctor: {
    args: ["doctor"],
    exit: [0, 1],
    stream: "stdout",
    match: /browxai doctor \(v/,
  },
  chrome: {
    args: ["chrome"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai chrome/,
  },
  init: {
    args: ["init"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai init/,
  },
  serve: {
    args: ["serve"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai serve/,
  },
  tools: {
    args: ["tools", "--bogus"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai tools/,
  },
  call: {
    args: ["call"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai call/,
  },
  bridge: {
    args: ["bridge", "--bogus"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai bridge/,
  },
  runtime: {
    args: ["runtime"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai runtime/,
  },
  "at-rest": {
    args: ["at-rest"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai at-rest/,
  },
  compile: {
    args: ["compile"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai compile/,
  },
  run: {
    args: ["run"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai run/,
  },
  validate: {
    args: ["validate"],
    exit: [2],
    stream: "stderr",
    match: /usage: browxai validate/,
  },
  plugin: {
    args: ["plugin", "--help"],
    exit: [0],
    stream: "stdout",
    match: /Usage: browxai plugin/,
  },
};

function probe(root, distCli, args, env) {
  return new Promise((done) => {
    const options = { cwd: root, env, timeout: PROBE_TIMEOUT_MS, encoding: "utf8" };
    execFile(process.execPath, [distCli, ...args], options, (err, stdout, stderr) => {
      let code = 0;
      if (err !== null) code = err.killed ? "timeout" : err.code;
      done({ code, stdout, stderr });
    });
  });
}

function checkVersion(r, version) {
  if (r.code !== 0) return `exit ${r.code}`;
  const out = r.stdout.trim();
  return out === version ? null : `printed "${out}", package.json says ${version}`;
}

function checkHelp(r, facts) {
  if (r.code !== 0) return `exit ${r.code}`;
  const absent = [...facts.commands].filter((c) => !r.stdout.includes(`browxai ${c}`));
  return absent.length === 0 ? null : `usage text does not mention: ${absent.join(", ")}`;
}

function checkProbe(r, spec) {
  if (!spec.exit.includes(r.code)) return `exit ${r.code}, want ${spec.exit.join(" or ")}`;
  return spec.match.test(r[spec.stream]) ? null : `${spec.stream} does not match ${spec.match}`;
}

export async function runProbes({ root, distCli, version, facts, used, notes, fail }) {
  const workspace = mkdtempSync(join(tmpdir(), "browxai-examples-"));
  // A clean environment: no BROWX_* from the caller, an empty workspace and home.
  const env = { PATH: process.env.PATH ?? "", HOME: workspace, BROWX_WORKSPACE: workspace };
  const jobs = [];
  const add = (label, args, judge) =>
    jobs.push({ label, run: probe(root, distCli, args, env), judge });
  add("--version", ["--version"], (r) => checkVersion(r, version));
  add("--help", ["--help"], (r) => checkHelp(r, facts));
  for (const name of [...used].sort()) {
    const spec = PROBES[name];
    if (spec === undefined) {
      notes.push(`no offline probe for "browxai ${name}", add one to PROBES`);
    } else {
      add(`browxai ${name}`, spec.args, (r) => checkProbe(r, spec));
    }
  }
  try {
    for (const job of jobs) {
      const problem = job.judge(await job.run);
      if (problem !== null) fail("dist/cli.js", 1, `${job.label}: ${problem}`);
    }
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
  return jobs.length;
}
