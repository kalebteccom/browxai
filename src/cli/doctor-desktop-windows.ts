// Windows desktop helper rows for `browxai doctor` (RFC 0016 section 11).
// Placeholder returning the "no helper ships" row until the Windows helper slice fills it.

import type { Check } from "./doctor.js";

export function windowsDesktopHelperRows(): Check[] {
  return [
    {
      name: "desktop",
      ok: true,
      info: true,
      detail:
        "no desktop helper ships in this build, so windows-app sessions refuse with windows-app-helper-missing",
    },
  ];
}
