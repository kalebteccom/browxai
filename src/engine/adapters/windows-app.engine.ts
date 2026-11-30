// The windows-app engine registration: plain desktop apps on Windows, through
// UI Automation and SendInput from a signed helper (RFC 0016 Phase 2).
//
// It registers on every OS. A session on another OS refuses with
// `windows-app-os-unsupported`, and on Windows it refuses with
// `windows-app-helper-missing` until a release ships the helper. The shared
// registration, the session open order and the policy live in `./desktop/`.

import { registerDesktopEngine } from "./desktop/register-desktop-engine.js";

registerDesktopEngine("windows-app");
