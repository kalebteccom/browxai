// macOS guarded input dispatch and app/window lifecycle (RFC 0016 sections 5.2, 8.2, 9).
//
// In-helper last-moment security invariants:
//   - G5 foreground fence and window lock: the frontmost app is the target pid, and the
//     target window is the app's key window (AXFocusedWindow) and its topmost normal
//     window, checked immediately before every posted event or down/up pair.
//   - G7 hit test + window bounds: pointer events refuse if another process owns the point.
//   - G8 human first: refuse if HID idle time is below BROWX_DESKTOP_HUMAN_IDLE_MS (default 1500 ms),
//     checked again before every posted event or down/up pair, not once per call, and
//     before `focusWindow` raises a window. An HID event within 100 ms of an
//     event the helper posted counts as the helper's own (human-idle-model.swift).
//   - G9 system surfaces: never act on SecurityAgent, loginwindow, or system notification UI,
//     and never on Browxai's own app or this helper (the companion window holds its settings).
//   - G10 secure input: never write or type into AXSecureTextField or while Secure Event Input is active.
//   - G13 operator Stop: refuse all mutations once operatorStop is latched. The one
//     exception lifts a mouse button this helper pressed itself (held-mouse-model.swift).
//   - D27 polite quit: NSRunningApplication.terminate() only, never forceTerminate().

import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation

private let defaultHumanIdlePauseMs = 1500
private let maxTextChunkUtf16 = 32
private let maxIdentifierResolveNodes = 2000
private let maxLaunchWaitSeconds: TimeInterval = 10.0
private let windowNotFrontmostCode = "desktop-target-window-not-frontmost"
private let focusWaitSeconds: TimeInterval = 0.75
private let focusPollSeconds: TimeInterval = 0.05

// Lowercased: every lookup lowercases the bundle id first. The two Browxai ids
// match the TypeScript refusal (`desktop-app-self` in desktop-app-policy.ts), so
// input never lands on the companion window even when a session's target check
// passed and the window then came to the front.
private let deniedSystemBundleIds: Set<String> = [
    "com.apple.securityagent",
    "com.apple.loginwindow",
    "com.apple.usernotificationcenter",
    "com.apple.coreservicesuiagent",
    "com.kalebtec.browxai",
    "com.kalebtec.browxai.desktop-helper",
]

private let stopLock = NSLock()
private var operatorStoppedState = false

func isOperatorStopped() -> Bool {
    stopLock.lock()
    defer { stopLock.unlock() }
    return operatorStoppedState
}

/// Latch the Stop, then lift any mouse button the helper still holds. Safe from
/// the signal queue: it waits for a down/up pair being posted to finish.
func triggerOperatorStop() {
    stopLock.lock()
    operatorStoppedState = true
    stopLock.unlock()
    releaseHeldMouseButtons()
}

// The buttons the helper holds. A down is posted and recorded under this lock,
// after one more Stop check, so a Stop either sees the down here or prevents it.
private let heldMouseLock = NSLock()
private var heldMouse = HeldMouseLedger()

/// A connection ended. Its buttons stop turning moves into drags, but stay in
/// the ledger so a Stop still lifts them. No event is posted.
func disconnectHeldMouseButtons(ownedBy connection: Int) {
    heldMouseLock.lock()
    defer { heldMouseLock.unlock() }
    heldMouse.disconnected(connection)
}

/// An `up` for `button` was refused. A button this connection pressed is lifted
/// where the pointer is now, so it does not stay down. Without the Accessibility
/// grant the event would go nowhere, and the button stays in the ledger.
private func liftAfterRefusedUp(_ button: String, connection: Int) {
    heldMouseLock.lock()
    defer { heldMouseLock.unlock() }
    heldMouse.upRefused(button, connection: connection) { item in
        guard AXIsProcessTrusted() else { return false }
        return liftInPlace(item, source: CGEventSource(stateID: .privateState))
    }
}

/// Post the `up` for a button the helper holds, where the pointer is now.
private func liftInPlace(_ item: HeldMouseButton, source: CGEventSource?) -> Bool {
    let point = CGEvent(source: nil)?.location ?? CGPoint(x: item.x, y: item.y)
    let (_, upType, cgButton) = mouseButtonTypes(item.button)
    do {
        try postMouse(source: source, type: upType, at: point, button: cgButton, clickState: 1)
        return true
    } catch {
        return false
    }
}

/// Post a pointer move, as a drag while a button is held. The Stop is checked
/// again under the lock, so no drag follows the release a Stop posts.
private func postMove(source: CGEventSource?, at point: CGPoint) throws {
    heldMouseLock.lock()
    defer { heldMouseLock.unlock() }
    try requireNotStopped()
    let dragging = heldMouse.dragging { name in
        CGEventSource.buttonState(.combinedSessionState, button: mouseButtonTypes(name).2)
    }
    let move = mouseMoveEvent(held: dragging)
    try postMouse(source: source, type: move.type, at: point, button: move.button)
}

/// Lift the buttons the helper pressed itself, where the pointer is now, so the
/// release moves nothing. Called only after the Stop is latched.
private func releaseHeldMouseButtons() {
    heldMouseLock.lock()
    defer { heldMouseLock.unlock() }
    let held = heldMouse.takeForStop()
    if held.isEmpty { return }
    let source = CGEventSource(stateID: .privateState)
    for item in held {
        if !liftInPlace(item, source: source) {
            FileHandle.standardError.write(Data(
                "browxai-desktop-helper: could not release the \(item.button) mouse button on Stop\n".utf8))
        }
    }
    // The process may exit next. Give the window server a moment to take the event.
    Thread.sleep(forTimeInterval: 0.05)
}

