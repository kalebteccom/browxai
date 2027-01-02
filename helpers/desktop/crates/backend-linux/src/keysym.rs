//! X11 keysym resolution for `keys` and `text` over XTest.

use browxai_desktop_protocol::{DesktopKeyChord, DesktopModifier};

pub const XK_SHIFT_L: u32 = 0xFFE1;
pub const XK_CONTROL_L: u32 = 0xFFE3;
pub const XK_ALT_L: u32 = 0xFFE9;
pub const XK_SUPER_L: u32 = 0xFFEB;

/// Map a `DesktopModifier` to its canonical X11 modifier keysym.
pub fn modifier_keysym(modifier: DesktopModifier) -> u32 {
    match modifier {
        DesktopModifier::Shift => XK_SHIFT_L,
        DesktopModifier::Control => XK_CONTROL_L,
        DesktopModifier::Alt => XK_ALT_L,
        DesktopModifier::Meta => XK_SUPER_L,
    }
}

/// Resolve a named key (e.g. `"Enter"`, `"Tab"`, `"ArrowDown"`, `"F1"`, `"a"`)
/// to an X11 keysym.
pub fn key_name_to_keysym(name: &str) -> Option<u32> {
    let named = match name {
        "Enter" | "Return" => Some(0xFF0D),
        "Tab" => Some(0xFF09),
        "Escape" | "Esc" => Some(0xFF1B),
        "Backspace" | "BackSpace" => Some(0xFF08),
        "Delete" => Some(0xFFFF),
        "Insert" => Some(0xFF63),
        "Space" | " " => Some(0x0020),
        "ArrowUp" | "Up" => Some(0xFF52),
        "ArrowDown" | "Down" => Some(0xFF54),
        "ArrowLeft" | "Left" => Some(0xFF51),
        "ArrowRight" | "Right" => Some(0xFF53),
        "Home" => Some(0xFF50),
        "End" => Some(0xFF57),
        "PageUp" => Some(0xFF55),
        "PageDown" => Some(0xFF56),
        "F1" => Some(0xFFBE),
        "F2" => Some(0xFFBF),
        "F3" => Some(0xFFC0),
        "F4" => Some(0xFFC1),
        "F5" => Some(0xFFC2),
        "F6" => Some(0xFFC3),
        "F7" => Some(0xFFC4),
        "F8" => Some(0xFFC5),
        "F9" => Some(0xFFC6),
        "F10" => Some(0xFFC7),
        "F11" => Some(0xFFC8),
        "F12" => Some(0xFFC9),
        _ => None,
    };
    if named.is_some() {
        return named;
    }
    char_to_keysym(single_char(name)?)
}

/// The character `name` stands for, when it is one character.
pub fn single_char(name: &str) -> Option<char> {
    let mut chars = name.chars();
    let ch = chars.next()?;
    chars.next().is_none().then_some(ch)
}

/// Whether the chord holds a modifier that makes a shortcut of its key.
pub fn is_shortcut(chord: &DesktopKeyChord) -> bool {
    chord
        .modifiers
        .iter()
        .any(|m| !matches!(m, DesktopModifier::Shift))
}

/// The keysym of the chord's key. In a shortcut without Shift a letter names its
/// key whatever its case: `Control+A` is Ctrl and the A key.
pub fn chord_keysym(chord: &DesktopKeyChord) -> Option<u32> {
    if is_shortcut(chord) && !chord.modifiers.contains(&DesktopModifier::Shift) {
        if let Some(ch) = single_char(&chord.key) {
            let mut lower = ch.to_lowercase();
            if let (Some(letter), None) = (lower.next(), lower.next()) {
                return char_to_keysym(letter);
            }
        }
    }
    key_name_to_keysym(&chord.key)
}

/// Convert a single Unicode scalar value to an X11 keysym.
pub fn char_to_keysym(ch: char) -> Option<u32> {
    let cp = ch as u32;
    match ch {
        '\n' | '\r' => Some(0xFF0D),
        '\t' => Some(0xFF09),
        '\u{0008}' => Some(0xFF08),
        '\u{0020}'..='\u{007E}' | '\u{00A0}'..='\u{00FF}' => Some(cp),
        _ if cp >= 0x0100 => Some(0x0100_0000 | cp),
        _ => None,
    }
}

