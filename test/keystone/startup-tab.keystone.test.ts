// Keystone: fresh Chromium launches start with one page and commit their first
// navigate (support/startup-tab.ts).

import { startupTabKeystone } from "./support/startup-tab.js";

startupTabKeystone("chromium", ["persistent", "incognito"]);
