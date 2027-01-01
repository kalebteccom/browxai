// The `oathtool` credentials provider: self-managed TOTP seeds, no username or password.
// The seed goes to oathtool on standard input and is never an argument.

import {
  runArgv,
  sanitizeCredentialHint,
  type CredentialProvider,
  type CredentialResult,
  type OathtoolConfig,
  type TotpResult,
} from "./credentials-contract.js";

/** The first oathtool release that reads KEY from stdin when it is given as `-`. */
const OATHTOOL_MIN_VERSION = [2, 6, 5] as const;

/** The version in `oathtool --version` output (`oathtool (OATH Toolkit) 2.6.7`) when it is
 *  older than the minimum, else undefined. Output with no version in it counts as current:
 *  the seed goes to stdin either way, and an oathtool that does not read it fails the call. */
function oldOathtoolVersion(output: string): string | undefined {
  const m = /(\d+)\.(\d+)(?:\.(\d+))?\s*$/.exec(output.trim().split(/\r?\n/)[0] ?? "");
  if (!m) return undefined;
  for (const [i, min] of OATHTOOL_MIN_VERSION.entries()) {
    const part = Number(m[i + 1] ?? 0);
    if (part !== min) return part < min ? m[0].trim() : undefined;
  }
  return undefined;
}

export class OathtoolProvider implements CredentialProvider {
  readonly name = "oathtool" as const;
  /** Set once the binary's version has passed, so later calls spawn it once. */
  private versionOk = false;
  constructor(
    private readonly cfg: OathtoolConfig,
    private readonly run: typeof runArgv = runArgv,
  ) {}

  /** The refusal for an oathtool that is missing, does not run or is too old. */
  private async versionRefusal(binary: string): Promise<TotpResult | undefined> {
    if (this.versionOk) return undefined;
    const r = await this.run([binary, "--version"], { timeoutMs: 3000 });
    if (r.spawnError && /ENOENT/.test(r.spawnError)) return this.missing(binary);
    if (!r.ok) {
      return {
        ok: false,
        provider: "oathtool",
        error: `oathtool --version failed (exit ${r.code ?? "?"})`,
        hint:
          sanitizeCredentialHint(r.stderr) ||
          sanitizeCredentialHint(r.spawnError ?? "") ||
          "check that the oathtool binary runs",
      };
    }
    const old = oldOathtoolVersion(r.stdout);
    if (old !== undefined) {
      const min = OATHTOOL_MIN_VERSION.join(".");
      return {
        ok: false,
        provider: "oathtool",
        error: `oathtool ${old} is too old: get_totp needs oathtool ${min} or later`,
        hint:
          `browxai gives oathtool the seed on standard input, which it reads from ${min} on. ` +
          "Upgrade oath-toolkit, or set BROWX_OATHTOOL_BIN to a newer oathtool and restart browxai.",
      };
    }
    this.versionOk = true;
    return undefined;
  }

  private missing(binary: string): TotpResult {
    return {
      ok: false,
      provider: "oathtool",
      error: `oathtool binary "${binary}" not found on PATH`,
      hint: "install oathtool (macOS: `brew install oath-toolkit`; Debian/Ubuntu: `apt install oathtool`)",
    };
  }

  async getTotp(account: string): Promise<TotpResult> {
    const seed = Object.hasOwn(this.cfg.seeds, account) ? this.cfg.seeds[account] : undefined;
    if (typeof seed !== "string" || !seed) {
      return {
        ok: false,
        provider: "oathtool",
        error: `oathtool: no seed registered for account "${account}"`,
        hint:
          'register the seed via BROWX_OATHTOOL_SEEDS="<account>=<BASE32SECRET>,…" or ' +
          "BROWX_OATHTOOL_SEEDS_FILE=<path-to-json>, then restart the server",
      };
    }
    const binary = this.cfg.binary ?? "oathtool";
    const refusal = await this.versionRefusal(binary);
    if (refusal) return refusal;
    // oathtool -b --totp - : base32 seed on stdin, default 6-digit, default 30s step
    const r = await this.run([binary, "-b", "--totp", "-"], {
      timeoutMs: 3000,
      stdin: `${seed}\n`,
    });
    if (r.spawnError && /ENOENT/.test(r.spawnError)) return this.missing(binary);
    if (!r.ok) {
      return {
        ok: false,
        provider: "oathtool",
        error: `oathtool failed (exit ${r.code ?? "?"})`,
        hint:
          sanitizeCredentialHint(r.stderr) ||
          sanitizeCredentialHint(r.spawnError ?? "") ||
          "check the seed value is valid BASE32",
      };
    }
    const code = r.stdout.trim();
    if (!/^\d{6,8}$/.test(code)) {
      return {
        ok: false,
        provider: "oathtool",
        error: `oathtool returned unexpected output (not a 6-8 digit code)`,
        hint: "verify the seed is BASE32 and oathtool's default options haven't been overridden",
      };
    }
    return { ok: true, code, provider: "oathtool" };
  }
  getCredential(_account: string): Promise<CredentialResult> {
    return Promise.resolve({
      ok: false,
      provider: "oathtool",
      error: "oathtool is a TOTP-only backend; it does not store username/password",
      hint: "pair with another provider for credential lookup (1password, bitwarden, lastpass)",
    });
  }
}
