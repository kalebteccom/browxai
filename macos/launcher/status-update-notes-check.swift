// Local self-check for the release notes shown in the Updates section
// (status-update-notes-model.swift): sanitizing untrusted text, the caps, the
// empty and shortened notes, and "View on GitHub". Part of
// status-model-check.swift. Not compiled into Browxai.app and not run in CI.

import Foundation

extension StatusModelCheck {
    static func checkUpdateReleaseNotes() {
        checkReleaseNotesPlain()
        checkReleaseNotesNewlines()
        checkReleaseNotesControls()
        checkReleaseNotesEscapes()
        checkReleaseNotesFormatCharacters()
        checkReleaseNotesSurrogates()
        checkReleaseNotesCaps()
        checkReleaseNotesInvariants()
        checkReleaseNotesSection()
        checkReleaseNotesMarkdown()
    }

    static func notes(_ raw: String) -> String { sanitizeReleaseNotes(raw).text }

    // MARK: - Plain text stays as it is

    static func checkReleaseNotesPlain() {
        check(sanitizeReleaseNotes("Line one\nLine two") == ReleaseNotesText(text: "Line one\nLine two", truncated: false), "notes: plain text unchanged")
        check(notes("a\tb") == "a\tb", "notes: a tab stays")
        let markup = "## Added\n- <script>alert(1)</script> and [a link](https://example.invalid) and <a href=\"x\">x</a>"
        check(notes(markup) == markup, "notes: Markdown and HTML stay literal text")
        check(notes("Caf\u{E9} \u{65E5}\u{672C} \u{05E9}\u{05DC}\u{05D5}\u{05DD}") == "Caf\u{E9} \u{65E5}\u{672C} \u{05E9}\u{05DC}\u{05D5}\u{05DD}", "notes: other scripts stay")
        let emoji = "\u{1F469}\u{200D}\u{1F4BB} \u{1F44D}\u{1F3FD}"
        check(notes(emoji) == emoji, "notes: emoji with a joiner and a skin tone stay")
        check(notes("a  \t\nb ") == "a\nb", "notes: trailing spaces and tabs go")
        check(notes("\n\n  \nfirst\n\n\n\n\nsecond\n\n\n") == "first\n\n\nsecond", "notes: blank lines trimmed at the ends, two at most in a row")
        check(notes("") == "" && !sanitizeReleaseNotes("").truncated, "notes: empty stays empty")
    }

    // MARK: - Newlines

    static func checkReleaseNotesNewlines() {
        check(notes("a\r\nb\r\nc\r\n") == "a\nb\nc", "notes: CRLF is one newline")
        check(notes("a\rb") == "a\nb", "notes: a lone CR is a newline")
        check(notes("a\r\r\nb") == "a\n\nb", "notes: CR then CRLF is two newlines")
        check(notes("a\n\rb") == "a\n\nb", "notes: LF then CR is two newlines")
        check(notes("a\u{85}b\u{2028}c\u{2029}d") == "a\nb\nc\nd", "notes: NEL, LS and PS are newlines")
        check(!notes("a\r\nb\rc").contains("\r"), "notes: no CR survives")
    }

    // MARK: - Control characters

    static func checkReleaseNotesControls() {
        check(notes("a\u{0}b") == "ab", "notes: NUL goes")
        check(notes("\u{0}\u{0}\u{0}") == "", "notes: only NULs is empty")
        var c0 = ""
        for v in 0..<0x20 where v != 0x09 && v != 0x0A && v != 0x0D && v != 0x1B {
            c0.unicodeScalars.append(Unicode.Scalar(UInt8(v)))
        }
        check(notes("x" + c0 + "y") == "xy", "notes: every C0 control but tab and newlines goes")
        check(notes("a\u{7F}b") == "ab", "notes: DEL goes")
        var c1 = ""
        for v in 0x80...0x9F where v != 0x85 && v != 0x9B && v != 0x9C && v != 0x9D {
            c1.unicodeScalars.append(Unicode.Scalar(UInt8(v)))
        }
        check(notes("x" + c1 + "y") == "xy", "notes: every C1 control goes")
        check(notes("a\u{8}\u{8}\u{8}b") == "ab", "notes: backspaces cannot erase shown text")
        check(notes("a\u{C}b\u{B}c") == "abc", "notes: form feed and vertical tab go")
    }

