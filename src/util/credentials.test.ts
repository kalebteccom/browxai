import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accountError,
  aliasFromAccount,
  applyCredentialToRegistry,
  parseCredentialOrigins,
  parseSeedsEnv,
  resolveCredentialsProvider,
  type ProviderCredentialInternal,
  type RunResult,
} from "./credentials.js";
import { resolveWin32Argv, runArgv } from "./credentials-contract.js";
import { SecretRegistry } from "./secrets.js";

describe("aliasFromAccount", () => {
  it("uppercases + collapses non-identifier characters", () => {
    expect(aliasFromAccount("acme-corp")).toBe("PASSWORD_ACME_CORP");
    expect(aliasFromAccount("foo.bar baz")).toBe("PASSWORD_FOO_BAR_BAZ");
    expect(aliasFromAccount("a/b/c")).toBe("PASSWORD_A_B_C");
  });

  it("guarantees a leading letter when account starts with digit", () => {
    const a = aliasFromAccount("123abc");
    expect(a).toBe("PASSWORD_X_123ABC");
    // SecretRegistry contract: alias must match /^[A-Z][A-Z0-9_]*$/
    expect(/^[A-Z][A-Z0-9_]*$/.test(a)).toBe(true);
  });

  it("falls back to bare prefix on empty input", () => {
    expect(aliasFromAccount("")).toBe("PASSWORD");
    expect(aliasFromAccount("...")).toBe("PASSWORD");
  });

  it("respects a custom prefix", () => {
    expect(aliasFromAccount("acme", "TOKEN")).toBe("TOKEN_ACME");
  });
});

describe("parseSeedsEnv", () => {
  it("parses comma-separated key=value pairs", () => {
    expect(parseSeedsEnv("acct1=ABC,acct2=DEF")).toEqual({ acct1: "ABC", acct2: "DEF" });
  });

  it("returns {} on undefined / empty", () => {
    expect(parseSeedsEnv(undefined)).toEqual({});
    expect(parseSeedsEnv("")).toEqual({});
  });

  it("silently drops malformed entries", () => {
    expect(parseSeedsEnv("good=ok,bad,also=fine,=missingkey,missingvalue=")).toEqual({
      good: "ok",
      also: "fine",
    });
  });

  it("ignores prototype-polluting keys", () => {
    const parsed = parseSeedsEnv("__proto__=BAD,constructor=BAD,prototype=BAD,ok=GOOD");
    expect(parsed).toEqual({ ok: "GOOD" });
    expect(Object.hasOwn(parsed, "__proto__")).toBe(false);
    expect(Object.hasOwn(parsed, "constructor")).toBe(false);
    expect(Object.hasOwn(parsed, "prototype")).toBe(false);
  });
});

describe("resolveCredentialsProvider", () => {
  it("defaults to oathtool when env is unset", () => {
    const r = resolveCredentialsProvider({});
    expect(r.config.provider).toBe("oathtool");
    expect(r.config.warnings).toEqual([]);
    expect(r.provider.name).toBe("oathtool");
  });

  it("honours an explicit provider", () => {
    for (const p of ["1password", "bitwarden", "lastpass", "none"] as const) {
      const r = resolveCredentialsProvider({ BROWX_CREDENTIALS_PROVIDER: p });
      expect(r.config.provider).toBe(p);
      expect(r.provider.name).toBe(p);
    }
  });

  it("warns + falls back to oathtool on unknown provider", () => {
    const r = resolveCredentialsProvider({ BROWX_CREDENTIALS_PROVIDER: "keychain" });
    expect(r.config.provider).toBe("oathtool");
    expect(r.config.warnings.length).toBe(1);
    expect(r.config.warnings[0]).toContain("unknown provider");
  });

  it("normalises case on provider name", () => {
    const r = resolveCredentialsProvider({ BROWX_CREDENTIALS_PROVIDER: "1Password" });
    expect(r.config.provider).toBe("1password");
  });
});

