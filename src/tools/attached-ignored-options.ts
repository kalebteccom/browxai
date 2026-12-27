// What `open_session` leaves out on an attached session. browxai did not create
// that browser, so creation-time options would act on the user's own context.
// Each one is logged and returned in the result's `warnings`.

import { log } from "../util/logging.js";

export interface AttachedIgnoredOptions {
  seeding: boolean;
  har: boolean;
  hars: boolean;
}

export function attachedIgnoredWarnings(id: string, given: AttachedIgnoredOptions): string[] {
  const warnings: string[] = [];
  if (given.seeding) {
    warnings.push(
      "ignoring storageState/authState for an attached session. browxai does not seed a " +
        "Chrome it does not own. Call inject_storage_state if you do mean to overwrite the " +
        "attached browser's state.",
    );
  }
  if (given.har) {
    warnings.push(
      "ignoring `har` recording for an attached session. browxai cannot set up recording " +
        "on a Chrome it did not create. Call `start_har` after attaching to get a HAR on " +
        "this session. The file is finalized when the context closes.",
    );
  }
  if (given.hars) {
    warnings.push(
      "ignoring `hars` replay for an attached session. The replay routes would apply to " +
        "the whole context of a Chrome browxai does not own. Open a persistent or " +
        "incognito session to replay a HAR.",
    );
  }
  for (const w of warnings) log.warn(`session "${id}": ${w}`);
  return warnings;
}