/// Whether the Stop lifted `button`, which the helper had pressed itself.
private func heldButtonReleasedOnStop(_ button: String) -> Bool {
    heldMouseLock.lock()
    defer { heldMouseLock.unlock() }
    return heldMouse.wasReleasedOnStop(button)
}

private func configuredHumanPauseMs() -> Int {
    guard let raw = ProcessInfo.processInfo.environment["BROWX_DESKTOP_HUMAN_IDLE_MS"]?.trimmingCharacters(in: .whitespaces),
        !raw.isEmpty
    else {
        return defaultHumanIdlePauseMs
    }
    guard let parsed = Int(raw), parsed >= 0 else {
        return defaultHumanIdlePauseMs
    }
    return parsed
}

func requireNotStopped() throws {
    if isOperatorStopped() {
        throw HelperError(
            code: "desktop-stopped-by-operator",
            message: "the operator stopped the desktop helper; restart the helper before sending input."
        )
    }
}

// The helper's own posts and the person's newest event (human-idle-model.swift).
// Requests run one at a time on the serial queue; the lock keeps the ledger
// whole if that ever changes.
private let humanIdleLock = NSLock()
private var humanIdleLedger = HumanIdleLedger()

private func monotonicNowMs() -> Double {
    return ProcessInfo.processInfo.systemUptime * 1000.0
}

/// Record that the helper just posted an event or a down/up pair, so the HID
/// idle reset it causes is not read as the person.
private func recordSyntheticPost() {
    humanIdleLock.lock()
    humanIdleLedger.recordPost(atMs: monotonicNowMs())
    humanIdleLock.unlock()
}

/// The person's idle time in milliseconds: the HID age, with the helper's own
/// posted events left out. Every input check and the `humanIdleMs` method read it.
func readHumanIdleMs() -> Int {
    return readHumanIdle().reading.idleMs
}

/// The reading and the raw HID age it came from, for the refusal text.
private func readHumanIdle() -> (reading: HumanIdleReading, hidIdleMs: Int) {
    humanIdleLock.lock()
    defer { humanIdleLock.unlock() }
    let observed = readHidIdleMs()
    return (humanIdleLedger.read(nowMs: monotonicNowMs(), observedIdleMs: observed), observed)
}

private func requireHumanIdle() throws {
    let pauseMs = configuredHumanPauseMs()
    if pauseMs == 0 { return }
    let (reading, hidIdleMs) = readHumanIdle()
    if reading.idleMs < pauseMs {
        throw HelperError(
            code: "desktop-human-active",
            message: "human input detected \(reading.idleMs) ms ago (pause is \(pauseMs) ms); input was not sent. "
                + humanIdleDiagnostic(reading: reading, hidIdleMs: hidIdleMs)
        )
    }
}

/// Post at the session tap and record it.
private func postSynthetic(_ events: CGEvent...) {
    for ev in events { ev.post(tap: .cgSessionEventTap) }
    recordSyntheticPost()
}

/// Post to `pid` and record it.
private func postSyntheticToPid(_ pid: Int32, _ events: CGEvent...) {
    for ev in events { ev.postToPid(pid) }
    recordSyntheticPost()
}

private func requireNotDeniedSystemBundle(_ bundleId: String, verb: String) throws {
    if deniedSystemBundleIds.contains(bundleId.lowercased()) {
        throw HelperError(
            code: "desktop-app-high-reach",
            message: "refusing to \(verb) protected system surface '\(bundleId)'."
        )
    }
}

func requireTargetNotDenied(pid: Int32) throws {
    // The helper's own pid is refused without a lookup, so a missing bundle id
    // can never let input through to it.
    if pid == getpid() {
        throw HelperError(
            code: "desktop-app-self",
            message: "the target pid \(pid) is the desktop helper itself; input was not sent."
        )
    }
    if let bundleId = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier?.lowercased(),
        deniedSystemBundleIds.contains(bundleId)
    {
        throw HelperError(
            code: bundleId.hasPrefix("com.kalebtec.browxai") ? "desktop-app-self" : "desktop-app-high-reach",
            message: "the target pid \(pid) is a protected surface; input was not sent."
        )
    }
}