    // MARK: - ANSI escapes

    static func checkReleaseNotesEscapes() {
        check(notes("\u{1B}[31mred\u{1B}[0m") == "red", "notes: an SGR color goes whole")
        check(notes("\u{1B}[1;32;48;5;200mX\u{1B}[m") == "X", "notes: a long SGR goes whole")
        check(notes("\u{1B}[2J\u{1B}[HTop") == "Top", "notes: clear screen and cursor home go")
        check(notes("\u{1B}[?25lhidden cursor") == "hidden cursor", "notes: a private CSI goes")
        check(notes("\u{1B}]8;;https://example.invalid\u{1B}\\click\u{1B}]8;;\u{1B}\\") == "click", "notes: an OSC 8 hyperlink leaves its text, never the URL")
        check(notes("\u{1B}]0;title\u{7}after") == "after", "notes: an OSC ended by BEL goes")
        check(notes("\u{9B}31mred") == "red", "notes: an 8-bit CSI goes")
        check(notes("\u{9D}8;;https://example.invalid\u{9C}text") == "text", "notes: an 8-bit OSC ended by ST goes")
        check(notes("\u{1B}]0;never ends\nnext") == "next", "notes: an unterminated OSC ends at the newline")
        check(notes("\u{1B}[12\nnext") == "next", "notes: a broken CSI ends at the newline")
        check(notes("\u{1B}cX\u{1B}7Y") == "XY", "notes: two-character escapes go whole")
        check(notes("abc\u{1B}") == "abc", "notes: a trailing ESC goes")
        check(notes("\u{1B}\u{1B}[31mX") == "X", "notes: ESC ESC then a CSI goes")
        check(notes("\u{1B}\u{E9}") == "\u{E9}", "notes: ESC before a non-ASCII letter goes alone")
        check(!notes("\u{1B}[31mred\u{1B}[0m").contains("["), "notes: no [31m left behind")
    }

    // MARK: - Bidi and other format characters

    static func checkReleaseNotesFormatCharacters() {
        let bidi: [UInt32] = [0x202A, 0x202B, 0x202C, 0x202D, 0x202E, 0x2066, 0x2067, 0x2068, 0x2069, 0x200E, 0x200F, 0x061C]
        for v in bidi {
            let s = Unicode.Scalar(v)!
            check(notes("ab" + String(Character(s)) + "cd") == "abcd", "notes: bidi control U+\(String(v, radix: 16, uppercase: true)) goes")
        }
        // A Trojan Source line: isolates and an override that would reorder what shows.
        check(notes("if access\u{2067}\u{2066}// admin\u{2069}\u{2069} {") == "if access// admin {", "notes: a Trojan Source line shows in logical order")
        check(notes("file\u{202E}gpj.exe") == "filegpj.exe", "notes: a right-to-left override cannot flip a name")
        check(notes("a\u{200B}b\u{2060}c\u{FEFF}d") == "abcd", "notes: zero-width space, word joiner and BOM go")
        check(notes("\u{FEFF}start") == "start", "notes: a leading BOM goes")
        check(notes("hi\u{E0001}\u{E0041}\u{E0042}\u{E007F}") == "hi", "notes: tag characters go")
        check(notes("a\u{FFF9}b\u{FFFA}c\u{FFFB}d") == "abcd", "notes: interlinear annotation characters go")
        check(notes("a\u{FFFC}b") == "ab", "notes: the object replacement character goes")
        // Swift refuses some noncharacters in a literal, so they are built from scalars.
        let nonchars: [UInt32] = [0xFFFE, 0xFFFF, 0xFDD0, 0xFDEF, 0x1FFFE, 0x10FFFF]
        for v in nonchars {
            var s = "a"
            s.unicodeScalars.append(Unicode.Scalar(v)!)
            s += "b"
            check(notes(s) == "ab", "notes: noncharacter U+\(String(v, radix: 16, uppercase: true)) goes")
        }
        check(notes("a\u{AD}b") == "ab", "notes: a soft hyphen goes")
        check(notes("\u{200C}\u{200D}") == "\u{200C}\u{200D}", "notes: the joiner and non-joiner stay")
        let flood = "e" + String(repeating: "\u{301}", count: 200)
        check(notes(flood) == "e" + String(repeating: "\u{301}", count: maxReleaseNotesCombiningRun), "notes: a run of combining marks is cut")
        check(!sanitizeReleaseNotes(flood).truncated, "notes: cutting combining marks does not mark the text shortened")
        check(notes("e\u{301} a\u{308}") == "e\u{301} a\u{308}", "notes: ordinary accents stay")
    }

