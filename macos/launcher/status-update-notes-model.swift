// Pure model for the release notes the Updates section shows (RFC 0022 sections
// 4.3 and 4.8, threat T13). No AppKit. status-update-section.swift puts the
// result in a read-only plain-text view.
//
// The notes are the Release `body`, which anyone who can edit the Release
// controls. They are treated as untrusted plain text:
// - Nothing is rendered as Markdown or HTML, and no link in them becomes a link.
//   The only link is "View on GitHub", built from the tag by the pinned-page rule.
// - CRLF, a lone CR, U+0085, U+2028 and U+2029 become a newline.
// - Every other control character goes, except tab: C0, DEL and C1, NUL included.
// - ANSI escape sequences go whole (CSI and OSC, 7-bit and 8-bit), so no
//   "[31m" is left behind.
// - Every format character goes (bidi embeddings, overrides and isolates, the
//   LRM, RLM and ALM marks, zero-width spaces, the BOM, tag characters), except
//   the zero-width joiner and non-joiner that emoji and some scripts need.
// - Noncharacters, surrogates and U+FFFC go. A lone surrogate in the JSON
//   arrives as U+FFFD and stays as that visible replacement character.
// - A run of combining marks is cut after `maxReleaseNotesCombiningRun`, so
//   one stacked character cannot cover the lines around it.
// - Trailing spaces and tabs go, and blank lines are trimmed at both ends and
//   cut to two in a row.
// - Caps: `maxReleaseNotesBytes` of UTF-8 in all (the RFC's 64 KB),
//   `maxReleaseNotesLines` lines, `maxReleaseNotesLineLength` scalars a line, and
//   at most `maxReleaseNotesInputScalars` scalars read. Hitting any of them marks
//   the text truncated, and the section says so.

import Foundation

/// RFC 0022 section 4.3: the shown text is at most 64 KB.
let maxReleaseNotesBytes = 65_536
let maxReleaseNotesLines = 1_000
/// Longer lines are cut to this length, "..." included.
let maxReleaseNotesLineLength = 1_000
/// The scan stops here, so a body of characters that all get removed costs a
/// bounded amount of work on every render.
let maxReleaseNotesInputScalars = 4 * maxReleaseNotesBytes
let maxReleaseNotesCombiningRun = 8
let releaseNotesLineCut = "..."

struct ReleaseNotesText: Equatable {
    /// Plain text, newline-separated, no trailing newline. Empty when nothing is left.
    let text: String
    /// A cap cut something off.
    let truncated: Bool
}

private enum EscapeState {
    case none
    /// After ESC: the next scalar picks the kind of sequence.
    case escape
    /// CSI: parameters and intermediates up to a final byte in 0x40...0x7E.
    case csi
    /// OSC: up to BEL, ST (ESC \ or U+009C) or the end of the line.
    case osc
    /// ESC seen inside an OSC: a backslash ends it.
    case oscEscape
}

private func isNewlineScalar(_ v: UInt32) -> Bool {
    v == 0x0A || v == 0x85 || v == 0x2028 || v == 0x2029
}

/// Whether a scalar is dropped from the notes. Newlines, CR and ESC are handled
/// before this is asked.
func isReleaseNotesScalarRemoved(_ s: Unicode.Scalar) -> Bool {
    let v = s.value
    if v == 0x09 { return false }
    if v < 0x20 || (v >= 0x7F && v <= 0x9F) { return true }
    // The zero-width non-joiner and joiner stay: emoji sequences and several
    // scripts need them, and they cannot reorder text.
    if v == 0x200C || v == 0x200D { return false }
    if v == 0xFFFC { return true }
    if (v >= 0xD800 && v <= 0xDFFF) || s.properties.isNoncharacterCodePoint { return true }
    switch s.properties.generalCategory {
    case .format, .control, .surrogate, .lineSeparator, .paragraphSeparator: return true
    default: return false
    }
}

private func isCombiningMark(_ s: Unicode.Scalar) -> Bool {
    switch s.properties.generalCategory {
    case .nonspacingMark, .enclosingMark, .spacingMark: return true
    default: return false
    }
}