private func requireForeground(target: WireInputTarget) throws {
    try requireTargetNotDenied(pid: target.pid)
    // Only the accessibility server's live read authorizes the pid. The
    // workspace value updates through run-loop notifications this helper's
    // accept loop does not service, so it is never a fallback: a nil AX read
    // refuses. The workspace bundle id is kept only for the protected-surface
    // check below.
    guard let frontPid = liveFrontmostPid() else {
        throw HelperError(
            code: "desktop-target-not-frontmost",
            message: "the frontmost application could not be read from Accessibility; input was not sent. Retry, or call desktop_window_focus first."
        )
    }
    let frontBundles = [
        NSRunningApplication(processIdentifier: frontPid)?.bundleIdentifier,
        NSWorkspace.shared.frontmostApplication?.bundleIdentifier,
    ]
    if frontBundles.contains(where: { $0.map { deniedSystemBundleIds.contains($0.lowercased()) } ?? false }) {
        throw HelperError(
            code: "desktop-target-not-frontmost",
            message: "a protected system surface is frontmost; input was not sent."
        )
    }
    guard frontPid == target.pid else {
        throw HelperError(
            code: "desktop-target-not-frontmost",
            message: "another application is frontmost; call desktop_window_focus first."
        )
    }
    let wins = try axWindowsFor(pid: target.pid)
    guard let targetWin = wins.first(where: { $0.window.windowId == target.windowId }) else {
        throw HelperError(
            code: "desktop-window-not-found",
            message: "window '\(target.windowId)' was not found for pid \(target.pid)"
        )
    }
    // Window lock, part one: keys and text go to the app's key window, so the
    // session's window must be exactly that window. No key window refuses.
    let keyId = wins.first(where: { $0.window.focused })?.window.windowId
    guard keyId == target.windowId else {
        throw HelperError(
            code: windowNotFrontmostCode,
            message: keyId == nil
                ? "the target application names no key window, so the session's window cannot be confirmed; input was not sent. Call desktop_window_focus first."
                : "another window of the target application has the key focus; input was not sent. Call desktop_window_focus first."
        )
    }
    // Window lock, part two: the session's window is the app's topmost normal
    // window on screen. Needs a window server number; an index-based id refuses.
    guard let targetNumber = UInt32(target.windowId) else {
        throw HelperError(
            code: windowNotFrontmostCode,
            message: "window '\(target.windowId)' could not be matched to one window server window (two windows of the app may share a size, position and title), so it cannot be confirmed as the key window; input was not sent. Ask the person to move or resize one of the windows, then call desktop_window_list and desktop_window_focus."
        )
    }
    let f = targetWin.window.frame
    let targetRect = CGRect(x: f.x, y: f.y, width: f.width, height: f.height)
    guard frontmostCgWindowNumber(pid: target.pid, skippingInside: targetRect) == targetNumber else {
        throw HelperError(
            code: windowNotFrontmostCode,
            message: "another window of the target application is in front of the session's window; input was not sent. Call desktop_window_focus first."
        )
    }
}

/// Every check that must hold at the instant an event is posted. Called before
/// each event or down/up pair, so a person who comes back mid-action, or a key
/// window that moves mid-action, stops the next event (RFC 0016 G5, G8, G13).
private func requireSafeToPost(target: WireInputTarget) throws {
    try requireNotStopped()
    try requireHumanIdle()
    try requireForeground(target: target)
}

private func requirePointInTarget(target: WireInputTarget, at point: CGPoint) throws {
    let wins = try axWindowsFor(pid: target.pid)
    guard let matched = wins.first(where: { $0.window.windowId == target.windowId }) else {
        throw HelperError(
            code: "desktop-window-not-found",
            message: "window '\(target.windowId)' was not found for pid \(target.pid)"
        )
    }
    let f = matched.window.frame
    let rect = CGRect(x: f.x, y: f.y, width: f.width, height: f.height)
    guard rect.contains(point) else {
        throw HelperError(
            code: "desktop-point-not-in-target",
            message: "point (\(Int(point.x)), \(Int(point.y))) lies outside the target window."
        )
    }
    let hit = try hitTestPoint(x: Double(point.x), y: Double(point.y))
    guard hit.pid == target.pid else {
        throw HelperError(
            code: "desktop-point-not-in-target",
            message: "point (\(Int(point.x)), \(Int(point.y))) belongs to another process; pointer event was not sent."
        )
    }
    // Another full window of the same app over the point refuses. A window
    // that lies inside the target's frame is treated as the target's own popup
    // and passes, as does a hit window with no window server number.
    if let hitId = hit.windowId, hitId != target.windowId, UInt32(hitId) != nil,
        let hitWin = wins.first(where: { $0.window.windowId == hitId })
    {
        let h = hitWin.window.frame
        let hitRect = CGRect(x: h.x, y: h.y, width: h.width, height: h.height)
        if !rect.insetBy(dx: -1, dy: -1).contains(hitRect) {
            throw HelperError(
                code: "desktop-point-not-in-target",
                message: "point (\(Int(point.x)), \(Int(point.y))) is covered by another window of the target application; pointer event was not sent."
            )
        }
    }
}

/// The tree walk's rule (axLooksSecure), read from the element itself.
private func isSecureElement(_ element: AXUIElement) -> Bool {
    let attrs = axCopyMultiple(
        element,
        attributes: [
            kAXRoleAttribute as String, kAXSubroleAttribute as String, kAXRoleDescriptionAttribute as String,
            kAXIdentifierAttribute as String, axDomIdentifierAttribute, kAXPlaceholderValueAttribute as String,
            kAXTitleAttribute as String, kAXDescriptionAttribute as String,
        ]
    )
    return axLooksSecure(
        AxSecureMarkers(
            role: axString(attrs[kAXRoleAttribute as String]),
            subrole: axString(attrs[kAXSubroleAttribute as String]),
            roleDescription: axString(attrs[kAXRoleDescriptionAttribute as String]),
            identifier: axString(attrs[kAXIdentifierAttribute as String]),
            domIdentifier: axString(attrs[axDomIdentifierAttribute]),
            placeholder: axString(attrs[kAXPlaceholderValueAttribute as String]),
            title: axString(attrs[kAXTitleAttribute as String]),
            description: axString(attrs[kAXDescriptionAttribute as String])
        ))
}