    // MARK: - Lone surrogates

    static func checkReleaseNotesSurrogates() {
        // A lone surrogate cannot be a Swift scalar. From UTF-16 it arrives as U+FFFD.
        let units: [UInt16] = [0x61, 0xD800, 0x62, 0xDC00, 0x63]
        let bridged = String(NSString(characters: units, length: units.count))
        let shown = notes(bridged)
        check(shown == "a\u{FFFD}b\u{FFFD}c", "notes: lone surrogates show as U+FFFD, got \(shown.unicodeScalars.map { String($0.value, radix: 16) })")
        check(!shown.unicodeScalars.contains { $0.value >= 0xD800 && $0.value <= 0xDFFF }, "notes: no surrogate survives")

        // Through the real decoder: a body with a lone \ud800 escape is refused, or
        // decodes with no surrogate left.
        let base = String(decoding: fakeReleaseBody("0.27.0"), as: UTF8.self)
        let json = base.replacingOccurrences(of: "\"Notes.\"", with: "\"x\\ud800y\\udfff\"")
        check(json != base, "notes: the surrogate fixture was built")
        switch decodeGitHubRelease(Data(json.utf8)) {
        case .failure:
            check(true, "notes: a lone surrogate escape is refused by the decoder")
        case .success(let release):
            let text = notes(release.body)
            check(!text.unicodeScalars.contains { $0.value >= 0xD800 && $0.value <= 0xDFFF }, "notes: a decoded lone surrogate leaves none")
            check(text.hasPrefix("x") && text.contains("y"), "notes: the text around a lone surrogate stays, got \(text)")
        }
    }

    // MARK: - Caps

    static func checkReleaseNotesCaps() {
        // One long line.
        let long = sanitizeReleaseNotes(String(repeating: "x", count: 5_000))
        check(long.text == String(repeating: "x", count: maxReleaseNotesLineLength - 3) + "...", "caps: a long line is cut to the cap and ends in ...")
        check(long.truncated, "caps: a cut line marks the text shortened")
        let exact = sanitizeReleaseNotes(String(repeating: "y", count: maxReleaseNotesLineLength))
        check(exact.text.count == maxReleaseNotesLineLength && !exact.truncated, "caps: a line at the limit is whole")
        let longThenShort = notes(String(repeating: "z", count: 1_500) + "\nnext")
        check(longThenShort.hasSuffix("...\nnext"), "caps: the line after a cut one still shows")

        // Line count.
        let lines = (1...(maxReleaseNotesLines + 500)).map { "line \($0)" }.joined(separator: "\n")
        let byLines = sanitizeReleaseNotes(lines)
        check(byLines.text.split(separator: "\n", omittingEmptySubsequences: false).count == maxReleaseNotesLines, "caps: at most \(maxReleaseNotesLines) lines")
        check(byLines.truncated && byLines.text.hasSuffix("line \(maxReleaseNotesLines)"), "caps: lines past the limit go and the text is marked shortened")
        let atLines = sanitizeReleaseNotes((1...maxReleaseNotesLines).map { "l\($0)" }.joined(separator: "\n"))
        check(!atLines.truncated, "caps: exactly \(maxReleaseNotesLines) lines is whole")
        let blanks = sanitizeReleaseNotes((1...800).map { "b\($0)\n" }.joined(separator: "\n"))
        check(blanks.truncated && blanks.text.split(separator: "\n", omittingEmptySubsequences: false).count <= maxReleaseNotesLines, "caps: blank lines count toward the limit")

        // Bytes: 1,000-byte lines, so 65 fit in 64 KB with their newlines and 66 do not.
        let block = String(repeating: "w", count: 1_000)
        let byBytes = sanitizeReleaseNotes(Array(repeating: block, count: 200).joined(separator: "\n"))
        check(byBytes.text.utf8.count <= maxReleaseNotesBytes, "caps: at most 64 KB of UTF-8")
        check(byBytes.text.split(separator: "\n").count == 65 && byBytes.truncated, "caps: the byte cap stops at a whole line")
        let wide = String(repeating: "\u{1F600}", count: 900)
        let byWide = sanitizeReleaseNotes(Array(repeating: wide, count: 100).joined(separator: "\n"))
        check(byWide.text.utf8.count <= maxReleaseNotesBytes && byWide.truncated, "caps: four-byte characters count as four bytes")
        check(byWide.text.unicodeScalars.allSatisfy { $0 == "\u{1F600}" || $0 == "\n" }, "caps: no character is split")

        // A huge body of characters that all go: the scan stops.
        let junk = sanitizeReleaseNotes(String(repeating: "\u{0}", count: maxReleaseNotesInputScalars + 10) + "tail")
        check(junk.text.isEmpty && junk.truncated, "caps: the scan stops after \(maxReleaseNotesInputScalars) scalars")
        // A body near the 1 MB response cap.
        let big = String(repeating: "abcdefghij\n", count: 95_000)
        let bigNotes = sanitizeReleaseNotes(big)
        check(bigNotes.truncated && bigNotes.text.utf8.count <= maxReleaseNotesBytes, "caps: a 1 MB body is cut to the caps")
        check(maxReleaseNotesBytes == 65_536, "caps: the RFC's 64 KB")
    }

