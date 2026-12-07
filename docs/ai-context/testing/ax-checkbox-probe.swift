// Read-only probe: how an app's check boxes answer the Accessibility reads the
// Browxai desktop helper makes for a checked state.
//
// Run:
//   swift docs/ai-context/testing/ax-checkbox-probe.swift <pid>
//   swift docs/ai-context/testing/ax-checkbox-probe.swift "$(pgrep -x Arc)"
//
// The terminal that runs it needs the Accessibility grant (System Settings,
// Privacy & Security, Accessibility). Without it every read fails and the probe
// says so. It sets nothing: no attribute write, no action, no input. It reads
// the app's AXManualAccessibility and AXEnhancedUserInterface flags and prints
// them, so a run with the web tree off can be told from one with it on.
//
// It walks every window of the process (at most 40 levels and 20,000 elements)
// and, for each check box, radio button, switch or toggle (the helper's toggle
// rule in macos/desktop-helper/ax-toggle-model.swift), prints:
//   - AXRole and AXSubrole;
//   - AXValue read by AXUIElementCopyAttributeValue and by
//     AXUIElementCopyMultipleAttributeValues: the AXError name and the Core
//     Foundation type of what came back, and the value only when it is a number
//     or a boolean;
//   - AXValueDescription and AXSelected the same way (type only for a string);
//   - the attribute names the element supports (AXUIElementCopyAttributeNames).
// It never prints a title, a description, a label or a string value. An element
// whose subrole is AXSecureTextField or whose role description says password
// gets no value read at all.

import ApplicationServices
import Foundation

let maxDepth = 40
let maxElements = 20_000

let toggleRoles: Set<String> = ["AXCheckBox", "AXRadioButton", "AXSwitch", "AXToggle"]
let toggleSubroles: Set<String> = ["AXSwitch", "AXToggle"]

let errorNames: [Int32: String] = [
    0: "kAXErrorSuccess",
    -25200: "kAXErrorFailure",
    -25201: "kAXErrorIllegalArgument",
    -25202: "kAXErrorInvalidUIElement",
    -25203: "kAXErrorInvalidUIElementObserver",
    -25204: "kAXErrorCannotComplete",
    -25205: "kAXErrorAttributeUnsupported",
    -25206: "kAXErrorActionUnsupported",
    -25207: "kAXErrorNotificationUnsupported",
    -25208: "kAXErrorNotImplemented",
    -25209: "kAXErrorNotificationAlreadyRegistered",
    -25210: "kAXErrorNotificationNotRegistered",
    -25211: "kAXErrorAPIDisabled",
    -25212: "kAXErrorNoValue",
    -25213: "kAXErrorParameterizedAttributeUnsupported",
    -25214: "kAXErrorNotEnoughPrecision",
]

func errorName(_ err: AXError) -> String {
    errorNames[err.rawValue] ?? "AXError(\(err.rawValue))"
}

func typeName(_ value: CFTypeRef?) -> String {
    guard let value = value else { return "none" }
    return CFCopyTypeIDDescription(CFGetTypeID(value)) as String
}

/// The value only when it is a number or a boolean; a type for anything else.
func shown(_ value: CFTypeRef?) -> String {
    guard let value = value else { return "" }
    if CFGetTypeID(value) == CFBooleanGetTypeID() {
        return " value=\(CFBooleanGetValue((value as! CFBoolean)) ? "true" : "false")"
    }
    if CFGetTypeID(value) == CFNumberGetTypeID() {
        return " value=\((value as! NSNumber).stringValue)"
    }
    return ""
}

/// The AXError an AXValue sentinel in a multiple-attribute answer stands for.
func inlineError(_ value: CFTypeRef) -> AXError? {
    guard CFGetTypeID(value) == AXValueGetTypeID() else { return nil }
    let axValue = value as! AXValue
    guard AXValueGetType(axValue) == .axError else { return nil }
    var err = AXError.failure
    _ = AXValueGetValue(axValue, .axError, &err)
    return err
}