private func requireNotSecureInput(pid: Int32) throws {
    if IsSecureEventInputEnabled() {
        throw HelperError(
            code: "macos-app-secure-input",
            message: "macOS Secure Event Input is active (password field or protected prompt); key input was not sent."
        )
    }
    let app = appElement(for: pid)
    let attrs = axCopyMultiple(app, attributes: [kAXFocusedUIElementAttribute as String])
    if let focusedRaw = attrs[kAXFocusedUIElementAttribute as String],
        CFGetTypeID(focusedRaw) == AXUIElementGetTypeID()
    {
        let focusedEl = focusedRaw as! AXUIElement
        if isSecureElement(focusedEl) {
            throw HelperError(
                code: "desktop-secure-field",
                message: "the focused element is a secure password field; key input was not sent."
            )
        }
    }
}

/// Search the window for `identifier`, up to the second element that has it.
private func identifierRoute(_ root: AXUIElement, identifier: String) -> AxIdentifierRoute<AXUIElement> {
    var stack: [AXUIElement] = [root]
    var visited = 0
    var matches: [AXUIElement] = []
    while !stack.isEmpty && matches.count < 2 && visited < maxIdentifierResolveNodes {
        let current = stack.removeLast()
        visited += 1
        AXUIElementSetMessagingTimeout(current, axMessagingTimeoutSeconds)
        let attrs = axCopyMultiple(
            current,
            attributes: [kAXIdentifierAttribute as String, kAXChildrenAttribute as String]
        )
        // An app can list one element under two parents.
        if axString(attrs[kAXIdentifierAttribute as String]) == identifier,
            !matches.contains(where: { CFEqual($0, current) })
        {
            matches.append(current)
        }
        if let children = attrs[kAXChildrenAttribute as String] as? [AXUIElement] {
            for child in children.reversed() {
                stack.append(child)
            }
        }
    }
    return axIdentifierRoute(matches: matches, searchedAll: stack.isEmpty)
}

/// The live tree for the path resolver: children enumerated exactly as the
/// snapshot walk enumerates them (`axForEachListedChild`, hidden nodes left
/// out as in every daemon snapshot), bounded by the identifier search's node budget.
private final class LiveAxPathTree: AxPathTree {
    private var reads = 0

    func listedChildren(of node: AxReadNode) -> [AxReadNode] {
        var out: [AxReadNode] = []
        axForEachListedChild(
            of: node,
            includeHidden: false,
            proceed: { [unowned self] in
                self.reads += 1
                return self.reads <= maxIdentifierResolveNodes
            }
        ) { out.append($0) }
        return out
    }

    func role(of node: AxReadNode) -> String { axRoleAndLabel(node.attrs).role }
    func label(of node: AxReadNode) -> String? { axRoleAndLabel(node.attrs).label }
}

private func resolveElement(path: WireElementPath) throws -> AXUIElement {
    let wins = try axWindowsFor(pid: path.pid)
    guard let win = wins.first(where: { $0.window.windowId == path.windowId }) else {
        throw HelperError(
            code: "desktop-window-not-found",
            message: "window '\(path.windowId)' was not found for pid \(path.pid)"
        )
    }
    var requiredIdentifier: String? = nil
    if let id = path.identifier, !id.isEmpty {
        switch identifierRoute(win.element, identifier: id) {
        case .element(let only): return only
        case .pathWithIdentifier: requiredIdentifier = id
        case .path: break
        }
    }
    let expect = path.role.map { AxPathExpectation(role: $0, label: path.label) }
    switch axResolvePath(LiveAxPathTree(), root: axReadNode(win.element), indexPath: path.indexPath, expect: expect) {
    case .found(let node, let reresolved):
        if let id = requiredIdentifier, axString(node.attrs[kAXIdentifierAttribute as String]) != id {
            throw HelperError(
                code: "stale-element",
                message: "the element at the snapshot's path in window '\(path.windowId)' no longer has its identifier."
            )
        }
        if reresolved {
            FileHandle.standardError.write(Data(
                "browxai-desktop-helper: element path re-resolved by role and label at its last step\n".utf8))
        }
        return node.element
    case .stale(let why):
        throw HelperError(
            code: "stale-element",
            message: "element path could not be resolved in window '\(path.windowId)' (\(why.detail))."
        )
    }
}

func performElementAction(path: WireElementPath, action: String) throws {
    try requireNotStopped()
    try requireTrusted()
    try requireHumanIdle()
    try requireForeground(target: WireInputTarget(pid: path.pid, windowId: path.windowId))

    let el = try resolveElement(path: path)
    AXUIElementSetMessagingTimeout(el, axMessagingTimeoutSeconds)

    // The element walk and the action-list read can take a while: each branch
    // checks again right before acting.
    if action == "focus" {
        let support = attributeSettableSupport(el, kAXFocusedAttribute as String)
        if support == .missing { throw notSettableError(kAXFocusedAttribute as String) }
        try requireSafeToPost(target: WireInputTarget(pid: path.pid, windowId: path.windowId))
        let err = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        guard err == .success else {
            throw HelperError(
                code: axActionRefusalCode(support: support, callError: err.rawValue),
                message: "element did not accept AXFocused (AXError \(err.rawValue))."
            )
        }
        return
    }

    let axAction: String
    switch action {
    case "press": axAction = kAXPressAction as String
    case "showMenu": axAction = kAXShowMenuAction as String
    case "confirm": axAction = kAXConfirmAction as String
    case "increment": axAction = kAXIncrementAction as String
    case "decrement": axAction = kAXDecrementAction as String
    case "scrollToVisible": axAction = "AXScrollToVisible"
    default:
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "unsupported element action '\(action)'",
            rpcCode: rpcErrorInvalidParams
        )
    }

    let support = axActionSupport(actionNames: elementActionNames(el), action: axAction)
    if support == .missing {
        throw HelperError(
            code: axActionRefusalCode(support: .missing, callError: nil),
            message: "the element does not list \(axAction) in its Accessibility actions."
        )
    }
    try requireSafeToPost(target: WireInputTarget(pid: path.pid, windowId: path.windowId))
    let err = AXUIElementPerformAction(el, axAction as CFString)
    guard err == .success else {
        throw HelperError(
            code: axActionRefusalCode(support: support, callError: err.rawValue),
            message: "AXUIElementPerformAction(\(axAction)) failed (AXError \(err.rawValue))."
        )
    }
}

