// The checked state of a check box, radio button, switch or toggle, from the
// value the tree walk already read (RFC 0016 section 3.1).
//
// AppKit reports a check box's AXValue as a number: 0 off, 1 on, 2 mixed.
// Chromium's web check boxes, radio buttons, switches and toggle buttons use the
// same roles (AXCheckBox and AXRadioButton, a switch or toggle with the AXSwitch
// or AXToggle subrole), and a value can come back as a number, a boolean or a
// string. The walk turns any of them into a string (`"1"`, `"true"`), and this
// rule reads that string. Before, no desktop snapshot showed a checked state.
//
// The value is the one the walk read through `axNodeValue`: a secure element's
// is never read, shows `<secure>`, and has no checked state.
//
// Foundation only, so the local self-check
// (macos/launcher/status-model-check.swift) covers every shape.

import Foundation

/// Raw roles whose value is a checked state.
let axToggleRoles: Set<String> = ["AXCheckBox", "AXRadioButton", "AXSwitch", "AXToggle"]
/// Subroles whose value is a checked state, whatever the role.
let axToggleSubroles: Set<String> = ["AXSwitch", "AXToggle"]

/// Whether the element's value is a checked state.
func axIsToggle(role: String, subrole: String?) -> Bool {
    return axToggleRoles.contains(role) || subrole.map({ axToggleSubroles.contains($0) }) == true
}

/// The tree walk's log line when toggles gave no state: a count, never a value.
func axToggleGapDiagnostic(count: Int) -> String? {
    guard count > 0 else { return nil }
    return "tree walk: \(count) check box, radio button, switch or toggle element\(count == 1 ? "" : "s") gave no value the checked state rule reads"
}

/// `"true"`, `"false"` or `"mixed"` for a toggle role with a value in one of the
/// shapes below; nil for any other role or value.
func axToggleState(role: String, subrole: String?, value: String?) -> String? {
    guard axIsToggle(role: role, subrole: subrole) else { return nil }
    guard let raw = value?.trimmingCharacters(in: .whitespaces).lowercased(), !raw.isEmpty else { return nil }
    switch raw {
    case "1", "true", "on", "yes": return "true"
    case "0", "false", "off", "no": return "false"
    case "2", "mixed": return "mixed"
    default: return nil
    }
}
