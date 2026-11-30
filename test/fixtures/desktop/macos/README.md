# macOS AppKit Desktop Fixture

Small AppKit test application with known `accessibilityIdentifier` values and an `NSSecureTextField`, used for manual verification of the `macos-app` desktop helper (`test/keystone/macos-app.keystone.test.ts`).

## Controls

| Identifier                  | AppKit class          | Role                                                            |
| --------------------------- | --------------------- | --------------------------------------------------------------- |
| `fixture-main-window`       | `NSWindow`            | `AXWindow` (`window`)                                           |
| `fixture-name-input`        | `NSTextField`         | `AXTextField` (`textbox`)                                       |
| `fixture-password-input`    | `NSSecureTextField`   | `AXTextField` / `AXSecureTextField` (`textbox`, `secure: true`) |
| `fixture-remember-checkbox` | `NSButton` (checkbox) | `AXCheckBox` (`checkbox`)                                       |
| `fixture-submit-button`     | `NSButton`            | `AXButton` (`button`)                                           |
| `fixture-status-label`      | `NSTextField` (label) | `AXStaticText` (`text`)                                         |

## Building on macOS

```bash
swiftc -O -target arm64-apple-macos14.0 \
  test/fixtures/desktop/macos/main.swift \
  -o /tmp/browxai-fixture-macos
```