/// The element's `kAXActionNamesAttribute`, or nil when the read fails (a busy
/// app). A nil list leaves the call to decide.
private func elementActionNames(_ el: AXUIElement) -> [String]? {
    var names: CFArray?
    guard AXUIElementCopyActionNames(el, &names) == .success, let list = names as? [String] else {
        return nil
    }
    return list
}

/// Whether the element lets `attribute` be written.
private func attributeSettableSupport(_ el: AXUIElement, _ attribute: String) -> AxRouteSupport {
    var settable = DarwinBoolean(false)
    let err = AXUIElementIsAttributeSettable(el, attribute as CFString, &settable)
    return axSettableSupport(readError: err.rawValue, settable: settable.boolValue)
}

private func notSettableError(_ attribute: String) -> HelperError {
    HelperError(
        code: axActionRefusalCode(support: .missing, callError: nil),
        message: "the element's \(attribute) is not settable."
    )
}

func performSetValue(path: WireElementPath, text: String) throws {
    try requireNotStopped()
    try requireTrusted()
    try requireHumanIdle()
    try requireForeground(target: WireInputTarget(pid: path.pid, windowId: path.windowId))

    let el = try resolveElement(path: path)
    if isSecureElement(el) {
        throw HelperError(
            code: "desktop-secure-field",
            message: "refusing to set value on an AXSecureTextField."
        )
    }
    AXUIElementSetMessagingTimeout(el, axMessagingTimeoutSeconds)
    let support = attributeSettableSupport(el, kAXValueAttribute as String)
    if support == .missing { throw notSettableError(kAXValueAttribute as String) }
    try requireSafeToPost(target: WireInputTarget(pid: path.pid, windowId: path.windowId))
    let err = AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, text as CFTypeRef)
    guard err == .success else {
        throw HelperError(
            code: axActionRefusalCode(support: support, callError: err.rawValue),
            message: "AXUIElementSetAttributeValue(AXValue) failed (AXError \(err.rawValue))."
        )
    }
}

private func mouseButtonTypes(_ button: String) -> (CGEventType, CGEventType, CGMouseButton) {
    switch button {
    case "right": return (.rightMouseDown, .rightMouseUp, .right)
    case "middle": return (.otherMouseDown, .otherMouseUp, .center)
    default: return (.leftMouseDown, .leftMouseUp, .left)
    }
}

private func postMouse(
    source: CGEventSource?,
    type: CGEventType,
    at point: CGPoint,
    button: CGMouseButton,
    clickState: Int64? = nil
) throws {
    guard let ev = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: point, mouseButton: button) else {
        throw HelperError(code: "desktop-action-failed", message: "could not construct CGEvent mouse event.")
    }
    if let state = clickState {
        ev.setIntegerValueField(.mouseEventClickState, value: state)
    }
    postSynthetic(ev)
}

func performPointer(target: WireInputTarget, event: WirePointerEvent, connection: Int) throws {
    // The Stop already lifted this button: the `up` asked for has happened.
    if event.kind == "up", isOperatorStopped(), heldButtonReleasedOnStop(event.button) { return }
    var released = false
    defer {
        if event.kind == "up", !released { liftAfterRefusedUp(event.button, connection: connection) }
    }
    try requireNotStopped()
    try requireTrusted()
    try requireHumanIdle()
    try requireForeground(target: target)

    let point = CGPoint(x: event.x, y: event.y)
    try requirePointInTarget(target: target, at: point)

    let source = CGEventSource(stateID: .privateState)
    let (downType, upType, cgButton) = mouseButtonTypes(event.button)
    // Checked before each event, and before each down/up pair as a whole: a
    // refusal between a down and its up would leave the button held. An `up`
    // on its own is never refused, for the same reason.
    func check() throws {
        try requireSafeToPost(target: target)
        try requirePointInTarget(target: target, at: point)
    }
    func postDown(clickState: Int64) throws {
        try requireNotStopped()
        try postMouse(source: source, type: downType, at: point, button: cgButton, clickState: clickState)
        heldMouse.pressed(event.button, x: event.x, y: event.y, connection: connection)
    }
    func postUp(clickState: Int64) throws {
        try postMouse(source: source, type: upType, at: point, button: cgButton, clickState: clickState)
        heldMouse.released(event.button)
    }
    func holdingLock(_ post: () throws -> Void) throws {
        heldMouseLock.lock()
        defer { heldMouseLock.unlock() }
        try post()
    }
    func postPair(clickState: Int64) throws {
        try holdingLock {
            try postDown(clickState: clickState)
            try postUp(clickState: clickState)
        }
    }

    switch event.kind {
    case "move":
        try check()
        try postMove(source: source, at: point)
    case "down":
        try check()
        try holdingLock { try postDown(clickState: 1) }
    case "up":
        try holdingLock { try postUp(clickState: 1) }
        released = true
    case "click":
        try check()
        try postMouse(source: source, type: .mouseMoved, at: point, button: cgButton)
        try check()
        try postPair(clickState: 1)
    case "doubleClick":
        try check()
        try postMouse(source: source, type: .mouseMoved, at: point, button: cgButton)
        try check()
        try postPair(clickState: 1)
        try check()
        try postPair(clickState: 2)
    default:
        throw HelperError(
            code: "desktop-helper-protocol-error",
            message: "unsupported pointer event kind '\(event.kind)'",
            rpcCode: rpcErrorInvalidParams
        )
    }
}

