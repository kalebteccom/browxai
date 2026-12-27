// RFC 0027 Slice HS4 unit tests: Windows NTFS ACL verifier, icacls parser,
// localized principal SID fallback, fail-closed paths, and wiring into
// assertSafeHelperOverride and inspectHelperDir.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { helperPaths, inspectHelperDir, type HelperLayoutContext } from "./helper-layout.js";
import { assertSafeHelperOverride } from "./helper-pins.js";
import {
  isValidWindowsAclPath,
  parseIcaclsOutput,
  parseWhoamiUserIdentity,
  RESOLVE_SID_PS_SCRIPT,
  verifyWindowsPathAcl,
  verifyWindowsPathAndParentAcl,
  WINDOWS_WRITE_RIGHTS,
  type WindowsAclDeps,
} from "./helper-windows-acl.js";

const CURRENT_SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const CURRENT_ACCOUNT = "WORKSTATION\\alice";
const OTHER_USER_SID = "S-1-5-21-1111111111-2222222222-3333333333-1002";

const temps: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "browxai-win-acl-"));
  if (process.platform !== "win32") chmodSync(dir, 0o700);
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) rmSync(temps.pop()!, { recursive: true, force: true });
});

function formatIcacls(
  target: string,
  aces: readonly string[],
  summary = "Successfully processed 1 files; Failed processing 0 files",
): string {
  const [first, ...rest] = aces;
  return [`${target} ${first ?? ""}`, ...rest.map((ace) => `    ${ace}`), "", summary].join("\r\n");
}

function safeAclOutput(target: string): string {
  return formatIcacls(target, [
    "NT AUTHORITY\\SYSTEM:(OI)(CI)(F)",
    "BUILTIN\\Administrators:(OI)(CI)(F)",
    `${CURRENT_ACCOUNT}:(F)`,
    "CREATOR OWNER:(OI)(CI)(IO)(F)",
    "BUILTIN\\Users:(OI)(CI)(RX)",
  ]);
}

function makeDeps(
  outputsByPath: Readonly<Record<string, string>>,
  overrides: Partial<WindowsAclDeps> = {},
): WindowsAclDeps {
  return {
    env: { SystemRoot: "C:\\Windows" },
    execTool: (file, args) => {
      if (file.endsWith("\\whoami.exe")) return `"${CURRENT_ACCOUNT}","${CURRENT_SID}"\r\n`;
      if (file.endsWith("\\icacls.exe")) {
        const target = args[0] ?? "";
        const out = outputsByPath[target];
        if (out === undefined) throw new Error(`unexpected icacls path: ${target}`);
        return out;
      }
      throw new Error(`unexpected tool: ${file}`);
    },
    ...overrides,
  };
}