describe("`none` provider", () => {
  it("refuses both calls with a clear hint", async () => {
    const { provider } = resolveCredentialsProvider({ BROWX_CREDENTIALS_PROVIDER: "none" });
    const t = await provider.getTotp("acme");
    expect(t.ok).toBe(false);
    expect(t.hint).toContain("BROWX_CREDENTIALS_PROVIDER");
    const c = await provider.getCredential("acme");
    expect(c.ok).toBe(false);
    expect(c.hint).toContain("BROWX_CREDENTIALS_PROVIDER");
  });
});

describe("oathtool provider — env config (no real binary spawn)", () => {
  it("returns a structured no-seed error when the account isn't registered", async () => {
    const { provider } = resolveCredentialsProvider({
      BROWX_CREDENTIALS_PROVIDER: "oathtool",
      BROWX_OATHTOOL_SEEDS: "other=ABCDEFGHIJKLMNOP",
    });
    const r = await provider.getTotp("acme");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("no seed registered");
    expect(r.hint).toContain("BROWX_OATHTOOL_SEEDS");
  });

  it("reports a missing binary with an install hint (using a guaranteed-absent path)", async () => {
    const { provider } = resolveCredentialsProvider({
      BROWX_CREDENTIALS_PROVIDER: "oathtool",
      BROWX_OATHTOOL_BIN: "/definitely/not/a/real/path/oathtool-xyz",
      BROWX_OATHTOOL_SEEDS: "acme=ABCDEFGHIJKLMNOP",
    });
    const r = await provider.getTotp("acme");
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/not found|failed/i);
    // Either install hint (ENOENT path) or generic failure — both are
    // valid structured-failure shapes; what matters is `ok:false` + a hint.
    expect(r.hint).toBeDefined();
  });

  describe("seed input and version", () => {
    const SEED = "ABCDEFGHIJKLMNOP";
    const setup = (version: string) => {
      const calls: Array<{ argv: readonly string[]; stdin: string | undefined }> = [];
      const run = vi.fn((argv: readonly string[], opts: { stdin?: string } = {}) => {
        calls.push({ argv, stdin: opts.stdin });
        const stdout = argv.includes("--version") ? version : "123456\n";
        return Promise.resolve<RunResult>({ ok: true, stdout, stderr: "", code: 0 });
      });
      const { provider } = resolveCredentialsProvider(
        { BROWX_CREDENTIALS_PROVIDER: "oathtool", BROWX_OATHTOOL_SEEDS: `acme=${SEED}` },
        run,
      );
      return { calls, provider };
    };

    it("passes the seed on stdin and never in argv", async () => {
      const { calls, provider } = setup("oathtool (OATH Toolkit) 2.6.7\nCopyright (C) 2021\n");
      expect(await provider.getTotp("acme")).toEqual({
        ok: true,
        code: "123456",
        provider: "oathtool",
      });
      await provider.getTotp("acme");
      const totp = { argv: ["oathtool", "-b", "--totp", "-"], stdin: `${SEED}\n` };
      expect(calls).toEqual([{ argv: ["oathtool", "--version"], stdin: undefined }, totp, totp]);
      expect(calls.flatMap((c) => c.argv).join(" ")).not.toContain(SEED);
    });

    it.each(["2.6.4", "2.6", "2.5.9", "1.12.6"])("refuses oathtool %s", async (version) => {
      const { calls, provider } = setup(`oathtool (OATH Toolkit) ${version}\nCopyright (C)\n`);
      const r = await provider.getTotp("acme");
      expect(r.ok).toBe(false);
      expect(r.error).toBe(
        `oathtool ${version} is too old: get_totp needs oathtool 2.6.5 or later`,
      );
      expect(r.hint).toContain("BROWX_OATHTOOL_BIN");
      expect(calls).toHaveLength(1);
    });

    it.each(["2.6.5", "2.6.14", "2.7.0", "3.0.0", "unknown"])("accepts %s", async (version) => {
      const { provider } = setup(`oathtool (OATH Toolkit) ${version}\n`);
      expect((await provider.getTotp("acme")).ok).toBe(true);
    });
  });

  it("returns a TOTP-not-supported message on getCredential", async () => {
    const { provider } = resolveCredentialsProvider({ BROWX_CREDENTIALS_PROVIDER: "oathtool" });
    const r = await provider.getCredential("acme");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("TOTP-only");
  });

  it("treats Object.prototype property names as unregistered accounts", async () => {
    const run = vi.fn();
    const { provider } = resolveCredentialsProvider(
      { BROWX_CREDENTIALS_PROVIDER: "oathtool", BROWX_OATHTOOL_SEEDS: "acme=ABCDEFGHIJKLMNOP" },
      run,
    );
    for (const name of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"]) {
      const r = await provider.getTotp(name);
      expect(r.ok, name).toBe(false);
      expect(r.error, name).toContain("no seed registered");
    }
    expect(run).not.toHaveBeenCalled();
  });
});