func performScroll(target: WireInputTarget, x: Double, y: Double, dx: Double, dy: Double) throws {
    try requireNotStopped()
    try requireTrusted()
    try requireHumanIdle()
    try requireForeground(target: target)

    let point = CGPoint(x: x, y: y)
    try requirePointInTarget(target: target, at: point)

    let source = CGEventSource(stateID: .privateState)
    try requireSafeToPost(target: target)
    try postMove(source: source, at: point)
    guard let ev = CGEvent(
        scrollWheelEvent2Source: source,
        units: .pixel,
        wheelCount: 2,
        wheel1: Int32(-dy.rounded()),
        wheel2: Int32(-dx.rounded()),
        wheel3: 0
    ) else {
        throw HelperError(code: "desktop-action-failed", message: "could not construct CGEvent scroll event.")
    }
    try requireSafeToPost(target: target)
    try requirePointInTarget(target: target, at: point)
    postSynthetic(ev)
}

/// Keys that sit in one place on every layout. A printable character has no
/// entry: its key comes from the current layout (key-layout-model.swift).
private let virtualKeyCodes: [String: CGKeyCode] = [
    "enter": CGKeyCode(kVK_Return),
    "return": CGKeyCode(kVK_Return),
    "tab": CGKeyCode(kVK_Tab),
    "space": CGKeyCode(kVK_Space),
    " ": CGKeyCode(kVK_Space),
    "backspace": CGKeyCode(kVK_Delete),
    "delete": CGKeyCode(kVK_ForwardDelete),
    "escape": CGKeyCode(kVK_Escape),
    "esc": CGKeyCode(kVK_Escape),
    "arrowleft": CGKeyCode(kVK_LeftArrow),
    "left": CGKeyCode(kVK_LeftArrow),
    "arrowright": CGKeyCode(kVK_RightArrow),
    "right": CGKeyCode(kVK_RightArrow),
    "arrowup": CGKeyCode(kVK_UpArrow),
    "up": CGKeyCode(kVK_UpArrow),
    "arrowdown": CGKeyCode(kVK_DownArrow),
    "down": CGKeyCode(kVK_DownArrow),
    "home": CGKeyCode(kVK_Home),
    "end": CGKeyCode(kVK_End),
    "pageup": CGKeyCode(kVK_PageUp),
    "pagedown": CGKeyCode(kVK_PageDown),
    "f1": CGKeyCode(kVK_F1), "f2": CGKeyCode(kVK_F2), "f3": CGKeyCode(kVK_F3), "f4": CGKeyCode(kVK_F4),
    "f5": CGKeyCode(kVK_F5), "f6": CGKeyCode(kVK_F6), "f7": CGKeyCode(kVK_F7), "f8": CGKeyCode(kVK_F8),
    "f9": CGKeyCode(kVK_F9), "f10": CGKeyCode(kVK_F10), "f11": CGKeyCode(kVK_F11), "f12": CGKeyCode(kVK_F12),
]

private func modifierFlags(_ modifiers: [String]) -> CGEventFlags {
    var flags: CGEventFlags = []
    for m in modifiers {
        switch m.lowercased() {
        case "shift": flags.insert(.maskShift)
        case "control": flags.insert(.maskControl)
        case "alt": flags.insert(.maskAlternate)
        case "meta": flags.insert(.maskCommand)
        default: break
        }
    }
    return flags
}

/// The current keyboard layout's data. The ASCII capable layout stands in when
/// the current input source carries none.
private func currentKeyLayoutData() -> CFData? {
    // TIS keeps the selected source cached and hears of a switch through the
    // main run loop, which nothing else runs here: deliver what is waiting.
    // A switch whose notice has not arrived yet is read as the old layout.
    var handled = 0
    while handled < 16, CFRunLoopRunInMode(.defaultMode, 0, true) == .handledSource { handled += 1 }
    let sources = [TISCopyCurrentKeyboardLayoutInputSource, TISCopyCurrentASCIICapableKeyboardLayoutInputSource]
    for copy in sources {
        guard let source = copy()?.takeRetainedValue() else { continue }
        // The source owns the data, so keep it alive until the data is retained.
        let data = withExtendedLifetime(source) { () -> CFData? in
            TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData)
                .map { Unmanaged<CFData>.fromOpaque($0).takeUnretainedValue() }
        }
        if let data { return data }
    }
    return nil
}