/// The notes as they are shown. See the file header for every rule.
func sanitizeReleaseNotes(_ raw: String) -> ReleaseNotesText {
    var out = String.UnicodeScalarView()
    var outBytes = 0
    var outLines = 0
    var truncated = false
    var done = false

    var line = String.UnicodeScalarView()
    var lineLength = 0
    var lineCut = false
    var combiningRun = 0
    var pendingBlank = 0
    var started = false

    // Close the current line: trim it, then add it if it fits under every cap.
    func endLine() {
        var scalars = Array(line)
        while let last = scalars.last, last == " " || last == "\t" { scalars.removeLast() }
        if lineCut {
            // The marker takes the place of the last characters, so a cut line is
            // at most the line cap and sanitizing it again changes nothing.
            let marker = Array(releaseNotesLineCut.unicodeScalars)
            scalars.removeLast(min(scalars.count, marker.count))
            while let last = scalars.last, last == " " || last == "\t" { scalars.removeLast() }
            scalars.append(contentsOf: marker)
        }
        line = String.UnicodeScalarView()
        lineLength = 0
        lineCut = false
        combiningRun = 0
        if scalars.isEmpty {
            if started { pendingBlank += 1 }
            return
        }
        let blanks = min(pendingBlank, 2)
        let bytes = scalars.reduce(0) { $0 + UTF8.width($1) }
        let separators = (started ? 1 : 0) + blanks
        if outLines + blanks + 1 > maxReleaseNotesLines || outBytes + separators + bytes > maxReleaseNotesBytes {
            truncated = true
            done = true
            return
        }
        for _ in 0..<separators { out.append("\n") }
        out.append(contentsOf: scalars)
        outBytes += separators + bytes
        outLines += blanks + 1
        pendingBlank = 0
        started = true
    }

    func append(_ s: Unicode.Scalar) {
        if isCombiningMark(s) {
            combiningRun += 1
            if combiningRun > maxReleaseNotesCombiningRun { return }
        } else {
            combiningRun = 0
        }
        if lineLength >= maxReleaseNotesLineLength {
            lineCut = true
            truncated = true
            return
        }
        line.append(s)
        lineLength += 1
    }

    var state = EscapeState.none
    var afterCR = false
    var read = 0
    for s in raw.unicodeScalars {
        if done { break }
        if read >= maxReleaseNotesInputScalars { truncated = true; break }
        read += 1
        let v = s.value
        let wasCR = afterCR
        afterCR = false

        // Escape sequences first. A newline always ends one, so a broken
        // sequence never swallows the rest of the notes.
        switch state {
        case .none:
            break
        case .escape:
            if v == 0x5B { state = .csi; continue }
            if v == 0x5D { state = .osc; continue }
            state = .none
            // A two-character escape (ESC 7, ESC c, ...) goes whole.
            if v >= 0x20 && v <= 0x7E { continue }
        case .csi:
            if v >= 0x20 && v <= 0x3F { continue }
            if v >= 0x40 && v <= 0x7E { state = .none; continue }
            state = .none
        case .osc, .oscEscape:
            if v == 0x07 || v == 0x9C || (state == .oscEscape && v == 0x5C) { state = .none; continue }
            if v == 0x0A || v == 0x0D || v == 0x85 || v == 0x2028 || v == 0x2029 {
                state = .none
            } else {
                state = v == 0x1B ? .oscEscape : .osc
                continue
            }
        }

        if v == 0x1B { state = .escape; continue }
        if v == 0x9B { state = .csi; continue }
        if v == 0x9D { state = .osc; continue }
        if v == 0x0D { afterCR = true; endLine(); continue }
        if isNewlineScalar(v) {
            // The LF of a CRLF was already counted by the CR.
            if !(v == 0x0A && wasCR) { endLine() }
            continue
        }
        if isReleaseNotesScalarRemoved(s) { continue }
        append(s)
    }
    if !done { endLine() }
    return ReleaseNotesText(text: String(out), truncated: truncated)
}

// MARK: - The section's notes

let releaseNotesViewOnGitHubTitle = "View on GitHub"
let releaseNotesEmptyText = "This release has no notes."
let releaseNotesUnreadableText = "Browxai cannot show these notes."
let releaseNotesTruncatedText = "Browxai shortened these notes."
/// Follows the two lines above when "View on GitHub" is offered.
let releaseNotesFullTextHint = " View on GitHub has all of them."

/// What the Updates section shows about the offered release's notes.
struct UpdateReleaseNotes: Equatable {
    /// The notes, sanitized. Nil when nothing is left to show.
    let text: String?
    /// One line under the text, or in its place: no notes, notes cut short, or
    /// notes that are all removed characters.
    let note: String?
    /// "View on GitHub", only for a tag the `latest` channel accepts and an
    /// `html_url` that is that tag's pinned page.
    let viewOnGitHub: CompanionButton?
    /// The VoiceOver label of the text view.
    let accessibilityLabel: String
}

/// The notes for `offer`, or nil without one.
func buildUpdateReleaseNotes(_ offer: UpdateOffer?) -> UpdateReleaseNotes? {
    guard let offer = offer else { return nil }
    var button: CompanionButton? = nil
    if latestChannelTagVersion(offer.tag) != nil, offer.htmlURL == pinnedReleasePageURLString(tag: offer.tag) {
        button = CompanionButton(
            title: releaseNotesViewOnGitHubTitle, action: .openReleaseNotes(tag: offer.tag), enabled: true)
    }
    let clean = sanitizeReleaseNotes(offer.body)
    let hint = button == nil ? "" : releaseNotesFullTextHint
    let note: String?
    if clean.text.isEmpty {
        note = clean.truncated ? releaseNotesUnreadableText + hint : releaseNotesEmptyText
    } else {
        note = clean.truncated ? releaseNotesTruncatedText + hint : nil
    }
    return UpdateReleaseNotes(
        text: clean.text.isEmpty ? nil : clean.text, note: note, viewOnGitHub: button,
        accessibilityLabel: "Release notes for Browxai \(offer.version)")
}