describe("applyCredentialToRegistry — SecretRegistry integration", () => {
  it("registers the password under an account-derived alias + returns aliasName, never the password", () => {
    const registry = new SecretRegistry();
    const provided: ProviderCredentialInternal = {
      ok: true,
      provider: "1password",
      username: "alice@example.com",
      _password: "hunter2!",
    };
    const result = applyCredentialToRegistry(provided, registry, "acme-corp", [
      "https://app.example.com",
    ]);
    expect(result.ok).toBe(true);
    expect(result.username).toBe("alice@example.com");
    expect(result.aliasName).toBe("PASSWORD_ACME_CORP");
    // Password is NOT in the returned object
    expect(JSON.stringify(result)).not.toContain("hunter2");
    // Registry now masks the password value
    expect(registry.applyMaskInText("logged in with hunter2!")).toBe(
      "logged in with <PASSWORD_ACME_CORP>",
    );
    // And the registry can materialise the alias back to the real value at
    // dispatch (the fill/press substitution path used by SecretRegistry).
    const m = registry.materialize("<PASSWORD_ACME_CORP>", "https://app.example.com");
    expect(m.ok).toBe(true);
    expect(m.materialised).toBe(true);
    expect(m.value).toBe("hunter2!");
  });

  it("refuses when no registry is provided (secrets capability off)", () => {
    const provided: ProviderCredentialInternal = {
      ok: true,
      provider: "1password",
      username: "alice",
      _password: "hunter2",
    };
    const result = applyCredentialToRegistry(provided, null, "acme", ["https://app.example.com"]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("`secrets` capability is not enabled");
    expect(JSON.stringify(result)).not.toContain("hunter2");
  });

  it("surfaces a provider refusal verbatim without leaking _password", () => {
    const registry = new SecretRegistry();
    const refusal: ProviderCredentialInternal = {
      ok: false,
      provider: "bitwarden",
      error: "bw get item failed",
      hint: "ensure $BW_SESSION is set",
    };
    const result = applyCredentialToRegistry(refusal, registry, "acme", ["https://a.example"]);
    expect(result.ok).toBe(false);
    expect(result.error).toBe("bw get item failed");
    expect("_password" in result).toBe(false);
  });

  it("flags an incomplete credential (missing username) without registering", () => {
    const registry = new SecretRegistry();
    const provided: ProviderCredentialInternal = {
      ok: true,
      provider: "1password",
      _password: "hunter2",
    };
    const result = applyCredentialToRegistry(provided, registry, "acme", ["https://a.example"]);
    expect(result.ok).toBe(false);
    expect(result.error).toContain("missing username");
    expect(registry.size()).toBe(0);
  });
});

describe("applyCredentialToRegistry — origin binding", () => {
  const provided: ProviderCredentialInternal = {
    ok: true,
    provider: "bitwarden",
    username: "alice",
    _password: "vault-pass-1",
  };

  it("binds the password to the origins it was fetched for", () => {
    const registry = new SecretRegistry();
    const result = applyCredentialToRegistry(provided, registry, "acme", [
      "https://app.example.com",
    ]);
    expect(result.ok).toBe(true);
    expect(result.origins).toEqual(["https://app.example.com"]);
    expect(registry.materialize("<PASSWORD_ACME>", "https://app.example.com/login").ok).toBe(true);
    for (const url of [
      "https://evil.test/?app.example.com",
      "https://app.example.com.evil.test/",
      "http://app.example.com/login",
    ]) {
      const m = registry.materialize("<PASSWORD_ACME>", url);
      expect(m.ok, url).toBe(false);
      expect(JSON.stringify(m), url).not.toContain("vault-pass-1");
    }
  });

  it("honours an operator list of several origins", () => {
    const registry = new SecretRegistry();
    const result = applyCredentialToRegistry(provided, registry, "acme", [
      "https://app.example.com",
      "sso.example.com",
    ]);
    expect(result.origins).toEqual(["https://app.example.com", "https://sso.example.com"]);
    expect(registry.materialize("<PASSWORD_ACME>", "https://sso.example.com/").ok).toBe(true);
  });

  it("refuses to silently overwrite an existing alias bound to a different account", () => {
    const registry = new SecretRegistry();
    const first = applyCredentialToRegistry(
      { ok: true, provider: "1password", username: "a", _password: "pw-1" },
      registry,
      "foo-bar",
      ["https://a.example"],
    );
    expect(first.ok).toBe(true);
    const second = applyCredentialToRegistry(
      { ok: true, provider: "1password", username: "b", _password: "pw-2" },
      registry,
      "foo_bar",
      ["https://b.example"],
    );
    expect(second.ok).toBe(false);
    expect(second.error).toMatch(/already bound/);
    expect(registry.materialize("<PASSWORD_FOO_BAR>", "https://a.example").value).toBe("pw-1");
  });

  it("refuses to register a password with no origin to bind it to", () => {
    const registry = new SecretRegistry();
    const result = applyCredentialToRegistry(provided, registry, "acme", []);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/no origin/);
    expect(registry.size()).toBe(0);
    expect(JSON.stringify(result)).not.toContain("vault-pass-1");
  });
});