/// `resolveLayoutKey` over the layout in use, read again on every call.
private func resolveOnCurrentLayout(character: String, modifiers: [String]) throws -> LayoutKeyResolution {
    // The TIS calls are main thread only. Requests run there (main.swift).
    guard Thread.isMainThread else {
        throw HelperError(code: "desktop-action-failed", message: "the keyboard layout can only be read on the main thread.")
    }
    let data = currentKeyLayoutData()
    let keyboardType = UInt32(LMGetKbdType())
    return resolveLayoutKey(character: character, modifiers: modifiers) { keyCode, state in
        guard let data, let bytes = CFDataGetBytePtr(data) else { return nil }
        let carbon = (state.shift ? shiftKey : 0) | (state.command ? cmdKey : 0)
        var deadKeyState: UInt32 = 0
        var length = 0
        var chars = [UniChar](repeating: 0, count: 4)
        // A dead key gives no character here: pressing it types nothing. A
        // Command shortcut matches it all the same.
        let options = state.command ? OptionBits(kUCKeyTranslateNoDeadKeysMask) : 0
        let status = bytes.withMemoryRebound(to: UCKeyboardLayout.self, capacity: 1) { layout in
            UCKeyTranslate(
                layout, keyCode, UInt16(kUCKeyActionDown), UInt32((carbon >> 8) & 0xFF), keyboardType,
                options, &deadKeyState, chars.count, &length, &chars)
        }
        guard status == noErr, length > 0 else { return nil }
        return String(decoding: chars[0..<length], as: UTF16.self)
    }
}

func performKeys(target: WireInputTarget, chord: WireKeyChord) throws {
    try requireNotStopped()
    try requireTrusted()
    try requireHumanIdle()
    try requireForeground(target: target)
    try requireNotSecureInput(pid: target.pid)

    let source = CGEventSource(stateID: .privateState)
    let flags = modifierFlags(chord.modifiers)
    let lower = chord.key.lowercased()

    var keyCode = virtualKeyCodes[lower]
    let utf16 = Array(chord.key.utf16)
    if keyCode == nil {
        guard utf16.count == 1, let scalar = chord.key.unicodeScalars.first,
            !CharacterSet.controlCharacters.contains(scalar)
        else {
            throw HelperError(
                code: "desktop-key-invalid",
                message: "unsupported key '\(chord.key)' on macOS."
            )
        }
        switch try resolveOnCurrentLayout(character: chord.key, modifiers: chord.modifiers) {
        case .keyCode(let code): keyCode = CGKeyCode(code)
        case .unicodeString: break
        case .refused:
            throw HelperError(
                code: "desktop-key-invalid",
                message: "'\(chord.key)' is not on the current keyboard layout with these modifiers, so the chord was not sent. "
                    + "Use a chord whose key the layout has, adding Shift if the layout needs it for this character."
            )
        }
    }

    // Virtual key 0 is a real key, so the Unicode event, which uses it, is only
    // reached without Control, Option or Command.
    guard let down = CGEvent(keyboardEventSource: source, virtualKey: keyCode ?? 0, keyDown: true),
        let up = CGEvent(keyboardEventSource: source, virtualKey: keyCode ?? 0, keyDown: false)
    else {
        throw HelperError(code: "desktop-action-failed", message: "could not construct CGEvent keyboard event.")
    }
    if !flags.isEmpty {
        down.flags = flags
        up.flags = flags
    }
    if keyCode == nil {
        down.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
        up.keyboardSetUnicodeString(stringLength: utf16.count, unicodeString: utf16)
    }
    try requireSafeToPost(target: target)
    postSyntheticToPid(target.pid, down, up)
}

func performText(target: WireInputTarget, text: String) throws -> WireTextSent {
    try requireNotStopped()
    try requireTrusted()
    try requireHumanIdle()
    try requireForeground(target: target)
    try requireNotSecureInput(pid: target.pid)

    let units = Array(text.utf16)
    let source = CGEventSource(stateID: .privateState)
    var sent = 0
    var offset = 0

    // Send in chunks of at most 32 UTF-16 code units. Before each chunk every
    // check runs again: the operator Stop, the person's idle time, the frontmost
    // app and the session's key window (RFC 0016 section 5.2, G5, G8).
    while offset < units.count {
        do {
            try requireNotSecureInput(pid: target.pid)
        } catch let err as HelperError {
            throw err.afterSending(sent)
        }
        do {
            try requireSafeToPost(target: target)
        } catch let err as HelperError where sent > 0 {
            throw HelperError(
                code: "desktop-focus-moved",
                message: "\(err.code): \(err.message) Stopped after sending \(sent) characters.",
                sent: sent
            )
        }
        var end = min(offset + maxTextChunkUtf16, units.count)
        // Avoid splitting a UTF-16 surrogate pair across the chunk boundary.
        if end < units.count && end - offset > 1 && (0xD800...0xDBFF).contains(units[end - 1]) {
            end -= 1
        }
        let chunk = Array(units[offset..<end])
        guard let down = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: true),
            let up = CGEvent(keyboardEventSource: source, virtualKey: 0, keyDown: false)
        else {
            throw HelperError(code: "desktop-action-failed", message: "could not construct CGEvent text event.")
                .afterSending(sent)
        }
        down.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        up.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
        postSyntheticToPid(target.pid, down, up)
        sent += chunk.count
        offset = end
    }
    return WireTextSent(sent: sent)
}

