// Which event type a pointer move posts (RFC 0016). AppKit tracks a drag from
// the dragged event types, so a move made while the helper holds a button down
// is not a plain `mouseMoved`.
//
// No state of its own: the held button comes from the ledger in
// held-mouse-model.swift, so the local self-check
// (macos/launcher/status-model-check.swift) drives every case.

import CoreGraphics

/// The event type and button a move posts while `held` is down, or with no
/// button held when `held` is nil.
func mouseMoveEvent(held: HeldMouseButton?) -> (type: CGEventType, button: CGMouseButton) {
    switch held?.button {
    case nil: return (.mouseMoved, .left)
    case "right": return (.rightMouseDragged, .right)
    case "middle": return (.otherMouseDragged, .center)
    default: return (.leftMouseDragged, .left)
    }
}