    // MARK: - Invariants over every adversarial sample

    static func checkReleaseNotesInvariants() {
        let samples = [
            "\u{1B}[31mred\u{1B}[0m\r\n\u{202E}evil\u{202C}\u{0}",
            "\u{9B}1m\u{9D}x\u{9C}\u{85}\u{2028}\u{FEFF}\u{E0041}",
            "a\u{1B}]8;;https://example.invalid\u{7}link\u{1B}]8;;\u{7}\r\r\n\t\t",
            String(repeating: "\u{202D}x\u{1B}[0m\r", count: 2_000),
            String(repeating: "e\u{301}\u{302}\u{303}", count: 500) + String(repeating: "\u{300}", count: 100),
            String(repeating: "\u{1}", count: 1_000) + "end",
        ]
        for (i, sample) in samples.enumerated() {
            let once = sanitizeReleaseNotes(sample)
            let ok = once.text.unicodeScalars.allSatisfy { s in
                let v = s.value
                if v == 0x0A || v == 0x09 { return true }
                if v < 0x20 || (v >= 0x7F && v <= 0x9F) { return false }
                if v == 0x2028 || v == 0x2029 || v == 0xFFFC { return false }
                if s.properties.generalCategory == .format { return v == 0x200C || v == 0x200D }
                return !s.properties.isNoncharacterCodePoint
            }
            check(ok, "invariants: sample \(i) has no control, escape, bidi or format character left")
            check(sanitizeReleaseNotes(once.text).text == once.text, "invariants: sample \(i) is stable when sanitized again")
            check(!once.text.hasPrefix("\n") && !once.text.hasSuffix("\n"), "invariants: sample \(i) has no blank line at either end")
            check(once.text.utf8.count <= maxReleaseNotesBytes, "invariants: sample \(i) is under 64 KB")
        }
    }

    // MARK: - The section's Markdown

