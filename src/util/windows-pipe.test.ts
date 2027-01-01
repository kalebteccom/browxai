import { describe, expect, it } from "vitest";
import {
  buildOwnerAndDaclSddl,
  buildPipeOwnerAndDaclSddl,
  buildUserOnlySddl,
  formatHardenedWindowsPipeName,
  generatePipeNonce,
  isPipePath,
  isValidPipeNonce,
  isValidWindowsSid,
  parseHardenedWindowsPipeName,
  redactedWindowsPipeLabel,
  scrubWindowsHelperChildEnv,
  sidHashForWindowsPipe,
  validateUserOnlyFsSddl,
  validateUserOnlyPipeSddl,
  validateUserOnlySddl,
  validateWindowsPipePathStrict,
  WINDOWS_PIPE_ROLES,
} from "./windows-pipe.js";
import {
  defaultWindowsPipeEndpointPath,
  MAX_PIPE_ENDPOINT_BYTES,
  parsePipeEndpointJson,
  serializePipeEndpointJson,
} from "./windows-pipe-endpoint.js";

const SAMPLE_SID = "S-1-5-21-3623811015-3361044348-30300820-1013";
const SAMPLE_NONCE = "0123456789abcdef0123456789abcdef";

describe("windows-pipe naming and SID derivation", () => {
  it("derives deterministic 16-hex SID hash and unpredictable 32-hex nonces", () => {
    const hash = sidHashForWindowsPipe(SAMPLE_SID);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(sidHashForWindowsPipe(SAMPLE_SID.toLowerCase())).toBe(hash);

    const a = generatePipeNonce();
    const b = generatePipeNonce();
    expect(isValidPipeNonce(a)).toBe(true);
    expect(isValidPipeNonce(b)).toBe(true);
    expect(a).not.toBe(b);
  });

  it("formats and parses hardened pipe paths for daemon, operator, and desktop roles", () => {
    const hash = sidHashForWindowsPipe(SAMPLE_SID);
    for (const role of WINDOWS_PIPE_ROLES) {
      const pipe = formatHardenedWindowsPipeName(role, SAMPLE_SID, SAMPLE_NONCE);
      expect(pipe).toBe(`\\\\.\\pipe\\browxai-${role}-${hash}-${SAMPLE_NONCE}`);
      expect(isPipePath(pipe)).toBe(true);
      expect(validateWindowsPipePathStrict(pipe)).toEqual({
        ok: true,
        leaf: `browxai-${role}-${hash}-${SAMPLE_NONCE}`,
      });
      expect(parseHardenedWindowsPipeName(pipe)).toEqual({
        role,
        sidHash: hash,
        nonce: SAMPLE_NONCE,
      });
    }
  });

  it("rejects predictable, remote, traversal, control-char, and non-ASCII pipe names", () => {
    const badPaths = [
      "\\\\server\\pipe\\browxai-daemon",
      "\\\\.\\pipe\\",
      "\\\\.\\pipe\\a\\b",
      "\\\\.\\pipe\\a/b",
      "\\\\.\\pipe\\..",
      "\\\\.\\pipe\\browxai\x00evil",
      "\\\\.\\pipe\\browxai-\u00e9",
      `\\\\.\\pipe\\${"a".repeat(241)}`,
    ];
    for (const bad of badPaths) {
      const res = validateWindowsPipePathStrict(bad);
      expect(res.ok, bad).toBe(false);
      if (!res.ok) expect(res.reason).not.toContain(bad);
      expect(parseHardenedWindowsPipeName(bad)).toBeNull();
    }

    expect(parseHardenedWindowsPipeName("\\\\.\\pipe\\browxai-desktop-alice")).toBeNull();
    expect(
      parseHardenedWindowsPipeName(`\\\\.\\pipe\\browxai-other-${"0".repeat(16)}-${SAMPLE_NONCE}`),
    ).toBeNull();
    expect(() => formatHardenedWindowsPipeName("daemon", "WD", SAMPLE_NONCE)).toThrow();
    expect(() => formatHardenedWindowsPipeName("daemon", SAMPLE_SID, "short")).toThrow();
  });
});

