// macOS Accessibility (AXUIElement) and NSWorkspace reads (RFC 0016 section 5.1).
//
// Security invariant (RFC 0016 section 9, D17):
//   Never read kAXValueAttribute on a node axLooksSecure marks (the
//   AXSecureTextField subrole, or a text field whose role description,
//   identifiers, placeholder or label say "password"; ax-secure-model.swift).
//   Emit secure: true and value: "<secure>" without asking AX for the value.

import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

let axMessagingTimeoutSeconds: Float = 2.0

private struct CgWindowRecord {
    let windowID: UInt32
    let pid: Int32
    let title: String
    let frame: CGRect
    let onScreen: Bool
}

private func currentCgWindows(for pid: Int32) -> [CgWindowRecord] {
    let opts: CGWindowListOption = [.excludeDesktopElements]
    guard let rawList = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var out: [CgWindowRecord] = []
    for entry in rawList {
        guard let ownerPid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
            ownerPid == pid,
            let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue,
            layer == 0,
            let winNum = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value
        else {
            continue
        }
        let title = (entry[kCGWindowName as String] as? String) ?? ""
        let onScreen = (entry[kCGWindowIsOnscreen as String] as? Bool) ?? false
        var rect = CGRect.zero
        if let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary {
            CGRectMakeWithDictionaryRepresentation(boundsDict, &rect)
        }
        out.append(CgWindowRecord(windowID: winNum, pid: ownerPid, title: title, frame: rect, onScreen: onScreen))
    }
    return out
}

private func framesClose(_ a: CGRect, _ b: CGRect) -> Bool {
    return abs(a.origin.x - b.origin.x) <= 4
        && abs(a.origin.y - b.origin.y) <= 4
        && abs(a.size.width - b.size.width) <= 4
        && abs(a.size.height - b.size.height) <= 4
}

/// The window server windows that could be this AX window: exact title and
/// frame matches, else frame-only matches.
private func cgCandidates(title: String, frame: CGRect, cgWindows: [CgWindowRecord]) -> [CgWindowRecord] {
    let exact = cgWindows.filter { $0.title == title && framesClose($0.frame, frame) }
    if !exact.isEmpty { return exact }
    return cgWindows.filter { framesClose($0.frame, frame) }
}

/// A window server number only when the match is unambiguous: exactly one
/// candidate, a candidate no other AX window of this app also has, and not yet
/// claimed in this call. Two stacked same-size windows with the same or empty
/// title get the synthetic `ax-<pid>-<index>` id, which input refuses, so one
/// window server number never names two AX windows (RFC 0016 G5).
private func matchWindowId(
    pid: Int32,
    index: Int,
    frame: CGRect,
    candidates: [CgWindowRecord],
    candidateUses: [UInt32: Int],
    claimed: inout Set<UInt32>
) -> (id: String, onScreen: Bool) {
    if candidates.count == 1, let only = candidates.first,
        candidateUses[only.windowID] == 1, !claimed.contains(only.windowID)
    {
        claimed.insert(only.windowID)
        return (String(only.windowID), only.onScreen)
    }
    let onScreen = candidates.first?.onScreen ?? (frame.width > 0 && frame.height > 0)
    return ("ax-\(pid)-\(index)", onScreen)
}

/// One attribute read: the values that came back, the AXError of each
/// attribute that did not, and the error of the multiple-attribute call.
/// Subscripting gives the value or nil, so a caller that tolerates a missing
/// attribute (a node in a tree walk) reads it as before; the window list read
/// asks for the error.
struct AxAttributeRead {
    let callError: AXError
    let retriedSingly: Bool
    var values: [String: AnyObject] = [:]
    var errors: [String: AXError] = [:]

    subscript(attribute: String) -> AnyObject? { values[attribute] }

    /// `.success` when the value is there; the attribute's own error otherwise.
    func error(for attribute: String) -> AXError {
        if values[attribute] != nil { return .success }
        return errors[attribute] ?? .noValue
    }
}

/// The AXError an AXValue sentinel stands for, or nil for a real value.
private func axInlineError(_ val: AnyObject) -> AXError? {
    guard CFGetTypeID(val) == AXValueGetTypeID() else { return nil }
    let axVal = val as! AXValue
    guard AXValueGetType(axVal) == .axError else { return nil }
    var inline = AXError.failure
    _ = AXValueGetValue(axVal, .axError, &inline)
    return inline
}