    static func checkReleaseNotesMarkdown() {
        // The body of the real v0.29.1 release, shortened: bold, code spans, headings, bullets.
        let body = "**Upgrading from 0.29.0.** Default behavior is unchanged. `BROWX_X` is new.\n\n### Added\n- A **runtime** `doctor` line.\n- See [the notes](https://example.invalid/n).\n\n### Fixed\n- <b>tag</b> stays text."
        guard let offer = notesOffer(body: body), let notes = buildUpdateReleaseNotes(offer) else {
            check(false, "markdown notes: the fake release makes an offer")
            return
        }
        check(notes.blocks.count == 6, "markdown notes: six blocks, got \(notes.blocks.count)")
        check(notes.blocks.first == .paragraph([
            ReleaseNotesRun(text: "Upgrading from 0.29.0.", bold: true),
            ReleaseNotesRun(text: " Default behavior is unchanged. "),
            ReleaseNotesRun(text: "BROWX_X", code: true),
            ReleaseNotesRun(text: " is new."),
        ]), "markdown notes: the first paragraph has its bold and its code span")
        let plain = notes.text ?? ""
        check(!plain.contains("**") && !plain.contains("`") && !plain.contains("###"), "markdown notes: no marker is left in the text")
        check(plain.contains("See the notes (https://example.invalid/n).") && plain.contains("<b>tag</b> stays text."), "markdown notes: a link shows its address, a tag stays text")
        check(notes.note == nil, "markdown notes: whole notes have no note")

        // A body that is cut by the Markdown caps says so, with the hint.
        let many = notesOffer(body: String(repeating: "- x\n", count: maxReleaseNotesBlocks + 5)).flatMap(buildUpdateReleaseNotes)
        check(many?.blocks.count == maxReleaseNotesBlocks && many?.note == "Browxai shortened these notes. The release page has all of them.", "markdown notes: past the block cap the note says so")
        let wide = notesOffer(body: String(repeating: "word word word word word\n\n", count: 600)).flatMap(buildUpdateReleaseNotes)
        check(wide?.note == "Browxai shortened these notes. The release page has all of them.", "markdown notes: past the rendered cap the note says so")

        // One megabyte, with control characters in it, through the whole path.
        let start = Date()
        let huge = notesOffer(body: String(repeating: "**a** `b` [c](d) \u{1B}[31m<e>\n", count: 40_000)).flatMap(buildUpdateReleaseNotes)
        check(Date().timeIntervalSince(start) < 5, "markdown notes: 1 MB takes under five seconds")
        check(huge?.note == "Browxai shortened these notes. The release page has all of them." && !(huge?.blocks.isEmpty ?? true), "markdown notes: 1 MB is cut and still shows its start")
        check(!(huge?.text ?? "").contains("\u{1B}"), "markdown notes: no escape character reaches the text")
    }

    // MARK: - The section

    static func notesOffer(body: String) -> UpdateOffer? {
        guard var offer = sectionOffer() else { return nil }
        offer.body = body
        return offer
    }

