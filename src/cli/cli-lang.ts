// The CLI's language for this process: the `--lang` flag, then the setup
// record's `language` field, then the locale variables, then English (RFC 0024
// section 6.4). The order itself is the pure `resolveLang`; this module only
// reads the record, and only when the flag has not already decided.
//
// A record that is absent, ignored by the reader or holds no language is the
// same as no record. Nothing here throws and nothing is printed.

import { resolveLang, type LocaleEnv, type ResolvedLang } from "../i18n/locale.js";
import {
  readSetupRecord,
  setupRecordPath,
  type SetupRecordRead,
} from "../setup/setup-record-file.js";

export interface CliLangInputs {
  /** The `--lang` value from `parseOutputFlags`. */
  readonly flag?: string;
  readonly env: LocaleEnv;
  /** Reads the setup record. Defaults to this user's record; tests pass a fake. */
  readonly readRecord?: () => SetupRecordRead;
}

const readOwnRecord = (): SetupRecordRead => readSetupRecord(setupRecordPath());

/** The record's language, or undefined when it has none to give. */
function recordLanguage(read: () => SetupRecordRead): ResolvedLang["lang"] | undefined {
  try {
    const result = read();
    return result.state === "ok" ? result.record.language?.value : undefined;
  } catch {
    return undefined;
  }
}

/** The language this CLI process speaks, and which source decided it. */
export function resolveCliLang(inputs: CliLangInputs): ResolvedLang {
  const byFlag = resolveLang({ flag: inputs.flag, env: {} });
  if (byFlag.source === "flag") return byFlag;
  const record = recordLanguage(inputs.readRecord ?? readOwnRecord);
  return resolveLang({ flag: inputs.flag, record, env: inputs.env });
}

/** The language this process speaks, from its own flags-free environment and
 *  this user's setup record. The command registrations pass it to the commands
 *  whose lines come from the catalog. */
export function processCliLang(): ResolvedLang["lang"] {
  return resolveCliLang({ env: process.env }).lang;
}