/// Read `attributes` in one call. When the call fails as a whole, each
/// attribute is read again on its own, so one attribute the app cannot answer
/// does not hide the others; a read that runs into the messaging timeout stops
/// the retries, so a hung app costs at most one more timeout.
func axCopyMultiple(_ element: AXUIElement, attributes: [String]) -> AxAttributeRead {
    var valuesCF: CFArray?
    let err = AXUIElementCopyMultipleAttributeValues(element, attributes as CFArray, [], &valuesCF)
    if !axShouldRetrySingly(multipleReadError: err.rawValue), let values = valuesCF as? [AnyObject] {
        var out = AxAttributeRead(callError: err, retriedSingly: false)
        for (idx, attr) in attributes.enumerated() {
            guard idx < values.count else {
                out.errors[attr] = .failure
                continue
            }
            if let inline = axInlineError(values[idx]) {
                out.errors[attr] = inline
                continue
            }
            out.values[attr] = values[idx]
        }
        return out
    }
    var out = AxAttributeRead(callError: err, retriedSingly: true)
    var stopError: AXError? = nil
    for attr in attributes {
        if let stop = stopError {
            out.errors[attr] = stop
            continue
        }
        let started = CFAbsoluteTimeGetCurrent()
        var raw: CFTypeRef?
        let single = AXUIElementCopyAttributeValue(element, attr as CFString, &raw)
        if single == .success, let value = raw {
            out.values[attr] = value
            continue
        }
        out.errors[attr] = single == .success ? .noValue : single
        if !axContinueSingleRetries(
            lastError: single.rawValue,
            elapsedSeconds: CFAbsoluteTimeGetCurrent() - started,
            timeoutSeconds: Double(axMessagingTimeoutSeconds)
        ) {
            stopError = single
        }
    }
    return out
}

private func axPoint(_ raw: AnyObject?) -> CGPoint {
    guard let obj = raw, CFGetTypeID(obj) == AXValueGetTypeID() else { return .zero }
    var pt = CGPoint.zero
    let axVal = obj as! AXValue
    if AXValueGetType(axVal) == .cgPoint {
        AXValueGetValue(axVal, .cgPoint, &pt)
    }
    return pt
}

private func axSize(_ raw: AnyObject?) -> CGSize {
    guard let obj = raw, CFGetTypeID(obj) == AXValueGetTypeID() else { return .zero }
    var sz = CGSize.zero
    let axVal = obj as! AXValue
    if AXValueGetType(axVal) == .cgSize {
        AXValueGetValue(axVal, .cgSize, &sz)
    }
    return sz
}

func axString(_ raw: AnyObject?) -> String? {
    guard let str = raw as? String, !str.isEmpty else { return nil }
    return str
}

private func axBool(_ raw: AnyObject?) -> Bool? {
    guard let num = raw as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() else { return nil }
    return num.boolValue
}

private func axStringifiableValue(_ raw: AnyObject?) -> String? {
    if let str = raw as? String { return str }
    if let num = raw as? NSNumber {
        if CFGetTypeID(num) == CFBooleanGetTypeID() {
            return num.boolValue ? "true" : "false"
        }
        return num.stringValue
    }
    return nil
}

/// The value the tree walk shows for one element. Called only from the closure
/// the walk passes to `axNodeValue`, which names the attribute, so a secure
/// element is never read here (the self-check holds the walker to that one
/// call site). `toggle` is the element's raw role and subrole when it is a
/// check box, radio button, switch or toggle, and nil otherwise.
///
/// A toggle whose first read gives no checked state reads the same attribute
/// once more on its own, then AXValueDescription, and takes the first read the
/// toggle rule accepts (ax-toggle-model.swift). `reads` gets each read's
/// AXError name and value type, never the value, for the gap log.
private func axReadNodeValue(
    _ element: AXUIElement,
    attribute: String,
    toggle: (role: String, subrole: String?)?,
    reads: inout [WireToggleRead]
) -> String? {
    let first = axCopyMultiple(element, attributes: [attribute])
    let firstRaw = first[attribute]
    let firstValue = axStringifiableValue(firstRaw)
    guard let toggle = toggle else { return firstValue }
    let firstError = first.error(for: attribute)
    reads.append(WireToggleRead(
        attribute: attribute, call: first.retriedSingly ? "single" : "multiple",
        error: axErrorName(firstError.rawValue), valueType: axCFTypeName(firstRaw)))
    func state(_ value: String?) -> String? {
        axToggleState(role: toggle.role, subrole: toggle.subrole, value: value)
    }
    guard axToggleShouldReread(
        stateFromFirstRead: state(firstValue),
        firstReadError: firstError.rawValue,
        firstReadWasSingle: first.retriedSingly
    ) else { return firstValue }

    var singleRaw: CFTypeRef?
    let singleError = AXUIElementCopyAttributeValue(element, attribute as CFString, &singleRaw)
    let single = singleError == .success ? singleRaw : nil
    reads.append(WireToggleRead(
        attribute: attribute, call: "single",
        error: axErrorName(singleError.rawValue), valueType: axCFTypeName(single)))
    let singleValue = axStringifiableValue(single)
    if state(singleValue) != nil { return singleValue }

    let descriptionAttribute = kAXValueDescriptionAttribute as String
    var descriptionRaw: CFTypeRef?
    let descriptionError = AXUIElementCopyAttributeValue(element, descriptionAttribute as CFString, &descriptionRaw)
    let description = descriptionError == .success ? descriptionRaw : nil
    reads.append(WireToggleRead(
        attribute: descriptionAttribute, call: "single",
        error: axErrorName(descriptionError.rawValue), valueType: axCFTypeName(description)))
    let descriptionValue = axString(description)
    if state(descriptionValue) != nil { return descriptionValue }
    return firstValue ?? singleValue
}

