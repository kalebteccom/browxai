// The macos-app engine registration: plain desktop apps on macOS, through the
// Accessibility API and ScreenCaptureKit from a signed helper inside
// Browxai.app (RFC 0016 Phase 1).
//
// It registers on every OS. A session on another OS refuses with
// `macos-app-os-unsupported`, and on macOS it connects to (or starts) the
// signed helper inside Browxai.app, refusing with `macos-app-helper-missing`
// when nothing answers. The shared registration, the session open order and
// the policy live in `./desktop/`.

import { registerDesktopEngine } from "./desktop/register-desktop-engine.js";

registerDesktopEngine("macos-app");
