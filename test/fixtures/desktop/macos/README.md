# macOS AppKit Desktop Fixture

Minimal macOS 14+ AppKit app for manual verification of `macos-app` (`test/keystone/macos-app.keystone.test.ts`).

The keystone test locates the running app by bundle identifier `com.kalebtec.fixture-macos`. A bare Mach-O binary compiled directly with `swiftc` has no `Info.plist` or bundle identifier, so build it as a `.app` bundle with `scripts/macos/build-fixture-app.sh`.

## Manual keystone steps (macOS 14+)

1. Build the fixture `.app` bundle into a fresh directory outside the repo:

   ```bash
   scripts/macos/build-fixture-app.sh /tmp/browxai-fixture-out
   ```

   This compiles `main.swift` for `arm64` (override with `BROWXAI_ARCHS="x86_64"` or `BROWXAI_ARCHS="universal"`), writes `Contents/Info.plist` with `CFBundleIdentifier` `com.kalebtec.fixture-macos`, and ad-hoc signs `/tmp/browxai-fixture-out/BrowxaiFixture.app`.

2. Build and start the macOS desktop helper from a terminal on a private socket path (absolute path, user-owned `0700` parent directory, at most 103 bytes):

   ```bash
   mkdir -p -m 700 "$HOME/.browxai-dev"
   swiftc -O -D BROWXAI_DEV_UNSIGNED_PEER -target arm64-apple-macos14.0 \
     macos/desktop-helper/protocol.swift \
     macos/desktop-helper/peer-auth.swift \
     macos/desktop-helper/accessibility.swift \
     macos/desktop-helper/capture.swift \
     macos/desktop-helper/ax-action-model.swift \
     macos/desktop-helper/ax-read-model.swift \
     macos/desktop-helper/ax-secure-model.swift \
     macos/desktop-helper/input.swift \
     macos/desktop-helper/lifecycle.swift \
     macos/desktop-helper/serve-model.swift \
     macos/desktop-helper/ax-tree-journal.swift \
     macos/desktop-helper/ax-tree.swift \
     macos/desktop-helper/human-idle-model.swift \
     macos/desktop-helper/held-mouse-model.swift \
     macos/desktop-helper/ax-path-model.swift \
     macos/desktop-helper/ax-toggle-model.swift \
     macos/desktop-helper/mouse-drag-model.swift \
     macos/desktop-helper/key-layout-model.swift \
     macos/desktop-helper/main.swift \
     -o "$HOME/.browxai-dev/browxai-desktop-helper"
   BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER=1 \
     "$HOME/.browxai-dev/browxai-desktop-helper" \
     --socket "$HOME/.browxai-dev/desktop-helper.sock"
   ```

   Only the helper process reads `BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER=1` (the Node driver and keystone test do not read it and cannot pass it). Without it, an unsigned local build has no Apple Team ID and rejects every peer (`helper has no Team ID; for unsigned development build it with -D BROWXAI_DEV_UNSIGNED_PEER and set BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER=1`). The variable works only in a helper compiled with `-D BROWXAI_DEV_UNSIGNED_PEER` that has no Team ID, as above. `scripts/macos/build-app.sh` never passes the flag, so a helper from `Browxai.app` ignores the variable.

   > **Warning:** `BROWX_DESKTOP_HELPER_ALLOW_UNSIGNED_PEER=1` disables the Apple Team ID and bundled-Node code-signature check (`com.kalebtec.browxai.node`) and accepts any same-UID process on the socket (logging each admitted connection to stderr). Use it for unsigned local development only, and never pass the compiler flag in a build you distribute.

3. Grant **Accessibility** and **Screen Recording** to the **Terminal** app (or whichever terminal emulator runs the helper) in **System Settings -> Privacy & Security**. Development binaries started from a terminal inherit the terminal app's TCC identity.

4. Launch the fixture app from another terminal:

   ```bash
   open /tmp/browxai-fixture-out/BrowxaiFixture.app
   ```

5. Run the macOS keystone test from a checkout with a fresh install of the repo's pinned dev dependencies (`pnpm install --frozen-lockfile` in a clean worktree of `main`; an older checkout with stale `node_modules` carrying an earlier Vitest fails with a Tinypool `minThreads`/`maxThreads` `RangeError`):

   ```bash
   pnpm install --frozen-lockfile --ignore-scripts
   BROWX_KEYSTONE_DESKTOP_HELPER="$HOME/.browxai-dev/desktop-helper.sock" \
     BROWX_KEYSTONE_MACOS_APPS=com.kalebtec.fixture-macos \
     pnpm test:keystone test/keystone/macos-app.keystone.test.ts
   ```

## Exposed controls (`accessibilityIdentifier`)

- `fixture-main-window`: main window
- `fixture-name-input`: editable text field (`NSTextField`)
- `fixture-password-input`: secure field (`NSSecureTextField`) whose value must never be read back
- `fixture-remember-checkbox`: checkbox toggling the status label
- `fixture-submit-button`: button updating the status label from the name field
- `fixture-status-label`: read-only label