func requireTrusted() throws {
    guard AXIsProcessTrusted() else {
        throw HelperError(
            code: "macos-app-not-trusted",
            message: "Browxai Desktop Helper needs Accessibility permission. Allow Accessibility for Browxai Desktop Helper in Browxai, Permissions. (permission.accessibility-missing)"
        )
    }
}

func appElement(for pid: Int32) -> AXUIElement {
    let el = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(el, axMessagingTimeoutSeconds)
    return el
}

private typealias AxWindowEntry = (
    el: AXUIElement, title: String, pos: CGPoint, size: CGSize, minimized: Bool, candidates: [CgWindowRecord]
)

private func readWindowEntry(_ winEl: AXUIElement, cgWindows: [CgWindowRecord]) -> AxWindowEntry {
    AXUIElementSetMessagingTimeout(winEl, axMessagingTimeoutSeconds)
    let wAttrs = axCopyMultiple(
        winEl,
        attributes: [
            kAXTitleAttribute as String,
            kAXPositionAttribute as String,
            kAXSizeAttribute as String,
            kAXMinimizedAttribute as String,
        ]
    )
    let title = (wAttrs[kAXTitleAttribute as String] as? String) ?? ""
    let pos = axPoint(wAttrs[kAXPositionAttribute as String])
    let sz = axSize(wAttrs[kAXSizeAttribute as String])
    let minimized = axBool(wAttrs[kAXMinimizedAttribute as String]) ?? false
    let candidates = cgCandidates(title: title, frame: CGRect(origin: pos, size: sz), cgWindows: cgWindows)
    return (winEl, title, pos, sz, minimized, candidates)
}

/// An element read from a single-window attribute, or nil.
private func axElementValue(_ raw: AnyObject?) -> AXUIElement? {
    guard let obj = raw, CFGetTypeID(obj) == AXUIElementGetTypeID() else { return nil }
    return (obj as! AXUIElement)
}

/// Whether two entries name one window: the same AX element, or one and the
/// same window server window as each one's only candidate.
private func sameWindow(_ a: AxWindowEntry, _ b: AxWindowEntry) -> Bool {
    return CFEqual(a.el, b.el)
        || axSameSingleCandidate(a.candidates.map { $0.windowID }, b.candidates.map { $0.windowID })
}