func performLaunch(identity: String) throws -> WireApp {
    try requireNotStopped()
    try requireNotDeniedSystemBundle(identity, verb: "launch")
    guard let appUrl = NSWorkspace.shared.urlForApplication(withBundleIdentifier: identity) else {
        throw HelperError(
            code: "desktop-app-not-running",
            message: "no installed macOS application was found for bundle identifier '\(identity)'."
        )
    }
    let config = NSWorkspace.OpenConfiguration()
    config.activates = false
    let sem = DispatchSemaphore(value: 0)
    var launchedApp: NSRunningApplication?
    var launchErr: Error?

    refreshRunningApps()
    let runningBefore = Set(
        NSRunningApplication.runningApplications(withBundleIdentifier: identity)
            .map { $0.processIdentifier })
    let openedAt = Date().timeIntervalSince1970
    NSWorkspace.shared.openApplication(at: appUrl, configuration: config) { app, err in
        launchedApp = app
        launchErr = err
        sem.signal()
    }
    if sem.wait(timeout: .now() + maxLaunchWaitSeconds) == .timedOut {
        throw HelperError(
            code: "desktop-helper-timeout",
            message: "launching '\(identity)' did not finish within \(Int(maxLaunchWaitSeconds)) s."
        )
    }
    if let err = launchErr {
        throw HelperError(
            code: "desktop-action-failed",
            message: "failed to launch '\(identity)': \(err.localizedDescription)"
        )
    }
    guard let app = launchedApp else {
        throw HelperError(
            code: "desktop-action-failed",
            message: "macOS did not return a running application handle for '\(identity)'."
        )
    }
    let frontPid = reportedFrontmostPid()
    return WireApp(
        identity: app.bundleIdentifier ?? identity,
        pid: app.processIdentifier,
        name: app.localizedName ?? identity,
        frontmost: app.processIdentifier == frontPid,
        started: launchStartedProcess(
            pid: app.processIdentifier,
            runningBefore: runningBefore,
            startedAt: processStartTime(pid: app.processIdentifier),
            openedAt: openedAt
        )
    )
}

/// Ask an app to quit: the process `pid`, or every instance without it.
func performQuit(identity: String, pid: Int32?) throws {
    try requireNotStopped()
    try requireNotDeniedSystemBundle(identity, verb: "quit")
    let instances = NSRunningApplication.runningApplications(withBundleIdentifier: identity)
    // Polite quit only (RFC 0016 D27): never call forceTerminate().
    for app in instances where pid == nil || app.processIdentifier == pid {
        _ = app.terminate()
    }
}

func performFocusWindow(windowId: String) throws {
    try requireNotStopped()
    try requireTrusted()
    var unreadable: [String] = []
    for app in NSWorkspace.shared.runningApplications {
        guard app.activationPolicy == .regular || app.activationPolicy == .accessory else { continue }
        if let bundleId = app.bundleIdentifier?.lowercased(),
            deniedSystemBundleIds.contains(bundleId)
        {
            continue
        }
        // One app whose windows cannot be read does not stop the search.
        let wins: [(element: AXUIElement, window: WireWindow)]
        do {
            wins = try axWindowsFor(pid: app.processIdentifier)
        } catch {
            unreadable.append(String(app.processIdentifier))
            continue
        }
        if let matched = wins.first(where: { $0.window.windowId == windowId }) {
            try focusAndConfirm(app: app, window: matched.element, windowId: windowId)
            return
        }
    }
    throw HelperError(
        code: "desktop-window-not-found",
        message: "window '\(windowId)' was not found on any running application."
            + (unreadable.isEmpty
                ? ""
                : " Accessibility could not read the windows of pid \(unreadable.joined(separator: ", ")) (\(desktopAxErrorCode)).")
    )
}

/// Whether `windowId` is the key window of the frontmost app `pid` right now.
private func isKeyWindowOfFrontmost(pid: Int32, windowId: String) -> Bool {
    guard liveFrontmostPid() == pid else { return false }
    return keyWindowId(pid: pid) == windowId
}

/// Raise, make main and key, and activate, then wait (bounded) for the key
/// window to be `windowId`. The window is raised and made key before the app is
/// activated: activating first brings the app's current key window forward,
/// which on a multi-window app is the window the person was using. The
/// sequence runs twice at most. A focus that does not land throws
/// `desktop-window-focus-failed`; it never reports success on its own word.
/// Each pass first refuses `desktop-human-active` inside the human-first pause.
private func focusAndConfirm(app: NSRunningApplication, window: AXUIElement, windowId: String) throws {
    let pid = app.processIdentifier
    let appEl = appElement(for: pid)
    AXUIElementSetMessagingTimeout(window, axMessagingTimeoutSeconds)
    for _ in 0..<2 {
        // G8: a window raised while the person types takes their next keystrokes.
        // Checked before each raise, after Stop, trust and the protected-surface skip.
        try requireHumanIdle()
        _ = AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
        _ = AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        _ = AXUIElementSetAttributeValue(window, kAXMainAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(window, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        _ = AXUIElementSetAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, window)
        // AX frontmost works from a background agent; NSRunningApplication
        // activation from a process that is not active can be declined.
        _ = AXUIElementSetAttributeValue(appEl, kAXFrontmostAttribute as CFString, kCFBooleanTrue)
        _ = app.activate(options: [])
        let deadline = Date().addingTimeInterval(focusWaitSeconds)
        while Date() < deadline {
            if isKeyWindowOfFrontmost(pid: pid, windowId: windowId) { return }
            // Let workspace notifications for this thread be delivered. With no
            // run-loop source the call returns at once, so sleep instead.
            if !RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(focusPollSeconds)) {
                Thread.sleep(forTimeInterval: focusPollSeconds)
            }
        }
    }
    if isKeyWindowOfFrontmost(pid: pid, windowId: windowId) { return }
    let keyNow = liveFrontmostPid() == pid ? keyWindowId(pid: pid) : nil
    throw HelperError(
        code: "desktop-window-focus-failed",
        message: keyNow == nil
            ? "macOS did not make window '\(windowId)' the key window, and the target application is not frontmost."
            : "macOS did not make window '\(windowId)' the key window; another window of the target application kept the key focus."
    )
}