func single(_ element: AXUIElement, _ attribute: String) -> (AXError, CFTypeRef?) {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    return (err, err == .success ? value : nil)
}

func string(_ element: AXUIElement, _ attribute: String) -> String? {
    single(element, attribute).1 as? String
}

func singleLine(_ element: AXUIElement, _ attribute: String) -> String {
    let (err, value) = single(element, attribute)
    return "\(attribute) single: \(errorName(err)) \(typeName(value))\(shown(value))"
}

func multipleLine(_ element: AXUIElement, _ attribute: String) -> String {
    var values: CFArray?
    let err = AXUIElementCopyMultipleAttributeValues(element, [attribute] as CFArray, [], &values)
    guard err == .success, let list = values as [AnyObject]?, let first = list.first else {
        return "\(attribute) multiple: call \(errorName(err))"
    }
    if let inline = inlineError(first) {
        return "\(attribute) multiple: \(errorName(inline)) none"
    }
    return "\(attribute) multiple: kAXErrorSuccess \(typeName(first))\(shown(first))"
}

func looksSecure(_ element: AXUIElement) -> Bool {
    if string(element, kAXSubroleAttribute as String) == "AXSecureTextField" { return true }
    let description = string(element, kAXRoleDescriptionAttribute as String)?.lowercased() ?? ""
    return description.contains("password") || description.contains("secure")
}

func report(_ element: AXUIElement, index: Int, depth: Int) {
    let role = string(element, kAXRoleAttribute as String) ?? "none"
    let subrole = string(element, kAXSubroleAttribute as String) ?? "none"
    print("toggle \(index) (depth \(depth)): AXRole \(role), AXSubrole \(subrole)")
    if looksSecure(element) {
        print("  secure element: no value read")
    } else {
        print("  " + singleLine(element, kAXValueAttribute as String))
        print("  " + multipleLine(element, kAXValueAttribute as String))
        print("  " + singleLine(element, kAXValueDescriptionAttribute as String))
        print("  " + singleLine(element, kAXSelectedAttribute as String))
    }
    var names: CFArray?
    let namesErr = AXUIElementCopyAttributeNames(element, &names)
    let list = (names as? [String]) ?? []
    print("  attributes (\(errorName(namesErr))): \(list.joined(separator: " "))")
}

guard CommandLine.arguments.count == 2, let pid = pid_t(CommandLine.arguments[1]), pid > 0 else {
    FileHandle.standardError.write(Data("usage: swift ax-checkbox-probe.swift <pid>\n".utf8))
    exit(2)
}
if !AXIsProcessTrusted() {
    FileHandle.standardError.write(Data("this terminal has no Accessibility grant: every read will fail\n".utf8))
}

let app = AXUIElementCreateApplication(pid)
AXUIElementSetMessagingTimeout(app, 2.0)
for flag in ["AXManualAccessibility", "AXEnhancedUserInterface"] {
    print("app " + singleLine(app, flag))
}

var windowsRaw: CFTypeRef?
let windowsErr = AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &windowsRaw)
let windows = (windowsRaw as? [AXUIElement]) ?? []
print("windows: \(windows.count) (\(errorName(windowsErr)))")

var visited = 0
var found = 0
var stack: [(AXUIElement, Int)] = windows.reversed().map { ($0, 0) }
while let (element, depth) = stack.popLast() {
    visited += 1
    if visited > maxElements {
        print("stopped at \(maxElements) elements")
        break
    }
    AXUIElementSetMessagingTimeout(element, 2.0)
    let role = string(element, kAXRoleAttribute as String) ?? ""
    let subrole = string(element, kAXSubroleAttribute as String)
    if toggleRoles.contains(role) || subrole.map(toggleSubroles.contains) == true {
        found += 1
        report(element, index: found, depth: depth)
    }
    if depth >= maxDepth { continue }
    var childrenRaw: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenRaw) == .success,
        let children = childrenRaw as? [AXUIElement]
    {
        for child in children.reversed() { stack.append((child, depth + 1)) }
    }
}
print("visited \(visited) elements, \(found) toggles")