/// The app's windows: its AXWindows list, plus its focused and main windows
/// when the list leaves them out (a floating window such as Little Arc). An
/// app with no windows is an empty list. When nothing can be read (the list
/// fails and neither the focused nor the main window is there) it throws
/// `desktop-ax-error` with the AXError's name and the pid; a failed read never
/// reads as an empty list.
func axWindowsFor(pid: Int32) throws -> [(element: AXUIElement, window: WireWindow)] {
    let app = appElement(for: pid)
    let windowsKey = kAXWindowsAttribute as String
    let focusedKey = kAXFocusedWindowAttribute as String
    let mainKey = kAXMainWindowAttribute as String
    let attrs = axCopyMultiple(app, attributes: [windowsKey, focusedKey, mainKey])
    var windowsError = attrs.error(for: windowsKey)
    var windowsValue: AnyObject? = attrs[windowsKey]
    // An error for the windows attribute inside a successful multiple read gets
    // one single read of its own.
    if windowsValue == nil && !attrs.retriedSingly {
        var raw: CFTypeRef?
        windowsError = AXUIElementCopyAttributeValue(app, windowsKey as CFString, &raw)
        windowsValue = raw
        if windowsError == .success && raw == nil { windowsError = .noValue }
    }
    let listed = windowsValue as? [AXUIElement]
    let focusedWin = axElementValue(attrs[focusedKey])
    let cgWindows = currentCgWindows(for: pid)
    // First pass: each AX window's attributes and its window server candidates,
    // so an id shared by two AX windows' candidate lists is given to neither.
    let focusedEntry = focusedWin.map { readWindowEntry($0, cgWindows: cgWindows) }
    let mainEntry = axElementValue(attrs[mainKey]).map { readWindowEntry($0, cgWindows: cgWindows) }
    let union = axWindowUnion(
        listed: listed.map { $0.map { readWindowEntry($0, cgWindows: cgWindows) } },
        windowsError: windowsError.rawValue,
        extras: [focusedEntry, mainEntry].compactMap { $0 },
        isSame: sameWindow
    )
    let entries: [AxWindowEntry]
    switch union {
    case .axError(let name):
        throw HelperError(code: desktopAxErrorCode, message: desktopAxErrorMessage(pid: pid, errorName: name))
    case .windows(let read):
        entries = read
    }
    var candidateUses: [UInt32: Int] = [:]
    for entry in entries {
        for c in Set(entry.candidates.map { $0.windowID }) { candidateUses[c, default: 0] += 1 }
    }
    var claimed = Set<UInt32>()
    var out: [(AXUIElement, WireWindow)] = []
    for (idx, entry) in entries.enumerated() {
        let winEl = entry.el
        let title = entry.title
        let pos = entry.pos
        let sz = entry.size
        let minimized = entry.minimized
        // Strict: only the app's AXFocusedWindow (its key window) is focused.
        // AXMain is not key focus: a raised window can report AXMain while key
        // events still go to another window of the app (RFC 0016 G5).
        let isFocused = focusedEntry.map { sameWindow(entry, $0) } ?? false
        let cgRect = CGRect(origin: pos, size: sz)
        let matched = matchWindowId(
            pid: pid,
            index: idx,
            frame: cgRect,
            candidates: entry.candidates,
            candidateUses: candidateUses,
            claimed: &claimed
        )
        let wire = WireWindow(
            windowId: matched.id,
            pid: pid,
            title: title,
            frame: WireRect(x: pos.x, y: pos.y, width: sz.width, height: sz.height),
            onScreen: !minimized && matched.onScreen,
            focused: isFocused,
            minimized: minimized
        )
        out.append((winEl, wire))
    }
    return out
}

/// The frontmost app's pid for reporting: the live Accessibility read, and the
/// workspace value only when that read gives nothing (no trust, a timeout). The
/// workspace value can lag: it updates through notifications on a run loop the
/// helper does not run. Input fences never use the fallback.
func reportedFrontmostPid() -> Int32? {
    return liveFrontmostPid() ?? NSWorkspace.shared.frontmostApplication?.processIdentifier
}

/// The workspace's running apps change only when this thread's run loop runs,
/// and the helper does not otherwise run it. Bounded, so it always returns.
func refreshRunningApps() {
    for _ in 0..<32 {
        if !RunLoop.current.run(mode: .default, before: Date()) { return }
    }
}

func listRunningApps() -> [WireApp] {
    refreshRunningApps()
    let frontPid = reportedFrontmostPid()
    var out: [WireApp] = []
    for app in NSWorkspace.shared.runningApplications {
        guard let bundleId = app.bundleIdentifier, !bundleId.isEmpty else { continue }
        guard app.activationPolicy == .regular || app.activationPolicy == .accessory else { continue }
        let name = app.localizedName ?? bundleId
        out.append(
            WireApp(
                identity: bundleId,
                pid: app.processIdentifier,
                name: name,
                frontmost: app.processIdentifier == frontPid
            )
        )
    }
    return out
}

func listWindows(pid: Int32) throws -> [WireWindow] {
    try requireTrusted()
    return try axWindowsFor(pid: pid).map { $0.window }
}

/// The focused application as the accessibility server sees it now. Read live
/// on every call: NSWorkspace.frontmostApplication is updated through
/// notifications on the main run loop, which this helper's accept loop does
/// not run, so it can lag behind a focus change.
func liveFrontmostPid() -> Int32? {
    let systemWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(systemWide, axMessagingTimeoutSeconds)
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(systemWide, kAXFocusedApplicationAttribute as CFString, &raw) == .success,
        let obj = raw, CFGetTypeID(obj) == AXUIElementGetTypeID()
    else {
        return nil
    }
    var pid: pid_t = 0
    guard AXUIElementGetPid(obj as! AXUIElement, &pid) == .success, pid > 0 else { return nil }
    return pid
}

/// The id of the app's key window (its AXFocusedWindow), or nil when the app
/// does not name one or its windows cannot be read. Never falls back to
/// another window.
func keyWindowId(pid: Int32) -> String? {
    return (try? axWindowsFor(pid: pid))?.first(where: { $0.window.focused })?.window.windowId
}

