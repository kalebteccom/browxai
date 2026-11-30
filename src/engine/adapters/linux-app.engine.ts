// The linux-app engine registration: plain desktop apps on Linux, through AT-
// SPI2 and XTest from a helper (RFC 0016 Phase 3).
//
// It registers on every OS. A session on another OS refuses with
// `linux-app-os-unsupported`, and on Linux it refuses with
// `linux-app-helper-missing` until a release ships the helper. The shared
// registration, the session open order and the policy live in `./desktop/`.

import { registerDesktopEngine } from "./desktop/register-desktop-engine.js";

registerDesktopEngine("linux-app");
