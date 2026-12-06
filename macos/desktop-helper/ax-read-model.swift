// Pure rules for an Accessibility attribute read that did not return data:
// the AXError's name, when a multiple-attribute read is retried one attribute
// at a time, whether a window list read is an app with no windows or a read
// that failed, and how the focused and main windows join the list. A window
// read where nothing could be read refuses with `desktop-ax-error`; it never
// reads as an empty list.
//
// No Accessibility calls here: accessibility.swift makes the calls and passes
// raw `AXError` values in, so the local self-check
// (macos/launcher/status-model-check.swift) covers every branch without a desktop.

/// The refusal a failed window list read raises.
let desktopAxErrorCode = "desktop-ax-error"

/// `AXError` raw values (HIServices `AXError.h`), with the names the refusal
/// text uses. Plain integers so this file needs no framework import.
let axErrorNames: [Int32: String] = [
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

/// Stands in for an AXError when the read succeeded but the value was not a
/// list of elements.
let axUnexpectedValueName = "unexpected-value-type"

func axErrorName(_ raw: Int32) -> String {
    return axErrorNames[raw] ?? "AXError(\(raw))"
}

/// A multiple-attribute read that fails as a whole says nothing about each
/// attribute, so every attribute is read again on its own.
func axShouldRetrySingly(multipleReadError: Int32) -> Bool {
    return multipleReadError != axErrorSuccessRaw
}

/// After one single read failed: keep reading the next attribute unless the
/// app ran into the messaging timeout (`kAXErrorCannotComplete` after about
/// the whole timeout), so a hung app costs one more timeout and no more.
func axContinueSingleRetries(lastError: Int32, elapsedSeconds: Double, timeoutSeconds: Double) -> Bool {
    let cannotComplete: Int32 = -25204
    if lastError == cannotComplete && elapsedSeconds >= timeoutSeconds * 0.9 { return false }
    return true
}

enum AxWindowListOutcome: Equatable {
    /// The read succeeded: the list, possibly empty (an app with no windows).
    case list
    /// The windows attribute could not be read.
    case axError(name: String)
}

/// `readError` is the AXError of the windows attribute read (after the single
/// retry), `isElementList` whether the value is a list of elements. Only a
/// successful read of a list is a list; every error, `kAXErrorNoValue`
/// included, refuses.
func axWindowListOutcome(readError: Int32, isElementList: Bool) -> AxWindowListOutcome {
    guard readError == axErrorSuccessRaw else { return .axError(name: axErrorName(readError)) }
    return isElementList ? .list : .axError(name: axUnexpectedValueName)
}

enum AxWindowUnion<Window> {
    case windows([Window])
    case axError(name: String)
}

/// The windows to list: the AXWindows list when it was read, then the focused
/// and main windows (`extras`, each only when it was read) that the list
/// leaves out, compared with `isSame`. A floating window that AXWindows omits
/// is listed this way. A failed list read with a focused or main window still
/// lists what was read; only when nothing was read does it refuse, with the
/// list read's error.
func axWindowUnion<Window>(
    listed: [Window]?,
    windowsError: Int32,
    extras: [Window],
    isSame: (Window, Window) -> Bool
) -> AxWindowUnion<Window> {
    var out: [Window] = []
    switch axWindowListOutcome(readError: windowsError, isElementList: listed != nil) {
    case .list:
        out = listed ?? []
    case .axError(let name):
        if extras.isEmpty { return .axError(name: name) }
    }
    for extra in extras where !out.contains(where: { isSame($0, extra) }) {
        out.append(extra)
    }
    return .windows(out)
}

/// Two AX windows are one window server window when each has exactly that
/// one candidate.
func axSameSingleCandidate(_ a: [UInt32], _ b: [UInt32]) -> Bool {
    let sa = Set(a)
    let sb = Set(b)
    return sa.count == 1 && sa == sb
}

/// The refusal text: the AXError name and the pid only, never a title, a value
/// or anything else read from the app.
func desktopAxErrorMessage(pid: Int32, errorName: String) -> String {
    return "Accessibility could not read the windows of pid \(pid) (\(errorName)). "
        + "The app may be busy, or may not expose its windows to Accessibility. "
        + "Retry; if it keeps failing, restart the desktop helper (Stop Helper, then Start Helper in Browxai.app)."
}