/// The topmost on-screen, normal-layer window of `pid`, front to back, skipping
/// windows that lie inside `inside` (the target window's own popups, such as a
/// Chromium omnibox list, sit at the normal layer over their window).
func frontmostCgWindowNumber(pid: Int32, skippingInside inside: CGRect) -> UInt32? {
    let opts: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    guard let rawList = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
        return nil
    }
    for entry in rawList {
        guard let ownerPid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
            ownerPid == pid,
            let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue,
            layer == 0,
            let winNum = (entry[kCGWindowNumber as String] as? NSNumber)?.uint32Value
        else {
            continue
        }
        let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0
        var rect = CGRect.zero
        if let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary {
            CGRectMakeWithDictionaryRepresentation(boundsDict, &rect)
        }
        if alpha <= 0 || rect.width < 1 || rect.height < 1 { continue }
        if !framesClose(rect, inside) && inside.insetBy(dx: -1, dy: -1).contains(rect) { continue }
        return winNum
    }
    return nil
}

func readFrontmost() -> WireForeground {
    // With Accessibility trusted, only the live AX read names the frontmost
    // pid. A nil read (timeout, mid-switch) answers pid 0 and no window, so
    // every check downstream refuses; the workspace value can be stale here.
    let resolved: Int32?
    if AXIsProcessTrusted() {
        resolved = liveFrontmostPid()
    } else {
        resolved = NSWorkspace.shared.frontmostApplication?.processIdentifier
    }
    guard let pid = resolved else {
        return WireForeground(pid: 0, identity: nil, focusedWindowId: nil)
    }
    let identity = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
    // Strict: the key window or nothing. A missing key window must not read as
    // some other window of the app (RFC 0016 G5 window lock).
    let focusedId: String? = AXIsProcessTrusted() ? keyWindowId(pid: pid) : nil
    return WireForeground(pid: pid, identity: identity, focusedWindowId: focusedId)
}

/// Event types the person produces. Asked one by one and the smallest age
/// kept: an "any event" query on the null type is not a documented way to ask
/// for every input type, so each type is named.
private let humanInputEventTypes: [CGEventType] = [
    .keyDown, .keyUp, .flagsChanged,
    .mouseMoved, .scrollWheel,
    .leftMouseDown, .leftMouseUp, .leftMouseDragged,
    .rightMouseDown, .rightMouseUp, .rightMouseDragged,
    .otherMouseDown, .otherMouseUp, .otherMouseDragged,
    .tabletPointer, .tabletProximity,
]

/// The age of the newest mouse or keyboard event on the HID system state, in
/// milliseconds. The helper's own posted events can reset it as well, so input
/// asks `readHumanIdleMs()` (input.swift), which tells them apart (RFC 0016 G8,
/// human-idle-model.swift).
func readHidIdleMs() -> Int {
    var smallest = Double.infinity
    for type in humanInputEventTypes {
        let seconds = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: type)
        if seconds.isFinite && seconds >= 0 { smallest = min(smallest, seconds) }
    }
    if let any = CGEventType(rawValue: ~0) {
        let seconds = CGEventSource.secondsSinceLastEventType(.hidSystemState, eventType: any)
        if seconds.isFinite && seconds >= 0 { smallest = min(smallest, seconds) }
    }
    // Nothing readable is treated as "just now": the guard fails closed.
    if !smallest.isFinite { return 0 }
    return Int(smallest * 1000.0)
}

func hitTestPoint(x: Double, y: Double) throws -> WireHit {
    try requireTrusted()
    let systemWide = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(systemWide, axMessagingTimeoutSeconds)
    var hitEl: AXUIElement?
    let err = AXUIElementCopyElementAtPosition(systemWide, Float(x), Float(y), &hitEl)
    guard err == .success, let el = hitEl else {
        return WireHit(pid: 0, windowId: nil, role: nil)
    }
    var pid: pid_t = 0
    _ = AXUIElementGetPid(el, &pid)
    let attrs = axCopyMultiple(el, attributes: [kAXRoleAttribute as String])
    let role = axString(attrs[kAXRoleAttribute as String])
    var windowId: String? = nil
    if pid > 0 {
        let pt = CGPoint(x: x, y: y)
        // A hit on an app whose windows cannot be read names no window, as before.
        let wins = (try? axWindowsFor(pid: pid)) ?? []
        if let hitWin = wins.first(where: {
            let f = $0.window.frame
            return CGRect(x: f.x, y: f.y, width: f.width, height: f.height).contains(pt)
        }) {
            windowId = hitWin.window.windowId
        }
    }
    return WireHit(pid: pid, windowId: windowId, role: role)
}

private let nodeBaseAttributes: [String] = [
    kAXRoleAttribute as String,
    kAXSubroleAttribute as String,
    kAXRoleDescriptionAttribute as String,
    kAXIdentifierAttribute as String,
    axDomIdentifierAttribute,
    kAXTitleAttribute as String,
    kAXDescriptionAttribute as String,
    kAXPlaceholderValueAttribute as String,
    kAXEnabledAttribute as String,
    kAXFocusedAttribute as String,
    kAXSelectedAttribute as String,
    kAXPositionAttribute as String,
    kAXSizeAttribute as String,
    kAXChildrenAttribute as String,
]