describe("helper-windows-acl (RFC 0027 HS4)", () => {
  it("allows a locked-down NTFS ACL with current user, SYSTEM, Administrators, CREATOR OWNER, and read-only Users", () => {
    const file = "C:\\Users\\alice\\.browxai-helpers\\bin\\browxai-desktop-helper.exe";
    const parent = "C:\\Users\\alice\\.browxai-helpers\\bin";
    const res = verifyWindowsPathAndParentAcl(
      file,
      "helper binary",
      "parent directory",
      makeDeps({ [file]: safeAclOutput(file), [parent]: safeAclOutput(parent) }),
    );
    expect(res).toEqual({ ok: true });
  });

  it("allows raw trusted SIDs (current user SID, Administrators, SYSTEM, CREATOR OWNER) and mandatory labels", () => {
    const file = "C:\\Program Files\\App Dir\\browxai-desktop-helper.exe";
    const out = formatIcacls(file, [
      `*${CURRENT_SID}:(F)`,
      "S-1-5-32-544:(OI)(CI)(F)",
      "*S-1-5-18:(OI)(CI)(F)",
      "S-1-3-0:(OI)(CI)(IO)(F)",
      "S-1-5-32-545:(I)(RX)",
      "Mandatory Label\\Medium Mandatory Level:(I)(NW)",
    ]);
    expect(
      verifyWindowsPathAcl(file, "helper binary", {
        currentUserSid: CURRENT_SID,
        execTool: () => out,
      }),
    ).toEqual({
      ok: true,
    });
  });

  it("refuses write, modify, full, delete, ACL, and owner grants to untrusted principals and SIDs", () => {
    const file = "C:\\Users\\alice\\helper.exe";
    const unsafeAces = [
      "Everyone:(M)",
      "Everyone:(W)",
      "BUILTIN\\Users:(OI)(CI)(M)",
      "Users:(W)",
      "Authenticated Users:(W)",
      "NT AUTHORITY\\Authenticated Users:(I)(M)",
      "Interactive:(W)",
      "NT AUTHORITY\\INTERACTIVE:(W)",
      "S-1-5-32-545:(W)",
      "*S-1-1-0:(F)",
      "S-1-5-11:(M)",
      "S-1-5-4:(W)",
      "WORKSTATION\\bob:(F)",
    ];
    for (const badAce of unsafeAces) {
      const out = formatIcacls(file, [
        "NT AUTHORITY\\SYSTEM:(F)",
        `${CURRENT_ACCOUNT}:(F)`,
        badAce,
      ]);
      const res = verifyWindowsPathAcl(
        file,
        "helper binary",
        makeDeps(
          { [file]: out },
          { resolvePrincipalSid: (p) => (p === "WORKSTATION\\bob" ? OTHER_USER_SID : undefined) },
        ),
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("windows-acl-unsafe-principal");
        expect(res.targetLabel).toBe("helper binary");
        expect(res.reason).not.toContain("C:\\Users\\alice");
        expect(res.reason).not.toContain("alice");
        expect(res.reason).not.toContain("bob");
      }
    }
    for (const right of [
      "F",
      "M",
      "W",
      "D",
      "WDAC",
      "WO",
      "GA",
      "GW",
      "WD",
      "AD",
      "WA",
      "WEA",
      "DC",
    ]) {
      expect(WINDOWS_WRITE_RIGHTS.has(right)).toBe(true);
      const out = formatIcacls(file, [`${CURRENT_ACCOUNT}:(F)`, `BUILTIN\\Users:(I)(RX,${right})`]);
      expect(verifyWindowsPathAcl(file, "helper binary", makeDeps({ [file]: out })).ok).toBe(false);
    }
  });

  it("handles DENY ACEs accurately without treating them as write grants, while still rejecting ALLOW write ACEs", () => {
    const file = "C:\\Users\\alice\\helper.exe";
    const denyOnly = formatIcacls(file, [
      `${CURRENT_ACCOUNT}:(F)`,
      "Everyone:(DENY)(W)",
      "BUILTIN\\Users:(OI)(CI)(DENY)(M,D)",
      "BUILTIN\\Users:(RX)",
    ]);
    expect(verifyWindowsPathAcl(file, "helper binary", makeDeps({ [file]: denyOnly }))).toEqual({
      ok: true,
    });

    const denyAndAllowWrite = formatIcacls(file, [
      `${CURRENT_ACCOUNT}:(F)`,
      "Everyone:(DENY)(W)",
      "Everyone:(W)",
    ]);
    const res = verifyWindowsPathAcl(
      file,
      "helper binary",
      makeDeps({ [file]: denyAndAllowWrite }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe("windows-acl-unsafe-principal");
  });

  it("refuses when the parent directory has an unsafe ACL even if the file itself is locked down", () => {
    const file = "C:\\Shared\\tools\\browxai-desktop-helper.exe";
    const parent = "C:\\Shared\\tools";
    const res = verifyWindowsPathAndParentAcl(
      file,
      "helper binary",
      "parent directory",
      makeDeps({
        [file]: safeAclOutput(file),
        [parent]: formatIcacls(parent, [
          "NT AUTHORITY\\SYSTEM:(OI)(CI)(F)",
          `${CURRENT_ACCOUNT}:(OI)(CI)(F)`,
          "BUILTIN\\Users:(OI)(CI)(M)",
        ]),
      }),
    );
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe("windows-acl-unsafe-principal");
      expect(res.targetLabel).toBe("parent directory");
    }
  });

  it("handles localized German, Spanish, and French principals safely via SID fallback and fails closed when unresolved", () => {
    const file = "C:\\Users\\alice\\helper.exe";
    const sidMap: Readonly<Record<string, string>> = {
      "BUILTIN\\Administradores": "S-1-5-32-544",
      "VORDEFINIERT\\Administratoren": "S-1-5-32-544",
      "AUTORITE NT\\Système": "S-1-5-18",
      "VORDEFINIERT\\Benutzer": "S-1-5-32-545",
      "BUILTIN\\Utilisateurs": "S-1-5-32-545",
      Todos: "S-1-1-0",
    };

    const localizedSafe = formatIcacls(
      file,
      [
        "AUTORITE NT\\Système:(OI)(CI)(F)",
        "BUILTIN\\Administradores:(OI)(CI)(F)",
        `${CURRENT_ACCOUNT}:(F)`,
      ],
      "Se procesaron correctamente 1 archivos; error al procesar 0 archivos",
    );
    expect(
      verifyWindowsPathAcl(
        file,
        "helper binary",
        makeDeps({ [file]: localizedSafe }, { resolvePrincipalSid: (p) => sidMap[p] }),
      ),
    ).toEqual({ ok: true });

    const unresolved = verifyWindowsPathAcl(
      file,
      "helper binary",
      makeDeps({ [file]: localizedSafe }, { resolvePrincipalSid: () => undefined }),
    );
    expect(unresolved.ok).toBe(false);
    if (!unresolved.ok) expect(unresolved.code).toBe("windows-acl-unsafe-principal");

    for (const [ace, summary] of [
      [
        "VORDEFINIERT\\Benutzer:(OI)(CI)(M)",
        "1 Dateien erfolgreich verarbeitet, bei 0 Dateien ist ein Verarbeitungsfehler aufgetreten.",
      ],
      ["Todos:(W)", "Se procesaron correctamente 1 archivos; error al procesar 0 archivos"],
      [
        "BUILTIN\\Utilisateurs:(M)",
        "1 fichiers correctement traités ; échec du traitement de 0 fichiers",
      ],
    ] as const) {
      const out = formatIcacls(file, [`${CURRENT_ACCOUNT}:(F)`, ace], summary);
      expect(
        verifyWindowsPathAcl(
          file,
          "helper binary",
          makeDeps({ [file]: out }, { resolvePrincipalSid: (p) => sidMap[p] }),
        ).ok,
      ).toBe(false);
      expect(
        verifyWindowsPathAcl(
          file,
          "helper binary",
          makeDeps({ [file]: out }, { resolvePrincipalSid: () => undefined }),
        ).ok,
      ).toBe(false);
    }
  });

  it("fails closed on icacls errors, empty output, unparseable lines, failed counts, missing SID, and invalid paths", () => {
    const file = "C:\\Users\\alice\\helper.exe";

    const icaclsErr = verifyWindowsPathAcl(file, "helper binary", {
      currentUserSid: CURRENT_SID,
      execTool: () => {
        throw new Error("ETIMEDOUT");
      },
    });
    expect(icaclsErr.ok).toBe(false);
    if (!icaclsErr.ok) expect(icaclsErr.code).toBe("windows-acl-icacls-failed");

    const empty = verifyWindowsPathAcl(file, "helper binary", {
      currentUserSid: CURRENT_SID,
      execTool: () => "  \r\n",
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.code).toBe("windows-acl-empty");

    const unparseable = verifyWindowsPathAcl(file, "helper binary", {
      currentUserSid: CURRENT_SID,
      execTool: () => `${file} NT AUTHORITY\\SYSTEM:(F)\r\n    UNPARSEABLE GARBAGE\r\n`,
    });
    expect(unparseable.ok).toBe(false);
    if (!unparseable.ok) expect(unparseable.code).toBe("windows-acl-parse-failed");

    expect(
      parseIcaclsOutput(
        `${file} NT AUTHORITY\\SYSTEM:(F)\r\n\r\nSuccessfully processed 0 files; Failed processing 1 files\r\n`,
        file,
      ),
    ).toEqual({ ok: false, code: "windows-acl-parse-failed" });
    expect(parseIcaclsOutput(`${file} NT AUTHORITY\\SYSTEM:(BOGUS_PERM)\r\n`, file)).toEqual({
      ok: false,
      code: "windows-acl-parse-failed",
    });

    const noSid = verifyWindowsPathAcl(file, "helper binary", {
      currentUserSid: () => undefined,
      execTool: () => {
        throw new Error("icacls should not run when SID is unavailable");
      },
    });
    expect(noSid.ok).toBe(false);
    if (!noSid.ok) expect(noSid.code).toBe("windows-acl-user-sid-unavailable");

    const wildcard = verifyWindowsPathAcl("C:\\Users\\alice\\*.exe", "helper binary", {
      currentUserSid: CURRENT_SID,
    });
    expect(wildcard.ok).toBe(false);
    if (!wildcard.ok) expect(wildcard.code).toBe("windows-acl-invalid-path");

    expect(parseWhoamiUserIdentity(`"${CURRENT_ACCOUNT}","${CURRENT_SID}"\r\n`)).toEqual({
      sid: CURRENT_SID,
      account: CURRENT_ACCOUNT,
    });
    expect(parseWhoamiUserIdentity('"CORP\\alice","bad-sid"')).toBeUndefined();
  });

  it("invokes System32 whoami.exe and icacls.exe with windowsHide and bounded timeout, falling back on unsafe SystemRoot", () => {
    const file = "C:\\Users\\alice\\helper.exe";
    const calls: Array<{ file: string; windowsHide: boolean; timeout: number }> = [];
    const res = verifyWindowsPathAcl(file, "helper binary", {
      env: { SystemRoot: "D:\\Windows" },
      timeoutMs: 999_999,
      execTool: (tool, _args, opts) => {
        calls.push({ file: tool, windowsHide: opts.windowsHide, timeout: opts.timeout });
        return tool.endsWith("\\whoami.exe")
          ? `"${CURRENT_ACCOUNT}","${CURRENT_SID}"\r\n`
          : safeAclOutput(file);
      },
    });
    expect(res).toEqual({ ok: true });
    expect(calls.map((c) => c.file)).toEqual([
      "D:\\Windows\\System32\\whoami.exe",
      "D:\\Windows\\System32\\icacls.exe",
    ]);
    expect(calls.every((c) => c.windowsHide === true && c.timeout <= 15_000)).toBe(true);

    const fallbackCalls: string[] = [];
    verifyWindowsPathAcl(file, "helper binary", {
      env: { SystemRoot: "C:\\Windows\\..\\evil" },
      currentUserSid: CURRENT_SID,
      currentUserAccount: CURRENT_ACCOUNT,
      execTool: (tool) => {
        fallbackCalls.push(tool);
        return safeAclOutput(file);
      },
    });
    expect(fallbackCalls).toEqual(["C:\\Windows\\System32\\icacls.exe"]);
  });

  it("wires win32 NTFS ACL checks into assertSafeHelperOverride and inspectHelperDir while keeping POSIX unchanged", () => {
    const home = makeTempDir();
    const helperDir = join(home, ".browxai-helpers");
    const paths = helperPaths(helperDir, "win32");
    mkdirSync(paths.bin, { recursive: true });
    writeFileSync(paths.binary, "fake-exe");

    const safeAll: WindowsAclDeps = {
      currentUserSid: CURRENT_SID,
      currentUserAccount: CURRENT_ACCOUNT,
      execTool: (_tool, args) => safeAclOutput(args[0]!),
    };
    expect(
      assertSafeHelperOverride(paths.binary, {
        platform: "win32",
        uid: undefined,
        windowsAcl: safeAll,
      }),
    ).toBe(paths.binary);

    expect(() =>
      assertSafeHelperOverride(paths.binary, {
        platform: "win32",
        uid: undefined,
        windowsAcl: {
          currentUserSid: CURRENT_SID,
          currentUserAccount: CURRENT_ACCOUNT,
          execTool: (_tool, args) => {
            const target = args[0]!;
            return target === dirname(paths.binary)
              ? formatIcacls(target, [`${CURRENT_ACCOUNT}:(F)`, "Everyone:(W)"])
              : safeAclOutput(target);
          },
        },
      }),
    ).toThrow(/^desktop-helper-unsafe-path: .*windows-acl-unsafe-principal/);

    const ctxSafe: HelperLayoutContext = {
      env: {},
      home,
      platform: "win32",
      uid: undefined,
      windowsAcl: safeAll,
    };
    expect(inspectHelperDir(helperDir, ctxSafe)).toEqual({ ok: true });

    const badDir = inspectHelperDir(helperDir, {
      ...ctxSafe,
      windowsAcl: {
        currentUserSid: CURRENT_SID,
        currentUserAccount: CURRENT_ACCOUNT,
        execTool: (_tool, args) => {
          const target = args[0]!;
          return target === paths.binary
            ? formatIcacls(target, [`${CURRENT_ACCOUNT}:(F)`, "BUILTIN\\Users:(M)"])
            : safeAclOutput(target);
        },
      },
    });
    expect(badDir.ok).toBe(false);
    if (!badDir.ok) expect(badDir.reason).toContain("windows-acl-unsafe-principal");

    if (process.platform !== "win32") {
      const uid = typeof process.getuid === "function" ? process.getuid() : undefined;
      const posixBin = join(home, "posix-helper");
      writeFileSync(posixBin, "stub");
      chmodSync(posixBin, 0o755);
      let winToolCalled = false;
      expect(
        assertSafeHelperOverride(posixBin, {
          platform: "linux",
          uid,
          windowsAcl: {
            execTool: () => {
              winToolCalled = true;
              throw new Error("must not run on linux");
            },
          },
        }),
      ).toBe(posixBin);
      expect(winToolCalled).toBe(false);
    }
  });

  it("rejects symlink overrides, symlink parents, leading-slash flags, missing-ancestor bypasses, and invalid paths before whoami", () => {
    // 1. Fail-fast path validation before whoami.exe in verifyWindowsPathAndParentAcl.
    let toolCalls = 0;
    for (const badPath of [
      "",
      "/reset",
      "/inheritance:r",
      "C:\\Users\\alice\\*.exe",
      "C:\\bad\x00.exe",
      "\\\\srv\\share\\h.exe",
    ]) {
      const res = verifyWindowsPathAndParentAcl(badPath, "helper binary", "parent directory", {
        execTool: () => {
          toolCalls += 1;
          return "";
        },
      });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.code).toBe("windows-acl-invalid-path");
    }
    expect(toolCalls).toBe(0);
    expect(isValidWindowsAclPath("/reset", "win32")).toBe(false);
    expect(isValidWindowsAclPath("/tmp/a/b", "win32")).toBe(false);
    expect(isValidWindowsAclPath("C:\\Users\\alice\\helper.exe", "win32")).toBe(true);
    expect(() =>
      assertSafeHelperOverride("/reset", {
        platform: "win32",
        uid: undefined,
        windowsAcl: {
          execTool: () => {
            throw new Error("must not spawn icacls on /reset");
          },
        },
      }),
    ).toThrow(/^desktop-helper-unsafe-path: .*windows-acl-invalid-path/);

    // 2. Symlink file and symlink parent directory refused by assertSafeHelperOverride.
    const home = makeTempDir();
    const realDir = join(home, "real");
    mkdirSync(realDir, { mode: 0o700 });
    const realBin = join(realDir, "helper.exe");
    writeFileSync(realBin, "stub");
    const linkBin = join(realDir, "link-helper.exe");
    symlinkSync(realBin, linkBin);
    const linkDir = join(home, "link-dir");
    symlinkSync(realDir, linkDir);
    const safeAll: WindowsAclDeps = {
      currentUserSid: CURRENT_SID,
      currentUserAccount: CURRENT_ACCOUNT,
      execTool: (_t, args) => safeAclOutput(args[0]!),
    };
    expect(() =>
      assertSafeHelperOverride(linkBin, { platform: "win32", uid: undefined, windowsAcl: safeAll }),
    ).toThrow(/^desktop-helper-unsafe-path: .*symlink/);
    expect(() =>
      assertSafeHelperOverride(join(linkDir, "helper.exe"), {
        platform: "win32",
        uid: undefined,
        windowsAcl: safeAll,
      }),
    ).toThrow(/^desktop-helper-unsafe-path: .*symlink/);

    // 3. Missing-ancestor walk in inspectHelperDir catches an unsafe existing ancestor.
    const unsafeAncestor = join(home, "public-root");
    mkdirSync(unsafeAncestor, { mode: 0o700 });
    const nestedHelperDir = join(unsafeAncestor, "missing-a", "missing-b", ".browxai-helpers");
    const nestedRes = inspectHelperDir(nestedHelperDir, {
      env: {},
      home,
      platform: "win32",
      uid: undefined,
      windowsAcl: {
        currentUserSid: CURRENT_SID,
        currentUserAccount: CURRENT_ACCOUNT,
        execTool: (_t, args) =>
          args[0] === unsafeAncestor
            ? formatIcacls(args[0], [`${CURRENT_ACCOUNT}:(OI)(CI)(F)`, "Everyone:(OI)(CI)(M)"])
            : safeAclOutput(args[0]!),
      },
    });
    expect(nestedRes.ok).toBe(false);
    if (!nestedRes.ok) expect(nestedRes.reason).toContain("windows-acl-unsafe-principal");
  });

  it("sets UTF-8 stdin and 10s default timeout on PowerShell SID lookup and caches resolved principals", () => {
    expect(RESOLVE_SID_PS_SCRIPT).toContain(
      "[Console]::InputEncoding = [System.Text.Encoding]::UTF8;",
    );
    const file = "C:\\Users\\alice\\bin\\helper.exe";
    let psCalls = 0,
      psTimeout = 0,
      psInput = "";
    const res = verifyWindowsPathAndParentAcl(file, "helper binary", "parent directory", {
      currentUserSid: CURRENT_SID,
      currentUserAccount: CURRENT_ACCOUNT,
      execTool: (tool, args, opts) => {
        if (tool.endsWith("\\powershell.exe")) {
          psCalls += 1;
          psTimeout = opts.timeout;
          psInput = opts.input ?? "";
          expect(args[3]).toBe(RESOLVE_SID_PS_SCRIPT);
          return "S-1-5-18\r\n";
        }
        return formatIcacls(args[0]!, [
          "AUTORITE NT\\Système:(OI)(CI)(F)",
          `${CURRENT_ACCOUNT}:(F)`,
        ]);
      },
    });
    expect(res).toEqual({ ok: true });
    expect(psCalls).toBe(1);
    expect(psTimeout).toBe(10_000);
    expect(psInput).toBe("AUTORITE NT\\Système");
  });
});