describe("windows-pipe strict D:P SDDL enforcement", () => {
  it("builds and accepts protected owner-only D:P SDDL strings", () => {
    const dacl = buildUserOnlySddl(SAMPLE_SID);
    expect(dacl).toBe(`D:P(A;;GA;;;${SAMPLE_SID})`);
    expect(validateUserOnlySddl(dacl, SAMPLE_SID)).toEqual({ ok: true });
    expect(validateUserOnlyFsSddl(dacl, SAMPLE_SID)).toEqual({ ok: true });

    const owned = buildOwnerAndDaclSddl(SAMPLE_SID);
    expect(owned).toBe(`O:${SAMPLE_SID}D:P(A;;GA;;;${SAMPLE_SID})`);
    expect(validateUserOnlySddl(owned, SAMPLE_SID)).toEqual({ ok: true });
    expect(validateUserOnlyFsSddl(owned, SAMPLE_SID)).toEqual({ ok: true });

    // NTFS read-back maps GA to FA on files/dirs while keeping strict D:P.
    const ownedFa = `O:${SAMPLE_SID}D:P(A;;FA;;;${SAMPLE_SID})`;
    expect(validateUserOnlyFsSddl(ownedFa, SAMPLE_SID)).toEqual({ ok: true });
    expect(validateUserOnlySddl(ownedFa, SAMPLE_SID).ok).toBe(false);

    // Narrowed named-pipe SDDL strictly enforces Single vs Multi instance masks and rejects crossed modes.
    const singlePipe = buildPipeOwnerAndDaclSddl(SAMPLE_SID, "single");
    expect(singlePipe).toBe(`O:${SAMPLE_SID}D:P(A;;0x0012019b;;;${SAMPLE_SID})`);
    expect(validateUserOnlyPipeSddl(singlePipe, SAMPLE_SID, "single")).toEqual({ ok: true });
    expect(validateUserOnlyPipeSddl(singlePipe, SAMPLE_SID, "multi").ok).toBe(false);
    expect(validateUserOnlySddl(singlePipe, SAMPLE_SID)).toEqual({ ok: true });

    const multiPipe = buildPipeOwnerAndDaclSddl(SAMPLE_SID, "multi");
    expect(multiPipe).toBe(`O:${SAMPLE_SID}D:P(A;;0x0012019f;;;${SAMPLE_SID})`);
    expect(validateUserOnlyPipeSddl(multiPipe, SAMPLE_SID, "multi")).toEqual({ ok: true });
    expect(validateUserOnlyPipeSddl(multiPipe, SAMPLE_SID, "single").ok).toBe(false);
    expect(
      validateUserOnlyPipeSddl(`O:${SAMPLE_SID}D:P(A;;FRFW;;;${SAMPLE_SID})`, SAMPLE_SID, "multi"),
    ).toEqual({ ok: true });
    expect(
      validateUserOnlyPipeSddl(`O:${SAMPLE_SID}D:P(A;;FRFW;;;${SAMPLE_SID})`, SAMPLE_SID, "single")
        .ok,
    ).toBe(false);
    expect(validateUserOnlyPipeSddl(owned, SAMPLE_SID, "single").ok).toBe(false);
    expect(validateUserOnlyPipeSddl(owned, SAMPLE_SID, "multi").ok).toBe(false);
    expect(validateUserOnlyPipeSddl(ownedFa, SAMPLE_SID, "single").ok).toBe(false);
    expect(validateUserOnlyPipeSddl(ownedFa, SAMPLE_SID, "multi").ok).toBe(false);
  });

  it("scrubs Windows helper child env to essential system vars only", () => {
    const scrubbed = scrubWindowsHelperChildEnv({
      SYSTEMROOT: "C:\\Windows",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      NODE_OPTIONS: "--require evil.js",
      BROWX_OPERATOR_TOKEN: "secret",
      AWS_SECRET_ACCESS_KEY: "secret",
    });
    expect(scrubbed).toEqual({
      SYSTEMROOT: "C:\\Windows",
      LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
    });

    const deduped = scrubWindowsHelperChildEnv({
      Path: "C:\\first",
      PATH: "C:\\second",
      SystemRoot: "C:\\Windows",
      SYSTEMROOT: "D:\\Other",
    });
    expect(deduped).toEqual({
      Path: "C:\\first",
      SystemRoot: "C:\\Windows",
    });
  });

  it("rejects D:PAI, unprotected DACLs, broad/group ACEs, wrong owners, and SID injection", () => {
    const rejected = [
      `D:PAI(A;;GA;;;${SAMPLE_SID})`,
      `O:${SAMPLE_SID}D:PAI(A;;GA;;;${SAMPLE_SID})`,
      `O:${SAMPLE_SID}D:PAI(A;;FA;;;${SAMPLE_SID})`,
      `D:(A;;GA;;;${SAMPLE_SID})`,
      `D:P(A;;GA;;;${SAMPLE_SID})(A;;GA;;;WD)`,
      `D:P(A;;GA;;;${SAMPLE_SID})(A;;GA;;;BU)`,
      `D:P(A;;GA;;;${SAMPLE_SID})(A;;GA;;;BA)`,
      `D:P(A;;GA;;;${SAMPLE_SID})(A;;GA;;;SY)`,
      `D:P(A;;GA;;;${SAMPLE_SID})(A;;GA;;;AU)`,
      `O:BAD:P(A;;GA;;;${SAMPLE_SID})`,
      `O:SYD:P(A;;GA;;;${SAMPLE_SID})`,
      "D:P(A;;GA;;;S-1-5-21-1-2-3-9999)",
      `D:P(A;OICI;GA;;;${SAMPLE_SID})`,
    ];
    for (const sddl of rejected) {
      expect(validateUserOnlySddl(sddl, SAMPLE_SID).ok, sddl).toBe(false);
      expect(validateUserOnlyFsSddl(sddl, SAMPLE_SID).ok, sddl).toBe(false);
    }

    expect(isValidWindowsSid("S-1-5-21-1)(A;;GA;;;WD")).toBe(false);
    expect(isValidWindowsSid("WD")).toBe(false);
    expect(isValidWindowsSid("S-1-5")).toBe(false);
    expect(isValidWindowsSid("S-1-05-21-1-2-3")).toBe(false);
    expect(isValidWindowsSid("S-1-5-021-1-2-3")).toBe(false);
    expect(isValidWindowsSid("S-1-281474976710656-1-2")).toBe(false); // 2^48
    expect(isValidWindowsSid("S-1-5-4294967296-1")).toBe(false); // 2^32
    expect(isValidWindowsSid(`S-1-5-${Array(17).fill("1").join("-")}`)).toBe(false); // 19 parts > 18
    expect(isValidWindowsSid("S-1-0-0-0")).toBe(true);
    expect(() => buildUserOnlySddl("S-1-5-21-1)(A;;GA;;;WD")).toThrow();
  });
});