/// One element with the attributes the tree walk reads for it.
struct AxReadNode {
    let element: AXUIElement
    let attrs: AxAttributeRead
}

func axReadNode(_ element: AXUIElement) -> AxReadNode {
    AXUIElementSetMessagingTimeout(element, axMessagingTimeoutSeconds)
    return AxReadNode(element: element, attrs: axCopyMultiple(element, attributes: nodeBaseAttributes))
}

/// The raw role (`AXUnknown` when there is none) and the label (title, else
/// description) a node shows in a snapshot. The resolver compares the same two.
func axRoleAndLabel(_ attrs: AxAttributeRead) -> (role: String, label: String?) {
    let role = axString(attrs[kAXRoleAttribute as String]) ?? "AXUnknown"
    let label = axString(attrs[kAXTitleAttribute as String]) ?? axString(attrs[kAXDescriptionAttribute as String])
    return (role, label)
}

/// The children a snapshot lists under `parent`, in order: its AXChildren, each
/// read once, without the ones `axChildListed` leaves out. The tree walk and the
/// element path resolver (input.swift) both enumerate children here, so an index
/// in a snapshot path counts the same children at act time (ax-path-model.swift).
/// `proceed` runs before each child is read; false stops (the walk's budget).
func axForEachListedChild(
    of parent: AxReadNode,
    includeHidden: Bool,
    proceed: () -> Bool = { true },
    _ body: (AxReadNode) -> Void
) {
    guard let raw = parent.attrs[kAXChildrenAttribute as String] as? [AXUIElement] else { return }
    for child in raw {
        if !proceed() { return }
        let node = axReadNode(child)
        let sz = axSize(node.attrs[kAXSizeAttribute as String])
        if !axChildListed(width: Double(sz.width), height: Double(sz.height), includeHidden: includeHidden) { continue }
        body(node)
    }
}

private final class WalkState {
    let budget: TreeBudget
    let startedAt: CFAbsoluteTime
    var visitedNodes: Int = 0
    var truncated: WireTruncation? = nil
    /// Toggles whose value gave no checked state, for the log.
    var togglesWithoutState: Int = 0
    /// The reads of the first `axToggleGapSampleLimit` of them.
    var toggleGapSamples: [WireToggleGap] = []
    /// The elements of those samples, for `probeToggleGapSamples`. Never sent
    /// or logged.
    var toggleGapElements: [AXUIElement] = []
    /// Whether `probeToggleGapSamples` ran for this walk.
    var toggleGapsProbed = false

    var toggleGaps: WireToggleGaps? {
        togglesWithoutState > 0 ? WireToggleGaps(count: togglesWithoutState, samples: toggleGapSamples) : nil
    }

    init(budget: TreeBudget) {
        self.budget = budget
        self.startedAt = CFAbsoluteTimeGetCurrent()
    }

    func elapsedMs() -> Int {
        return max(0, Int((CFAbsoluteTimeGetCurrent() - startedAt) * 1000.0))
    }

    func checkStop(depth: Int) -> Bool {
        if truncated != nil { return true }
        let ms = elapsedMs()
        if ms >= budget.maxMs {
            truncated = WireTruncation(reason: "time", nodes: visitedNodes, ms: ms)
            return true
        }
        if visitedNodes >= budget.maxNodes {
            truncated = WireTruncation(reason: "nodes", nodes: visitedNodes, ms: ms)
            return true
        }
        if depth > budget.maxDepth {
            truncated = WireTruncation(reason: "depth", nodes: visitedNodes, ms: ms)
            return true
        }
        return false
    }
}

