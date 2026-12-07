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
// A live Chromium run (Arc) showed check boxes with no state and no value at
// all. For a toggle whose first read gives no state, the walk now reads the
// same AXValue once more with a single-attribute call, then AXValueDescription,
// both inside `axNodeValue` (accessibility.swift). When none of them gives a
// state, the walk counts the toggle and, for the first few, keeps what each
// read saw: the AXError name and the Core Foundation type of the value, never
// the value. The helper logs that on stderr and returns it in the tree result,
// so the daemon writes it to its own log.
//
// AXSelected is not read as a checked state: on a check box it means
// selection, and a false there would show a checked box as unchecked.
//
// Foundation only, apart from the wire types in protocol.swift, so the local
// self-check (macos/launcher/status-model-check.swift) covers every shape.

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
/// shapes below; nil for any other role or value. The words are the English
/// value descriptions a toggle may give; another language gives no state.
func axToggleState(role: String, subrole: String?, value: String?) -> String? {
    guard axIsToggle(role: role, subrole: subrole) else { return nil }
    guard let raw = value?.trimmingCharacters(in: .whitespaces).lowercased(), !raw.isEmpty else { return nil }
    switch raw {
    case "1", "true", "on", "yes", "checked": return "true"
    case "0", "false", "off", "no", "unchecked", "not checked": return "false"
    case "2", "mixed", "partially checked", "indeterminate": return "mixed"
    default: return nil
    }
}

/// How many toggles without a state the walk describes read by read.
let axToggleGapSampleLimit = 3

/// The messaging timeout's AXError (`kAXErrorCannotComplete`).
private let axErrorCannotCompleteRaw: Int32 = -25204

/// Whether the walk reads a toggle's value again after its first read gave no
/// state. Not when the first read already went one attribute at a time, and
/// not when it ran into the messaging timeout, so a hung app costs no more.
func axToggleShouldReread(stateFromFirstRead: String?, firstReadError: Int32, firstReadWasSingle: Bool) -> Bool {
    return stateFromFirstRead == nil && !firstReadWasSingle && firstReadError != axErrorCannotCompleteRaw
}

/// The Core Foundation type name of a value that came back (`CFNumber`,
/// `CFBoolean`, `CFString`, `CFAttributedString`, `AXValue`), or `none`.
/// Only the type: the gap log never carries a value.
func axCFTypeName(_ raw: AnyObject?) -> String {
    guard let value = raw else { return "none" }
    return CFCopyTypeIDDescription(CFGetTypeID(value)) as String
}

/// The stderr line for one toggle without a state: its role and each read.
func axToggleGapSampleDiagnostic(_ gap: WireToggleGap) -> String {
    let reads = gap.reads.map { "\($0.attribute) \($0.call) \($0.error) \($0.valueType)" }.joined(separator: "; ")
    let role = gap.subrole.map { "\(gap.role)/\($0)" } ?? gap.role
    return "tree walk: \(role) without a state: \(reads)"
}
