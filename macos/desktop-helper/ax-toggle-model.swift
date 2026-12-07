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

// The same live run read AXValue as an empty CFString and AXValueDescription
// as no value on every check box, so the state sits somewhere else. For the
// sampled toggles only, once per walk, the walk also lists the element's
// attribute names and reads the attributes that can hold a number or a
// boolean, reporting the value only when it is one. Anything that can carry
// text (a value, a title, a label, a URL) is left out by name and never read.

/// How many attribute names a sample lists, after sorting.
let axToggleAttributeNameLimit = 64
/// How many attributes a sample reads for a number or a boolean.
let axToggleScalarLimit = 32

/// Attributes the scalar reads never touch: the value the walk reads once
/// through `axNodeValue`, and the ones that hold text, an identifier or a URL.
let axToggleScalarExcludedNames: Set<String> = [
    "AXValue", "AXValueDescription", "AXTitle", "AXDescription", "AXHelp", "AXLabel",
    "AXPlaceholderValue", "AXSelectedText", "AXDOMIdentifier", "AXIdentifier", "AXURL",
    "AXFilename", "AXDocument",
]
/// Any attribute whose name holds one of these is left out as well.
let axToggleScalarExcludedFragments = ["Text", "String", "Title", "Description", "URL"]

/// The attribute names a sample lists: sorted, each once, at most
/// `axToggleAttributeNameLimit`.
func axToggleAttributeNames(_ names: [String]) -> [String] {
    return Array(Set(names).sorted().prefix(axToggleAttributeNameLimit))
}

/// Whether the scalar reads may read `name`.
func axToggleScalarCandidate(_ name: String) -> Bool {
    if axToggleScalarExcludedNames.contains(name) { return false }
    return !axToggleScalarExcludedFragments.contains { name.contains($0) }
}

/// The attributes a sample reads, from its listed names, at most
/// `axToggleScalarLimit`, in the listed order.
func axToggleScalarAttributes(_ listed: [String]) -> [String] {
    return Array(listed.filter(axToggleScalarCandidate).prefix(axToggleScalarLimit))
}

/// A boolean or a finite number. Nothing else is ever kept.
enum AxToggleScalarValue: Equatable {
    case bool(Bool)
    case number(Double)
}

/// The value of one scalar read when it is a CFBoolean or a finite CFNumber;
/// nil for a string, an array, an element, a URL or anything else.
func axToggleScalarValue(_ raw: AnyObject?) -> AxToggleScalarValue? {
    guard let value = raw else { return nil }
    let type = CFGetTypeID(value)
    if type == CFBooleanGetTypeID() { return .bool(CFBooleanGetValue((value as! CFBoolean))) }
    guard type == CFNumberGetTypeID(), let number = value as? NSNumber else { return nil }
    let double = number.doubleValue
    return double.isFinite ? .number(double) : nil
}

/// One scalar read for the wire: the attribute, the type name and the value
/// only when it is a boolean or a number.
func axToggleScalar(attribute: String, raw: AnyObject?) -> WireToggleScalar {
    return WireToggleScalar(attribute: attribute, type: axCFTypeName(raw), value: axToggleScalarValue(raw))
}

/// A scalar's value as the stderr line prints it: `true`, `false`, a whole
/// number without a fraction, or the number as Swift prints it.
func axToggleScalarText(_ value: AxToggleScalarValue) -> String {
    switch value {
    case .bool(let flag): return flag ? "true" : "false"
    case .number(let number):
        if number == number.rounded(), abs(number) < 1e15 { return String(Int64(number)) }
        return String(number)
    }
}

/// The stderr line for one toggle without a state: its role and each read,
/// then, when the walk listed them, whether it has a role description, its
/// attribute names and its number or boolean attributes.
func axToggleGapSampleDiagnostic(_ gap: WireToggleGap) -> String {
    let reads = gap.reads.map { "\($0.attribute) \($0.call) \($0.error) \($0.valueType)" }.joined(separator: "; ")
    let role = gap.subrole.map { "\(gap.role)/\($0)" } ?? gap.role
    var line = "tree walk: \(role) without a state: \(reads)"
    if let has = gap.hasRoleDescription { line += " | role description: \(has ? "yes" : "no")" }
    if let names = gap.attributes { line += " | attributes: \(names.joined(separator: ","))" }
    if let scalars = gap.scalars {
        let items = scalars.map { scalar in
            [scalar.attribute, scalar.type, scalar.value.map(axToggleScalarText)].compactMap { $0 }.joined(separator: " ")
        }
        line += " | scalars: \(items.joined(separator: ", "))"
    }
    return line
}