/// Walk one node the caller already read. A child comes from
/// `axForEachListedChild`, which has left out the hidden ones.
private func walkElement(
    _ node: AxReadNode,
    pid: Int32,
    windowId: String,
    depth: Int,
    state: WalkState
) -> WireNode? {
    if state.checkStop(depth: depth) { return nil }
    let element = node.element
    let attrs = node.attrs
    let (role, label) = axRoleAndLabel(attrs)
    let subrole = axString(attrs[kAXSubroleAttribute as String])
    let pos = axPoint(attrs[kAXPositionAttribute as String])
    let sz = axSize(attrs[kAXSizeAttribute as String])
    let visible = sz.width > 0 && sz.height > 0

    state.visitedNodes += 1
    let identifier = axString(attrs[kAXIdentifierAttribute as String])
    let placeholder = axString(attrs[kAXPlaceholderValueAttribute as String])
    let title = axString(attrs[kAXTitleAttribute as String])
    let description = axString(attrs[kAXDescriptionAttribute as String])
    let secure = axLooksSecure(
        AxSecureMarkers(
            role: role,
            subrole: subrole,
            roleDescription: axString(attrs[kAXRoleDescriptionAttribute as String]),
            identifier: identifier,
            domIdentifier: axString(attrs[axDomIdentifierAttribute]),
            placeholder: placeholder,
            title: title,
            description: description
        ))
    // Security invariant: kAXValueAttribute is read only inside this closure,
    // and axNodeValue never calls it for a secure element. The self-check
    // holds this file to that one read site, a toggle's second read included.
    let toggle = axIsToggle(role: role, subrole: subrole) ? (role: role, subrole: subrole) : nil
    var valueReads: [WireToggleRead] = []
    let value = axNodeValue(secure: secure) {
        axReadNodeValue(element, attribute: kAXValueAttribute as String, toggle: toggle, reads: &valueReads)
    }

    // A check box, radio button, switch or toggle shows its state from that
    // same value, whatever its shape (ax-toggle-model.swift).
    let checked = secure ? nil : axToggleState(role: role, subrole: subrole, value: value)
    if checked == nil && !secure && toggle != nil {
        state.togglesWithoutState += 1
        if state.toggleGapSamples.count < axToggleGapSampleLimit {
            state.toggleGapSamples.append(WireToggleGap(
                role: role, subrole: subrole, reads: valueReads,
                hasRoleDescription: axString(attrs[kAXRoleDescriptionAttribute as String]) != nil))
            state.toggleGapElements.append(element)
        }
    }
    let enabled = axBool(attrs[kAXEnabledAttribute as String]) ?? true
    let focused = axBool(attrs[kAXFocusedAttribute as String])
    let selected = axBool(attrs[kAXSelectedAttribute as String])

    var children: [WireNode] = []
    axForEachListedChild(
        of: node,
        includeHidden: state.budget.includeHidden,
        proceed: { !state.checkStop(depth: depth + 1) }
    ) { child in
        if let childNode = walkElement(child, pid: pid, windowId: windowId, depth: depth + 1, state: state) {
            children.append(childNode)
        }
    }

    return WireNode(
        type: role,
        role: role,
        subrole: subrole,
        identifier: identifier,
        label: label,
        value: value,
        placeholder: placeholder,
        secure: secure,
        enabled: enabled,
        visible: visible,
        focused: focused,
        selected: selected,
        checked: checked,
        rect: WireRect(x: pos.x, y: pos.y, width: sz.width, height: sz.height),
        windowId: windowId,
        pid: pid,
        children: children
    )
}

/// The attribute names of one sampled toggle and the reads of the ones that
/// can hold a number or a boolean (ax-toggle-model.swift). The names come from
/// AXUIElementCopyAttributeNames; each read goes through `axToggleScalarAttributes`,
/// which leaves out the value, its description and every text attribute, and
/// keeps only a boolean or a number. `stop` is set when a read runs into the
/// messaging timeout, and then no further read is made.
private func axProbeToggleGapSample(
    _ element: AXUIElement, stop: inout Bool
) -> (attributes: [String], scalars: [WireToggleScalar])? {
    if stop { return nil }
    var namesRaw: CFArray?
    let namesError = AXUIElementCopyAttributeNames(element, &namesRaw)
    guard namesError == .success, let raw = namesRaw as? [String] else {
        if namesError == .cannotComplete { stop = true }
        return nil
    }
    let names = axToggleAttributeNames(raw)
    var scalars: [WireToggleScalar] = []
    for name in axToggleScalarAttributes(names) {
        if stop { break }
        let started = CFAbsoluteTimeGetCurrent()
        var scalarRaw: CFTypeRef?
        let scalarError = AXUIElementCopyAttributeValue(element, name as CFString, &scalarRaw)
        scalars.append(axToggleScalar(attribute: name, raw: scalarError == .success ? scalarRaw : nil))
        stop = !axContinueSingleRetries(
            lastError: scalarError.rawValue,
            elapsedSeconds: CFAbsoluteTimeGetCurrent() - started,
            timeoutSeconds: Double(axMessagingTimeoutSeconds))
    }
    return (names, scalars)
}

/// Adds the attribute names and scalar reads to the sampled toggles: once per
/// walk, only when a toggle gave no state, and at most
/// `axToggleGapSampleLimit` elements. A secure element is never sampled.
private func probeToggleGapSamples(_ state: WalkState) {
    guard !state.toggleGapsProbed, state.togglesWithoutState > 0 else { return }
    state.toggleGapsProbed = true
    var stop = false
    for (index, element) in state.toggleGapElements.enumerated() where index < state.toggleGapSamples.count {
        guard let probe = axProbeToggleGapSample(element, stop: &stop) else { continue }
        state.toggleGapSamples[index].attributes = probe.attributes
        state.toggleGapSamples[index].scalars = probe.scalars
    }
    state.toggleGapElements = []
}

