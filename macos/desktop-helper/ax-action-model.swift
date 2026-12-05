// Pure classification of an Accessibility action or value write that did not
// happen (RFC 0021 section 3.5). The daemon answers `desktop-action-unsupported`
// with a pointer or typed fallback and returns `desktop-action-failed` as it is,
// so the split decides whether a busy app ever gets a synthetic click.
//
// No Accessibility calls here: input.swift reads the element and passes plain
// values in, so the local self-check (macos/launcher/status-model-check.swift)
// covers every branch without a desktop.

/// The element has no Accessibility route for the verb: a pointer or typed
/// fallback may stand in.
let desktopActionUnsupportedCode = "desktop-action-unsupported"
/// The element has the route, but the call failed. Never a fallback on macOS.
let desktopActionFailedCode = "desktop-action-failed"

/// `AXError` raw values the classification reads (HIServices `AXError.h`).
/// Plain integers so this file needs no framework import.
let axErrorSuccessRaw: Int32 = 0
let axErrorAttributeUnsupportedRaw: Int32 = -25205
let axErrorActionUnsupportedRaw: Int32 = -25206

/// What the element says about the verb before the call.
enum AxRouteSupport: Equatable {
    /// The element lists the action, or the attribute is settable.
    case supported
    /// The element does not list the action, or the attribute is not settable.
    case missing
    /// The read itself failed (a busy app, a timeout); the call decides.
    case unknown
}

/// From `AXUIElementCopyActionNames`: nil when the read failed.
func axActionSupport(actionNames: [String]?, action: String) -> AxRouteSupport {
    guard let names = actionNames else { return .unknown }
    return names.contains(action) ? .supported : .missing
}

/// From `AXUIElementIsAttributeSettable`: its result code and the flag it wrote.
/// An element without the attribute at all has no route either.
func axSettableSupport(readError: Int32, settable: Bool) -> AxRouteSupport {
    if readError == axErrorSuccessRaw { return settable ? .supported : .missing }
    if readError == axErrorAttributeUnsupportedRaw { return .missing }
    return .unknown
}

/// The refusal code for a verb that did not run. `callError` is the raw
/// `AXError` of the call, or nil when the call was never made because the
/// element said the route is missing. Only a missing route or an
/// unsupported-action or unsupported-attribute result is "unsupported"; every
/// other error, including `kAXErrorCannotComplete` from a busy app, is "failed".
func axActionRefusalCode(support: AxRouteSupport, callError: Int32?) -> String {
    if support == .missing { return desktopActionUnsupportedCode }
    if let raw = callError,
        raw == axErrorActionUnsupportedRaw || raw == axErrorAttributeUnsupportedRaw
    {
        return desktopActionUnsupportedCode
    }
    return desktopActionFailedCode
}
