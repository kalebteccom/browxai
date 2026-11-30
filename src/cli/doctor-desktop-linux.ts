// Linux desktop helper rows for `browxai doctor` (RFC 0016 section 11).
// Placeholder returning the "no helper ships" row until the Linux helper slice fills it.

import type { Check } from "./doctor.js";

export function linuxDesktopHelperRows(): Check[] {
  return [
    {
      name: "desktop",
      ok: true,
      info: true,
      detail:
        "no desktop helper ships in this build, so linux-app sessions refuse with linux-app-helper-missing",
    },
  ];
}
