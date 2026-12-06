// Which Accessibility elements the desktop helper treats as password fields
// (RFC 0016 G10, RFC 0021 section 3.3). The walker never reads the value of
// one, `setValue` refuses one, and typed keys and text refuse while one has the
// focus.
//
// macOS marks a password field with the `AXSecureTextField` subrole. Whether
// Chromium does so for `<input type="password">` once its web tree is on is not
// measured yet (RFC 0021 spike X1), so a text field also counts as secure when
// its role description, identifiers, placeholder or label say "password". A
// false positive hides a value and refuses a fill; a false negative would read
// a password, so the markers err wide.
//
// No Accessibility calls here: the helper reads the attributes and passes plain
// strings in, so the local self-check (macos/launcher/status-model-check.swift)
// covers every rule without a desktop.

import Foundation

let axSecureTextFieldSubrole = "AXSecureTextField"

/// Chromium's attribute for an HTML element's `id`.
let axDomIdentifierAttribute = "AXDOMIdentifier"

/// Roles a person types into. Only these take the marker rule, so a button
/// labelled "Forgot password?" stays readable.
let axTextInputRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox"]

/// Lowercased substrings that mark a password field.
let axPasswordMarkers: [String] = ["password", "passwd", "passcode", "pwd"]

/// The attributes the secure rule reads, as plain strings.
struct AxSecureMarkers: Equatable {
    var role: String? = nil
    var subrole: String? = nil
    var roleDescription: String? = nil
    var identifier: String? = nil
    var domIdentifier: String? = nil
    var placeholder: String? = nil
    var title: String? = nil
    var description: String? = nil
}

private func hasPasswordMarker(_ text: String?) -> Bool {
    guard let lowered = text?.lowercased(), !lowered.isEmpty else { return false }
    return axPasswordMarkers.contains { lowered.contains($0) }
}

/// Whether the element is a password field, by subrole or by marker.
func axLooksSecure(_ m: AxSecureMarkers) -> Bool {
    if m.subrole == axSecureTextFieldSubrole { return true }
    if let description = m.roleDescription?.lowercased(),
        description.contains("secure text") || hasPasswordMarker(description)
    {
        return true
    }
    guard let role = m.role, axTextInputRoles.contains(role) else { return false }
    return [m.identifier, m.domIdentifier, m.placeholder, m.title, m.description].contains(where: hasPasswordMarker)
}

/// What the tree walk shows for one element's value. `readValue` is the only
/// way the walker reads `kAXValueAttribute`, and it is never called for a
/// secure element, whatever the app's web tree state.
func axNodeValue(secure: Bool, readValue: () -> String?) -> String? {
    if secure { return "<secure>" }
    return readValue()
}
