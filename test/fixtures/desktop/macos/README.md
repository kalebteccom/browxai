# macOS AppKit Desktop Fixture

Minimal macOS 14+ AppKit app for manual verification of `macos-app` (`test/keystone/macos-app.keystone.test.ts`).

The keystone test locates the running app by bundle identifier `com.kalebtec.browxai.fixture-macos`. A bare Mach-O binary compiled directly with `swiftc` has no `Info.plist` or bundle identifier, so build it as a `.app` bundle with `scripts/macos/build-fixture-app.sh`.

## Manual keystone steps (macOS 14+)

1. Build the fixture `.app` bundle into a fresh directory outside the repo:

   ```bash
   scripts/macos/build-fixture-app.sh /tmp/browxai-fixture-out
   ```

   This compiles `main.swift` for `arm64` (override with `BROWXAI_ARCHS="x86_64"` or `BROWXAI_ARCHS="universal"`), writes `Contents/Info.plist` with `CFBundleIdentifier` `com.kalebtec.browxai.fixture-macos`, and ad-hoc signs `/tmp/browxai-fixture-out/BrowxaiFixture.app`.

2. Build and start the macOS desktop helper from a terminal on a private socket path (absolute path, user-owned `0700` parent directory, at most 103 bytes):

   ```bash
   mkdir -p -m 700 "$HOME/.browxai-dev"
   swiftc -O -target arm64-apple-macos14.0 \
     macos/desktop-helper/protocol.swift \
     macos/desktop-helper/peer-auth.swift \
     macos/desktop-helper/accessibility.swift \
     macos/desktop-helper/capture.swift \
     macos/desktop-helper/input.swift \
     macos/desktop-helper/main.swift \
     -o "$HOME/.browxai-dev/browxai-desktop-helper"
   "$HOME/.browxai-dev/browxai-desktop-helper" --socket "$HOME/.browxai-dev/desktop-helper.sock"
   ```

3. Grant **Accessibility** and **Screen Recording** to the **Terminal** app (or whichever terminal emulator runs the helper) in **System Settings -> Privacy & Security**. Development binaries started from a terminal inherit the terminal app's TCC identity.

4. Launch the fixture app from another terminal:

   ```bash
   open /tmp/browxai-fixture-out/BrowxaiFixture.app
   ```

5. Run the macOS keystone test against the helper socket and allowlisted bundle ID:

   ```bash
   BROWX_KEYSTONE_DESKTOP_HELPER="$HOME/.browxai-dev/desktop-helper.sock" \
     BROWX_KEYSTONE_MACOS_APPS=com.kalebtec.browxai.fixture-macos \
     pnpm test:keystone test/keystone/macos-app.keystone.test.ts
   ```

## Exposed controls (`accessibilityIdentifier`)

- `fixture-main-window`: main window
- `fixture-name-input`: editable text field (`NSTextField`)
- `fixture-password-input`: secure field (`NSSecureTextField`) whose value must never be read back
- `fixture-remember-checkbox`: checkbox toggling the status label
- `fixture-submit-button`: button updating the status label from the name field
- `fixture-status-label`: read-only label