describe("windows-pipe-endpoint discovery schema", () => {
  it("serializes and parses a valid daemon endpoint record and checks SID hash", () => {
    const pipe = formatHardenedWindowsPipeName("daemon", SAMPLE_SID, SAMPLE_NONCE);
    const hash = sidHashForWindowsPipe(SAMPLE_SID);
    const json = serializePipeEndpointJson({
      version: 1,
      pipe,
      pid: 4242,
      processStartTime: "133800000000000000",
      startedAt: "2026-12-10T09:00:00Z",
    });
    expect(parsePipeEndpointJson(json, { expectedSidHash: hash })).toEqual({
      version: 1,
      pipe,
      pid: 4242,
      processStartTime: "133800000000000000",
      startedAt: "2026-12-10T09:00:00Z",
    });
    expect(() => parsePipeEndpointJson(json, { expectedSidHash: "deadbeefcafebabe" })).toThrow(
      /SID hash/,
    );
    const label = redactedWindowsPipeLabel(pipe);
    expect(label).toMatch(/^pipe:daemon#[0-9a-f]{8}$/);
    expect(label).not.toContain(SAMPLE_NONCE);
    expect(label).not.toContain(hash);
  });

  it("rejects unknown token fields, oversized files, non-daemon pipes, invalid pid, and bad start time", () => {
    const daemonPipe = formatHardenedWindowsPipeName("daemon", SAMPLE_SID, SAMPLE_NONCE);
    const operatorPipe = formatHardenedWindowsPipeName("operator", SAMPLE_SID, SAMPLE_NONCE);

    expect(() =>
      parsePipeEndpointJson(
        JSON.stringify({
          version: 1,
          pipe: daemonPipe,
          pid: 4242,
          processStartTime: "133800000000000000",
          startedAt: "2026-12-10T09:00:00Z",
          token: "should-never-exist",
        }),
      ),
    ).toThrow(/unexpected field/);

    expect(() => parsePipeEndpointJson(" ".repeat(MAX_PIPE_ENDPOINT_BYTES + 1))).toThrow(/exceeds/);
    expect(() =>
      parsePipeEndpointJson(
        JSON.stringify({
          version: 1,
          pipe: operatorPipe,
          pid: 4242,
          processStartTime: "133800000000000000",
          startedAt: "2026-12-10T09:00:00Z",
        }),
      ),
    ).toThrow(/daemon pipe/);
    expect(() =>
      parsePipeEndpointJson(
        JSON.stringify({
          version: 1,
          pipe: daemonPipe,
          pid: 0,
          processStartTime: "133800000000000000",
          startedAt: "2026-12-10T09:00:00Z",
        }),
      ),
    ).toThrow(/pid/);
    expect(() =>
      parsePipeEndpointJson(
        JSON.stringify({
          version: 1,
          pipe: daemonPipe,
          pid: 0x1_0000_0000,
          processStartTime: "133800000000000000",
          startedAt: "2026-12-10T09:00:00Z",
        }),
      ),
    ).toThrow(/32-bit integer/);
    expect(() =>
      parsePipeEndpointJson(
        JSON.stringify({
          version: 1,
          pipe: daemonPipe,
          pid: 4242,
          processStartTime: "133800000000000000",
          startedAt: "2026-02-30T09:00:00Z",
        }),
      ),
    ).toThrow(/ISO-8601/);
    const longBadKey = `bad\x01${"k".repeat(100)}`;
    expect(() =>
      parsePipeEndpointJson(
        JSON.stringify({
          version: 1,
          pipe: daemonPipe,
          pid: 4242,
          processStartTime: "133800000000000000",
          startedAt: "2026-12-10T09:00:00Z",
          [longBadKey]: 1,
        }),
      ),
    ).toThrow(/unexpected field "bad\?k{28}"/);
    expect(() =>
      parsePipeEndpointJson(
        JSON.stringify({
          version: 1,
          pipe: daemonPipe,
          pid: 4242,
          processStartTime: "0",
          startedAt: "2026-12-10T09:00:00Z",
        }),
      ),
    ).toThrow(/processStartTime/);
  });

  it("resolves default Windows endpoint path from LOCALAPPDATA", () => {
    expect(
      defaultWindowsPipeEndpointPath({ LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local" }),
    ).toBe("C:\\Users\\alice\\AppData\\Local\\Browxai\\run\\pipe-endpoint.json");
    expect(
      defaultWindowsPipeEndpointPath({ localappdata: "C:\\Users\\alice\\AppData\\Local" }),
    ).toBe("C:\\Users\\alice\\AppData\\Local\\Browxai\\run\\pipe-endpoint.json");
    expect(() => defaultWindowsPipeEndpointPath({ LOCALAPPDATA: "\\\\evil\\share" })).toThrow(
      /LOCALAPPDATA/,
    );
    expect(() =>
      defaultWindowsPipeEndpointPath({ LOCALAPPDATA: "C:\\Users\\alice\x00\\Local" }),
    ).toThrow(/LOCALAPPDATA/);
    expect(() => defaultWindowsPipeEndpointPath({})).toThrow(/LOCALAPPDATA/);
  });
});
