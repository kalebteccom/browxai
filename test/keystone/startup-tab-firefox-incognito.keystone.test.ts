// Keystone: fresh incognito Firefox launches start with one page and commit their
// first navigate (support/startup-tab.ts).

import { startupTabKeystone } from "./support/startup-tab.js";

startupTabKeystone("firefox", ["incognito"]);
