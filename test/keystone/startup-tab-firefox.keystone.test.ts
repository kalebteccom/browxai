// Keystone: fresh persistent Firefox launches start with one page and commit their
// first navigate (support/startup-tab.ts). The incognito launches are in
// startup-tab-firefox-incognito, so the two can run on different CI shards.

import { startupTabKeystone } from "./support/startup-tab.js";

startupTabKeystone("firefox", ["persistent"]);