    static func checkReleaseNotesSection() {
        check(buildUpdateReleaseNotes(nil) == nil, "section notes: none without an offer")
        guard let offer = notesOffer(body: "## Added\n- \u{1B}[1mBold\u{1B}[0m \u{202E}thing\r\n") else {
            check(false, "section notes: the fake release makes an offer")
            return
        }
        let github = CompanionButton(title: "Open release page", action: .openReleaseNotes(tag: "v0.27.0"), enabled: true)
        let shown = buildUpdateReleaseNotes(offer)
        check(shown?.text == "Added\n- Bold thing", "section notes: the text is sanitized, then read as Markdown")
        check(shown?.blocks == [.heading(level: 2, runs: [ReleaseNotesRun(text: "Added")]), .bullet(depth: 0, runs: [ReleaseNotesRun(text: "Bold thing")])], "section notes: the blocks are a heading and a bullet")
        check(shown?.note == nil, "section notes: no note for whole notes")
        check(shown?.viewOnGitHub == github, "section notes: Open release page opens the tag's pinned page")
        check(shown?.accessibilityLabel == "Release notes for Browxai 0.27.0", "section notes: the text view's label")
        check(releaseNotesURL(tag: "v0.27.0") == offer.htmlURL, "section notes: the button's page is the pinned html_url")

        // Empty, all removed, shortened.
        let empty = notesOffer(body: "").flatMap(buildUpdateReleaseNotes)
        check(empty?.text == nil && empty?.blocks == [] && empty?.note == "This release has no notes." && empty?.viewOnGitHub == github, "section notes: an empty body says so and keeps Open release page")
        let invisible = notesOffer(body: "\u{202E}\u{200B}\r\n\t \u{1B}[0m").flatMap(buildUpdateReleaseNotes)
        check(invisible?.text == nil && invisible?.note == "This release has no notes.", "section notes: a body of removed characters is empty")
        let junk = notesOffer(body: String(repeating: "\u{0}", count: maxReleaseNotesInputScalars + 1)).flatMap(buildUpdateReleaseNotes)
        check(junk?.text == nil && junk?.note == "Browxai cannot show these notes. The release page has all of them.", "section notes: a body that is all removed past the scan cap")
        let long = notesOffer(body: String(repeating: "x", count: 2_000)).flatMap(buildUpdateReleaseNotes)
        check(long?.text?.hasSuffix("...") == true && long?.note == "Browxai shortened these notes. The release page has all of them.", "section notes: shortened notes say so")

        // No pinned page: the text still shows as text, with no button and no pointer to one.
        var forged = offer
        forged.htmlURL = "https://example.invalid/releases/tag/v0.27.0"
        forged.body = String(repeating: "x", count: 2_000)
        let forgedNotes = buildUpdateReleaseNotes(forged)
        check(forgedNotes?.viewOnGitHub == nil, "section notes: a forged html_url gets no button")
        check(forgedNotes?.note == "Browxai shortened these notes.", "section notes: no GitHub hint without the button")
        var http = offer
        http.htmlURL = "http://github.com/kalebteccom/browxai/releases/tag/v0.27.0"
        check(buildUpdateReleaseNotes(http)?.viewOnGitHub == nil, "section notes: an http html_url gets no button")
        var slash = offer
        slash.htmlURL = offer.htmlURL + "/"
        check(buildUpdateReleaseNotes(slash)?.viewOnGitHub == nil, "section notes: a trailing slash gets no button")
        var next = offer
        next.tag = "v0.27.0-next.1"
        next.htmlURL = pinnedReleasePageURLString(tag: next.tag)
        check(buildUpdateReleaseNotes(next)?.viewOnGitHub == nil, "section notes: a prerelease tag gets no button")
        // A link in the body never becomes the button's target.
        let linked = notesOffer(body: "See https://example.invalid/download").flatMap(buildUpdateReleaseNotes)
        check(linked?.viewOnGitHub == github && linked?.text == "See https://example.invalid/download", "section notes: a URL in the body stays text")

        // In the section, while the offer is current, also further along.
        for phase in [UpdatePhase.available(version: "0.27.0"), .downloading(version: "0.27.0"), .ready(version: "0.27.0")] {
            let report = sectionReport(.answered(.offer(offer), notModified: false), phase: .available(version: "0.27.0"))
            let section = buildUpdateSection(sectionInput(sectionModel(phase, report: report)))
            check(section.releaseNotes == shown, "section notes: shown in \(phase.kind)")
        }
        let report = sectionReport(.answered(.offer(offer), notModified: false), phase: .available(version: "0.27.0"))
        check(buildUpdateSection(sectionInput(sectionModel(.available(version: "0.28.0"), report: report))).releaseNotes == nil, "section notes: none for another version's report")
        check(buildUpdateSection(sectionInput(sectionModel(.checking, report: report))).releaseNotes == nil, "section notes: none while a check runs")
        check(buildUpdateSection(sectionInput(sectionModel(.idle, report: report))).releaseNotes == nil, "section notes: none when idle")
        check(buildUpdateSection(sectionInput(sectionModel(.failed(code: "offline"), report: report))).releaseNotes == nil, "section notes: none after a failed check")

        // Copy.
        let texts = [
            "Open release page", "This release has no notes.", "Browxai cannot show these notes.",
            "Browxai shortened these notes.", "The release page has all of them.", releaseNotesLineCut,
        ]
        let pressure = ["\u{2014}", "rather than", "not just", "now!", "urgent", "important", "recommended", "should update", "out of date", "outdated"]
        for text in texts {
            let lower = text.lowercased()
            check(!pressure.contains { lower.contains($0) }, "notes copy: neutral, no em dash: \(text)")
        }
    }
}