/// Result of looking up a keysym in the X11 keyboard mapping table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ResolvedKey {
    pub keycode: u8,
    pub needs_shift: bool,
}

/// Find the keycode (and whether Shift is required) for `keysym` in layout `group`
/// of a flat `GetKeyboardMapping` reply. Columns 0 and 1 are the first group and 2
/// and 3 the second. The reply has no fixed place for a later one, which finds nothing.
pub fn lookup_keycode(
    keysyms: &[u32],
    keysyms_per_keycode: u8,
    min_keycode: u8,
    keysym: u32,
    group: u8,
) -> Option<ResolvedKey> {
    let stride = usize::from(keysyms_per_keycode);
    if stride == 0 {
        return None;
    }
    // A reply of two columns holds one group, which every group then uses.
    let first = match group {
        0 => 0,
        _ if stride <= 2 => 0,
        1 => 2,
        _ => return None,
    };
    // Prefer the unshifted column before the shifted one.
    for col in [first, first + 1] {
        if col >= stride {
            continue;
        }
        for (idx, chunk) in keysyms.chunks_exact(stride).enumerate() {
            if chunk[col] == keysym {
                let code = u8::try_from(usize::from(min_keycode) + idx).ok()?;
                return Some(ResolvedKey {
                    keycode: code,
                    needs_shift: col == first + 1,
                });
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_named_and_ascii_keys() {
        assert_eq!(key_name_to_keysym("Enter"), Some(0xFF0D));
        assert_eq!(key_name_to_keysym("a"), Some(b'a' as u32));
        assert_eq!(key_name_to_keysym("A"), Some(b'A' as u32));
        assert_eq!(key_name_to_keysym("UnknownKeyName"), None);
    }

    #[test]
    fn prefers_unshifted_keycode_match() {
        // Two keycodes (min=8), 2 keysyms per keycode:
        // keycode 8: ['a', 'A'], keycode 9: ['b', 'B']
        let table = [b'a' as u32, b'A' as u32, b'b' as u32, b'B' as u32];
        assert_eq!(
            lookup_keycode(&table, 2, 8, b'a' as u32, 0),
            Some(ResolvedKey {
                keycode: 8,
                needs_shift: false
            })
        );
        assert_eq!(
            lookup_keycode(&table, 2, 8, b'A' as u32, 0),
            Some(ResolvedKey {
                keycode: 8,
                needs_shift: true
            })
        );
    }

    #[test]
    fn looks_up_the_columns_of_the_active_group() {
        // One key that gives a/A in the first group and q/Q in the second.
        let letters = *b"aAqQ";
        let table = letters.map(u32::from);
        let find = |ch: u8, group| lookup_keycode(&table, 4, 8, u32::from(ch), group);
        let key = |needs_shift| {
            Some(ResolvedKey {
                keycode: 8,
                needs_shift,
            })
        };
        assert_eq!(find(b'A', 0), key(true));
        assert_eq!(find(b'q', 0), None);
        assert_eq!(find(b'q', 1), key(false));
        assert_eq!(find(b'Q', 1), key(true));
        assert_eq!(find(b'a', 1), None);
        assert_eq!(find(b'a', 2), None);
        // Without columns for it, the second group is the first.
        assert_eq!(
            lookup_keycode(&table[..2], 2, 8, u32::from(b'a'), 1),
            key(false)
        );
    }

    #[test]
    fn a_shortcut_letter_names_its_key_in_either_case() {
        use DesktopModifier::{Alt, Control, Meta, Shift};
        let keysym = |key: &str, modifiers: &[DesktopModifier]| {
            chord_keysym(&DesktopKeyChord {
                key: key.into(),
                modifiers: modifiers.to_vec(),
            })
        };
        for modifier in [Alt, Control, Meta] {
            assert_eq!(keysym("A", &[modifier]), Some(u32::from(b'a')));
            assert_eq!(keysym("a", &[modifier]), Some(u32::from(b'a')));
        }
        assert_eq!(keysym("A", &[]), Some(u32::from(b'A')));
        assert_eq!(keysym("A", &[Control, Shift]), Some(u32::from(b'A')));
        assert_eq!(keysym("?", &[Control]), Some(u32::from(b'?')));
        assert_eq!(keysym("Enter", &[Control]), Some(0xFF0D));
    }
}
