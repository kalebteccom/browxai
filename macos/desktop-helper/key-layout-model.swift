// Which physical key a printable chord character is on, for the keyboard layout
// in use (RFC 0016). A virtual key code names a position, and the app reads the
// character from the layout, so a fixed US table sends Cmd+A as Cmd+Q on a
// French layout.
//
// A lookup over an injected translate closure: input.swift feeds it
// UCKeyTranslate, and the local self-check
// (macos/launcher/status-model-check.swift) feeds it fake layouts.

/// The modifiers a layout is asked about. Command is here because some layouts
/// change under it ("Dvorak - QWERTY Command", the Cyrillic ones), and Shift
/// because it changes the character. Control and Option are left out: Control
/// turns letters into control characters, Option into other symbols, and a
/// shortcut such as Option+A names the key that reads "a" without them.
struct KeyTranslationState: Equatable {
    let shift: Bool
    let command: Bool
}

/// The character a key produces in a state, or nil for none or a dead key.
typealias KeyTranslate = (_ keyCode: UInt16, _ state: KeyTranslationState) -> String?

enum LayoutKeyResolution: Equatable {
    /// Post this key code with exactly the chord's modifiers.
    case keyCode(UInt16)
    /// No key for it, and no Control, Option or Command: send the character
    /// itself as a Unicode string.
    case unicodeString
    /// No key for it in a chord with Control, Option or Command: send nothing.
    case refused
}

/// The numeric keypad's key codes.
let keypadKeyCodes: Set<UInt16> = [65, 67, 69, 71, 75, 76, 78, 81, 82, 83, 84, 85, 86, 87, 88, 89, 91, 92, 95]

/// The key for `character` under the chord's `modifiers`. No modifier is ever
/// added: a character the layout only gives with Shift is not found by a chord
/// without it.
///
/// Digits are the case to know. A French layout has `&` on the key a US layout
/// calls 1, and the digit under Shift. When the layout's Command table gives the
/// digit, Cmd+1 resolves to that key. When it gives `&`, Cmd+1 is refused:
/// whether a given app takes that key press as Cmd+1 is not something this
/// lookup can tell, and the keypad's 1 is a different key to apps. Cmd+Shift+1
/// resolves.
func resolveLayoutKey(character: String, modifiers: [String], translate: KeyTranslate) -> LayoutKeyResolution {
    let names = Set(modifiers.map { $0.lowercased() })
    let command = names.contains("meta")
    let accelerator = command || names.contains("control") || names.contains("alt")
    let shift = names.contains("shift")

    let mainKeys = (UInt16(0)...127).filter { !keypadKeyCodes.contains($0) }
    let keypadKeys = keypadKeyCodes.sorted()
    func find(_ wanted: String, in codes: [UInt16], shift: Bool, command: Bool = command) -> UInt16? {
        let state = KeyTranslationState(shift: shift, command: command)
        return codes.first { translate($0, state) == wanted }
    }

    // "Meta+A" names the A key, as "Meta+a" does.
    var candidates = [character]
    if accelerator && character.lowercased() != character { candidates.append(character.lowercased()) }

    // With Shift in the chord, the shifted character first ("?"), then the key's
    // unshifted one ("/", or "z" in Cmd+Shift+z).
    let shiftStates = shift ? [true, false] : [false]
    for wanted in candidates {
        for state in shiftStates {
            if let code = find(wanted, in: mainKeys, shift: state) { return .keyCode(code) }
        }
    }
    // The keypad only for a character the main keys do not have at all.
    for wanted in candidates
    where find(wanted, in: mainKeys, shift: false) == nil && find(wanted, in: mainKeys, shift: true) == nil {
        for state in shiftStates {
            if let code = find(wanted, in: keypadKeys, shift: state) { return .keyCode(code) }
        }
    }
    // Control or Option with a letter a non-Latin layout only has under Command:
    // the shortcut's key is the one Command uses. A Latin layout found it above.
    if accelerator && !command {
        for wanted in candidates where isAsciiLetter(wanted) {
            for state in shiftStates {
                if let code = find(wanted, in: mainKeys, shift: state, command: true) { return .keyCode(code) }
            }
        }
    }
    return accelerator ? .refused : .unicodeString
}

private func isAsciiLetter(_ character: String) -> Bool {
    guard let scalar = character.unicodeScalars.first, character.unicodeScalars.count == 1 else { return false }
    return ("a"..."z").contains(scalar) || ("A"..."Z").contains(scalar)
}