/// A count on stderr when toggles gave no checked state, so a live run shows
/// whether an app's values are missing or in a shape the rule does not read,
/// then one line per sampled toggle with its reads. A helper started through
/// LaunchServices has no stderr anyone keeps, so the tree result carries the
/// same facts (`toggleGaps`) and the daemon writes them to its log.
private func logToggleGaps(_ state: WalkState) {
    guard let line = axToggleGapDiagnostic(count: state.togglesWithoutState) else { return }
    for entry in [line] + state.toggleGapSamples.map(axToggleGapSampleDiagnostic) {
        FileHandle.standardError.write(Data(("browxai-desktop-helper: " + entry + "\n").utf8))
    }
}

func readTree(pid: Int32, windowId: String, budget: TreeBudget) throws -> WireTree {
    try requireTrusted()
    let wins = try axWindowsFor(pid: pid)
    guard !wins.isEmpty else {
        throw HelperError(
            code: "desktop-window-not-found",
            message: "no window found for pid \(pid)"
        )
    }
    let state = WalkState(budget: budget)
    if budget.scope == "app" {
        var windowNodes: [WireNode] = []
        for entry in wins {
            if state.checkStop(depth: 1) { break }
            // A window is listed by the same rule as a child.
            let read = axReadNode(entry.element)
            let sz = axSize(read.attrs[kAXSizeAttribute as String])
            if !axChildListed(width: Double(sz.width), height: Double(sz.height), includeHidden: budget.includeHidden) {
                continue
            }
            if let node = walkElement(read, pid: pid, windowId: entry.window.windowId, depth: 1, state: state) {
                windowNodes.append(node)
            }
        }
        let appRoot = WireNode(
            type: "AXApplication",
            role: "AXApplication",
            subrole: nil,
            identifier: nil,
            label: NSRunningApplication(processIdentifier: pid)?.localizedName,
            value: nil,
            placeholder: nil,
            secure: false,
            enabled: true,
            visible: true,
            focused: nil,
            selected: nil,
            checked: nil,
            rect: WireRect(x: 0, y: 0, width: 0, height: 0),
            windowId: windowId,
            pid: pid,
            children: windowNodes
        )
        probeToggleGapSamples(state)
        logToggleGaps(state)
        return WireTree(
            root: appRoot, nodes: state.visitedNodes, ms: state.elapsedMs(), truncated: state.truncated,
            toggleGaps: state.toggleGaps)
    }

    guard let target = wins.first(where: { $0.window.windowId == windowId }) else {
        throw HelperError(
            code: "desktop-window-not-found",
            message: "window '\(windowId)' was not found for pid \(pid)"
        )
    }
    guard let root = walkElement(axReadNode(target.element), pid: pid, windowId: target.window.windowId, depth: 0, state: state) else {
        throw HelperError(
            code: "desktop-window-not-found",
            message: "could not walk window '\(windowId)' for pid \(pid)"
        )
    }
    probeToggleGapSamples(state)
    logToggleGaps(state)
    return WireTree(
        root: root, nodes: state.visitedNodes, ms: state.elapsedMs(), truncated: state.truncated,
        toggleGaps: state.toggleGaps)
}

func findElements(query: TreeQuery) throws -> [WireMatch] {
    try requireTrusted()
    let wins = try axWindowsFor(pid: query.pid)
    let targets = query.windowId != nil ? wins.filter { $0.window.windowId == query.windowId } : wins
    let budget = TreeBudget(maxNodes: 2000, maxDepth: 40, maxMs: 3000, includeHidden: false, scope: "window")
    var matches: [WireMatch] = []

    func visit(_ node: WireNode, path: [Int]) {
        let idOk = query.identifier == nil || node.identifier == query.identifier
        let roleOk = query.role == nil || node.role == query.role
        let labelOk = query.label == nil || node.label == query.label
        if idOk && roleOk && labelOk {
            matches.append(
                WireMatch(
                    path: WireElementPath(
                        pid: node.pid,
                        windowId: node.windowId,
                        indexPath: path,
                        identifier: node.identifier,
                        role: node.role,
                        label: node.label
                    ),
                    node: node
                )
            )
        }
        for (idx, child) in node.children.enumerated() {
            visit(child, path: path + [idx])
        }
    }

    for entry in targets {
        let state = WalkState(budget: budget)
        if let root = walkElement(axReadNode(entry.element), pid: query.pid, windowId: entry.window.windowId, depth: 0, state: state) {
            visit(root, path: [])
        }
    }
    return matches
}