describe("parseCredentialOrigins", () => {
  it("parses per-account origin lists and drops an account whose entry does not parse", () => {
    const warnings: string[] = [];
    const out = parseCredentialOrigins(
      "acme=https://app.acme.test|https://sso.acme.test, other=other.test,bad=https://x.test/login",
      warnings,
    );
    expect(out).toEqual({
      acme: ["https://app.acme.test", "https://sso.acme.test"],
      other: ["other.test"],
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('"bad"');
  });

  it("reaches the resolved config", () => {
    const r = resolveCredentialsProvider({ BROWX_CREDENTIAL_ORIGINS: "acme=https://a.test" });
    expect(r.config.origins).toEqual({ acme: ["https://a.test"] });
  });
});

describe("account allowlist", () => {
  it("accepts the names the vault CLIs use", () => {
    for (const a of [
      "acme",
      "acme-corp",
      "Acme Corp",
      "Shared/Acme",
      "alice@example.com",
      "user+tag@example.com",
      "github.com:alice",
      "3f2c9a1e-8b7d-4c6a-9e0f-1a2b3c4d5e6f",
      "a".repeat(128),
    ]) {
      expect(accountError(a), a).toBeNull();
    }
  });

  it("rejects a leading dash, other characters and over-long names", () => {
    for (const a of [
      "-o",
      "--session=x",
      " acme",
      "",
      "acme;rm",
      "acme\nnext",
      "acme$(id)",
      "a".repeat(129),
    ]) {
      expect(accountError(a), a).toMatch(/not a valid account name/);
    }
  });
});

describe("vault CLIs get `--` before the account", () => {
  function recordingRun(stdout: string) {
    const calls: string[][] = [];
    const run = (argv: readonly string[]): Promise<RunResult> => {
      calls.push([...argv]);
      return Promise.resolve({ ok: true, stdout, stderr: "", code: 0 });
    };
    return { calls, run };
  }

  it("1password", async () => {
    const { calls, run } = recordingRun("123456");
    const { provider } = resolveCredentialsProvider(
      { BROWX_CREDENTIALS_PROVIDER: "1password" },
      run,
    );
    await provider.getTotp("Acme Corp");
    await provider.getCredential("Acme Corp");
    expect(calls).toEqual([
      ["op", "item", "get", "--otp", "--", "Acme Corp"],
      [
        "op",
        "item",
        "get",
        "--fields",
        "label=username,label=password",
        "--format",
        "json",
        "--",
        "Acme Corp",
      ],
    ]);
  });

  it("bitwarden", async () => {
    const { calls, run } = recordingRun("123456");
    const { provider } = resolveCredentialsProvider(
      { BROWX_CREDENTIALS_PROVIDER: "bitwarden" },
      run,
    );
    await provider.getTotp("item-id-1");
    await provider.getCredential("item-id-1");
    expect(calls).toEqual([
      ["bw", "get", "totp", "--", "item-id-1"],
      ["bw", "get", "item", "--", "item-id-1"],
    ]);
  });

  it("bitwarden keeps unparseable output out of its error", async () => {
    const { run } = recordingRun("hunter2-secret");
    const { provider } = resolveCredentialsProvider(
      { BROWX_CREDENTIALS_PROVIDER: "bitwarden" },
      run,
    );
    const res = await provider.getCredential("item-id-1");
    expect(res).toMatchObject({ ok: false, error: "could not parse bw output as JSON" });
    expect(JSON.stringify(res)).not.toContain("hunter2");
  });

  it("lastpass", async () => {
    const { calls, run } = recordingRun("123456");
    const { provider } = resolveCredentialsProvider(
      { BROWX_CREDENTIALS_PROVIDER: "lastpass" },
      run,
    );
    await provider.getTotp("Shared/Acme");
    await provider.getCredential("Shared/Acme");
    expect(calls).toEqual([
      ["lpass", "show", "--field=otp", "--", "Shared/Acme"],
      ["lpass", "show", "--username", "--", "Shared/Acme"],
      ["lpass", "show", "--password", "--", "Shared/Acme"],
    ]);
  });

  it("lastpass preserves whitespace/multi-line passwords and refuses empty username", async () => {
    const runEmpty = (argv: readonly string[]): Promise<RunResult> =>
      Promise.resolve({
        ok: true,
        stdout: argv.includes("--username") ? "\n" : "pw-line-1\npw-line-2\n",
        stderr: "",
        code: 0,
      });
    const emptyRes = await resolveCredentialsProvider(
      { BROWX_CREDENTIALS_PROVIDER: "lastpass" },
      runEmpty,
    ).provider.getCredential("acct");
    expect(emptyRes.ok).toBe(false);
    expect(JSON.stringify(emptyRes)).not.toContain("pw-line-1");

    const runMulti = (argv: readonly string[]): Promise<RunResult> =>
      Promise.resolve({
        ok: true,
        stdout: argv.includes("--username") ? "alice\n" : "  pw-line-1\npw-line-2  \n",
        stderr: "",
        code: 0,
      });
    const multiRes = (await resolveCredentialsProvider(
      { BROWX_CREDENTIALS_PROVIDER: "lastpass" },
      runMulti,
    ).provider.getCredential("acct")) as ProviderCredentialInternal;
    expect(multiRes.ok).toBe(true);
    expect(multiRes.username).toBe("alice");
    expect(multiRes._password).toBe("  pw-line-1\npw-line-2  ");
  });

  it("sanitizes provider stderr hints (URL credentials, API keys, length cap)", async () => {
    const secretKey = `sk-ant-${"a1B2c3D4e5F6g7H8i9J0k1L2m3"}`;
    const stderr =
      `failed https://user:pw@vault.example.com/auth?token=abc ${secretKey} ` + "x".repeat(700);
    const runFail = (): Promise<RunResult> =>
      Promise.resolve({ ok: false, stdout: "", stderr, code: 1 });
    for (const p of ["1password", "bitwarden", "lastpass"] as const) {
      const r = await resolveCredentialsProvider(
        { BROWX_CREDENTIALS_PROVIDER: p },
        runFail,
      ).provider.getTotp("acct");
      expect(r.ok).toBe(false);
      expect(r.hint).not.toContain("pw@");
      expect(r.hint).not.toContain("token=abc");
      expect(r.hint).not.toContain(secretKey);
      expect((r.hint ?? "").length).toBeLessThanOrEqual(513);
    }
  });

  it("puts `--` immediately before the account, last in argv", async () => {
    const { calls, run } = recordingRun("123456");
    for (const p of ["1password", "bitwarden", "lastpass"]) {
      const { provider } = resolveCredentialsProvider({ BROWX_CREDENTIALS_PROVIDER: p }, run);
      await provider.getTotp("acct");
      await provider.getCredential("acct");
    }
    for (const argv of calls) {
      expect(argv.at(-1)).toBe("acct");
      expect(argv.at(-2)).toBe("--");
    }
  });
});

describe("resolveWin32Argv (credentials CLI shims)", () => {
  it("unwraps npm .cmd shims (e.g. bw.cmd) directly to node.exe + JS entrypoint with no cmd.exe", () => {
    const bwShim =
      '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@bitwarden\\cli\\build\\bw.js" %*\r\n';
    const existing = new Set([
      "C:\\npm\\bw.cmd",
      "C:\\npm\\node_modules\\@bitwarden\\cli\\build\\bw.js",
    ]);
    const spec = resolveWin32Argv(["bw", "get", "totp", "--", "acme"], {
      platform: "win32",
      env: { Path: "C:\\npm", SystemRoot: "C:\\Windows" },
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      exists: (p) => existing.has(p),
      readFile: () => bwShim,
    });
    expect(spec).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\npm\\node_modules\\@bitwarden\\cli\\build\\bw.js", "get", "totp", "--", "acme"],
    });

    // Also unwraps explicit .cmd path directly without cmd.exe.
    const explicit = resolveWin32Argv(["C:\\npm\\bw.cmd", "get", "item", "--", "acme"], {
      platform: "win32",
      env: { SystemRoot: "C:\\Windows" },
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      exists: (p) => existing.has(p),
      readFile: () => bwShim,
    });
    expect(explicit).toEqual({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\npm\\node_modules\\@bitwarden\\cli\\build\\bw.js", "get", "item", "--", "acme"],
    });
  });

  it("falls back to validated %SystemRoot%\\System32\\cmd.exe for non-npm .cmd shims", () => {
    const existing = new Set(["C:\\custom\\bw.cmd"]);
    const spec = resolveWin32Argv(["bw", "get", "totp", "--", "acme"], {
      platform: "win32",
      env: { Path: "C:\\custom", SystemRoot: "C:\\Windows" },
      exists: (p) => existing.has(p),
      readFile: () => "@ECHO off\r\ncustom-tool.exe %*\r\n",
    });
    expect(spec).toEqual({
      command: "C:\\Windows\\System32\\cmd.exe",
      args: ["/d", "/s", "/c", '"C:\\custom\\bw.cmd get totp -- acme"'],
      windowsVerbatimArguments: true,
    });
  });

  it("prefers native .exe over .cmd on win32 and refuses metacharacters without echoing secrets", () => {
    const existing = new Set(["C:\\bin\\op.exe", "C:\\custom\\oathtool.cmd"]);
    expect(
      resolveWin32Argv(["op", "item", "get", "--", "Acme Corp"], {
        platform: "win32",
        env: { Path: "C:\\bin" },
        exists: (p) => existing.has(p),
      }),
    ).toEqual({
      command: "C:\\bin\\op.exe",
      args: ["item", "get", "--", "Acme Corp"],
    });

    const seed = "SUPERSECRETTOTPSEED";
    let err: Error | undefined;
    try {
      resolveWin32Argv(["oathtool", "--totp", "--base32", "--", `${seed}&calc`], {
        platform: "win32",
        env: { Path: "C:\\custom", SystemRoot: "C:\\Windows" },
        exists: (p) => existing.has(p),
        readFile: () => "@ECHO off\r\noathtool-bin %*\r\n",
      });
    } catch (e) {
      err = e as Error;
    }
    expect(err).toBeInstanceOf(Error);
    expect(err!.message).toContain("shell metacharacter");
    expect(err!.message).toContain("argument #3");
    expect(err!.message).not.toContain(seed);
  });

  it("never hands a bare or relative name to spawn on win32", async () => {
    const opts = {
      platform: "win32" as const,
      env: { Path: "C:\\bin;.;relative\\dir;\\\\server\\share", SystemRoot: "C:\\Windows" },
      exists: () => false,
    };
    for (const cmd of ["bw", "bw.exe", "bw.cmd", ".\\bw.exe", "tools\\bw.exe", "C:bw.exe"]) {
      let err: NodeJS.ErrnoException | undefined;
      try {
        resolveWin32Argv([cmd, "get", "--", "SECRET-ARG"], opts);
      } catch (e) {
        err = e as NodeJS.ErrnoException;
      }
      expect(err?.code, cmd).toBe("ENOENT");
      expect(err!.message).toContain("ENOENT");
      expect(err!.message).not.toContain("SECRET-ARG");
    }

    const spawn = vi.fn();
    const r = await runArgv(["bw", "get", "--", "SECRET-ARG"], {
      ...opts,
      spawn: spawn as never,
    });
    expect(spawn).not.toHaveBeenCalled();
    expect(r.ok).toBe(false);
    expect(r.spawnError).toMatch(/ENOENT/);
    expect(r.spawnError).not.toContain("SECRET-ARG");
  });

  it("looks up bw.exe and bw.cmd on PATH and keeps an absolute command as given", () => {
    const existing = new Set(["C:\\bin\\bw.exe", "C:\\npm\\bw.cmd"]);
    const reads: string[] = [];
    const opts = {
      platform: "win32" as const,
      env: { Path: "C:\\bin;C:\\npm", SystemRoot: "C:\\Windows" },
      exists: (p: string) => existing.has(p),
      readFile: (p: string) => {
        reads.push(p);
        return "@ECHO off\r\ncustom %*\r\n";
      },
    };
    expect(resolveWin32Argv(["bw.exe", "status"], opts)).toEqual({
      command: "C:\\bin\\bw.exe",
      args: ["status"],
    });
    expect(resolveWin32Argv(["bw.cmd", "status"], opts).command).toBe(
      "C:\\Windows\\System32\\cmd.exe",
    );
    expect(reads).toEqual(["C:\\npm\\bw.cmd"]);
    expect(resolveWin32Argv(["D:/tools/bw.exe", "status"], opts)).toEqual({
      command: "D:\\tools\\bw.exe",
      args: ["status"],
    });
  });

  it.skipIf(process.platform !== "win32")(
    "uses bounded shim reads when no readFile override is provided",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "browx-cred-shim-"));
      try {
        const jsPath = join(dir, "bw.js");
        const shimPath = join(dir, "bw.cmd");
        writeFileSync(jsPath, "", "utf8");
        writeFileSync(
          shimPath,
          `@ECHO off\r\nREM ${"x".repeat(17 * 1024)}\r\n"%_prog%" "%dp0%\\bw.js" %*\r\n`,
          "utf8",
        );
        const spec = resolveWin32Argv([shimPath, "status"], {
          platform: "win32",
          env: { SystemRoot: "C:\\Windows" },
        });
        expect(spec.command).toBe("C:\\Windows\\System32\\cmd.exe");
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("runArgv with a CLI that quits before reading its input", () => {
  it("reports the exit code, and the broken pipe does not surface", async () => {
    const r = await runArgv([process.execPath, "-e", "process.exit(3)"], {
      stdin: "x".repeat(4 * 1024 * 1024),
    });
    expect(r).toMatchObject({ ok: false, code: 3 });
  });
});

describe("runArgv output decoding", () => {
  it("keeps a character that arrives split over two chunks", async () => {
    const script =
      "process.stdout.write(Buffer.from([0xc3]));" +
      "setTimeout(() => process.stdout.write(Buffer.from([0xa9])), 200);";
    const r = await runArgv([process.execPath, "-e", script]);
    expect(r.stdout).toBe("\u00e9");
  });
});
