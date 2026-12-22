// `browxai at-rest seal` command: usage, exit codes, output that carries
// counts and names only.

import { describe, expect, it } from "vitest";
import { AT_REST_USAGE, runAtRest } from "./at-rest.js";
import type { SealReport } from "../session/at-rest-seal.js";

const zero = { sealed: 0, already: 0, otherKey: 0, failed: 0 };

function run(rest: string[], seal: (root: string) => SealReport) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runAtRest(rest, {
    env: { BROWX_WORKSPACE: "/tmp" },
    seal,
    stdout: (c) => out.push(c),
    stderr: (c) => err.push(c),
  });
  return code.then((c) => ({ code: c, out: out.join(""), err: err.join("") }));
}

describe("browxai at-rest", () => {
  it("prints usage and exits 2 without the seal verb or with an unknown flag", async () => {
    for (const args of [[], ["open"], ["seal", "--force"]]) {
      const r = await run(args, () => ({
        slots: zero,
        snapshots: zero,
        recovered: [],
        failures: [],
      }));
      expect(r.code).toBe(2);
      expect(r.err).toBe(AT_REST_USAGE);
    }
  });

  it("prints counts and exits 0 when nothing failed", async () => {
    const r = await run(["seal"], () => ({
      slots: { ...zero, sealed: 2, already: 1 },
      snapshots: { ...zero, sealed: 1 },
      recovered: ['put snapshot "s" back'],
      failures: [],
    }));
    expect(r.code).toBe(0);
    expect(r.out).toBe(
      "auth slots: 2 sealed, 1 already encrypted, 0 under an old key, 0 failed\n" +
        "profile snapshots: 1 sealed, 0 already encrypted, 0 under an old key, 0 failed\n" +
        '  put snapshot "s" back\n',
    );
  });

  it("exits 1 and lists failures by name", async () => {
    const r = await run(["seal", "--json"], () => ({
      slots: { ...zero, failed: 1 },
      snapshots: zero,
      recovered: [],
      failures: ['slot "x": slot "x" is not JSON, so it was left as it is'],
    }));
    expect(r.code).toBe(1);
    expect(JSON.parse(r.out)).toMatchObject({ ok: false, slots: { failed: 1 } });
  });

  it("exits 1 with the reason when no key is configured", async () => {
    const r = await run(["seal"], () => {
      throw new Error("no current at-rest key is configured. Set BROWX_AT_REST_KEY_FILE");
    });
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/^browxai at-rest seal: no current at-rest key is configured/);
  });
});
