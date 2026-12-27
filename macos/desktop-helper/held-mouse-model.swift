// Which mouse buttons the helper itself holds down.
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
    mutating func pressed(_ button: String, x: Double, y: Double) {
        released(button)
        held.append(HeldMouseButton(button: Self.canonical(button), x: x, y: y))
    }

    /// The helper posted an up.
    mutating func released(_ button: String) {
        let name = Self.canonical(button)
        held.removeAll { $0.button == name }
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
