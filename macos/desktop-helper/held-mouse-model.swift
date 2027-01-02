// Which mouse buttons the helper itself holds down. The one record of them:
// a Stop lifts from it, and a move reads it to decide whether it is a drag.
//
// After an operator Stop the helper refuses input, and a managed helper exits.
// A drag cut short there would leave its button down. The helper may then
// release a button it pressed itself, and nothing else: input.swift records
// every down and up it posts here, and on Stop it lifts what is still held.
//
// No framework imports, so the local self-check
// (macos/launcher/status-model-check.swift) drives it.

/// A button the helper holds, and where it pressed it.
struct HeldMouseButton: Equatable {
    let button: String
    let x: Double
    let y: Double
    /// The connection that pressed it. Nil once moves no longer drag with it:
    /// that connection ended, or the button read up after a refused `up`.
    var connection: Int?
    /// Set once an `up` for this button was refused.
    var upRefused = false
}

struct HeldMouseLedger: Equatable {
    private(set) var held: [HeldMouseButton] = []
    private(set) var releasedOnStop: Set<String> = []

    /// The button a wire name acts on. Any other name is the left button, as in
    /// `mouseButtonTypes`.
    static func canonical(_ button: String) -> String {
        return button == "right" || button == "middle" ? button : "left"
    }

    /// The helper posted a down.
    mutating func pressed(_ button: String, x: Double, y: Double, connection: Int) {
        released(button)
        held.append(HeldMouseButton(button: Self.canonical(button), x: x, y: y, connection: connection))
    }

    /// The helper posted an up.
    mutating func released(_ button: String) {
        let name = Self.canonical(button)
        held.removeAll { $0.button == name }
    }

    /// An `up` for `button` was refused. `lift` releases the button in place and says
    /// whether it could. It runs only for a button that `connection` pressed itself.
    mutating func upRefused(_ button: String, connection: Int, lift: (HeldMouseButton) -> Bool) {
        let name = Self.canonical(button)
        for i in held.indices.reversed() where held[i].button == name {
            held[i].upRefused = true
            if held[i].connection == connection && lift(held[i]) { held.remove(at: i) }
        }
    }

    /// `connection` ended. Its buttons stay held for a Stop: forgetting one
    /// would leave it down, because nothing posted an `up`.
    mutating func disconnected(_ connection: Int) {
        for i in held.indices where held[i].connection == connection { held[i].connection = nil }
    }

    /// The button a move drags with: the most recently pressed one still held.
    ///
    /// The system's button state counts only after a refused `up`: a `down` just
    /// posted may not show there yet. After a refusal the button reads up once
    /// the person, or anything else, has released it. Moves then stop dragging
    /// with it. It stays in the ledger, so a wrong reading cannot keep a Stop
    /// from lifting it; the cost is one extra `up` on Stop.
    mutating func dragging(systemSaysDown: (String) -> Bool) -> HeldMouseButton? {
        for i in held.indices.reversed() where held[i].connection != nil {
            if held[i].upRefused && !systemSaysDown(held[i].button) {
                held[i].connection = nil
                continue
            }
            return held[i]
        }
        return nil
    }

    /// The buttons to lift after an operator Stop. Each is returned once.
    mutating func takeForStop() -> [HeldMouseButton] {
        let taken = held
        held = []
        releasedOnStop.formUnion(taken.map { $0.button })
        return taken
    }

    /// Whether the Stop already lifted `button`, so a late `up` for it has
    /// nothing left to do.
    func wasReleasedOnStop(_ button: String) -> Bool {
        return releasedOnStop.contains(Self.canonical(button))
    }
}
