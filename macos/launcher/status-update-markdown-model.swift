// Pure model that turns release notes written in Markdown into a few plain
// blocks the Updates section can draw (RFC 0022 section 4.3, threat T13). No
// AppKit, no AttributedString, no HTML. status-update-section.swift maps each
// block to fonts and indents; nothing here decides how anything looks.
//
// The input is untrusted text. It has already been through
// `sanitizeReleaseNotes` when it comes from a Release, and this parser still
// holds its own caps, so any string is safe to hand it.
//
// What is read:
// - Blocks: `#` to `######` headings (all deeper than level 3 draw as level 3),
//   paragraphs (a line break in the source stays one), `-`, `*` and `+` bullets
//   with up to three levels of indent, `1.` and `1)` numbered items, `>` quotes,
//   fenced code (``` or ~~~) and a rule of `---`, `***` or `___`.
// - Inline: `**bold**` and `__bold__`, `*italic*` and `_italic_`, and `code`
//   spans (any run of backticks closed by a run of the same length). Bold and
//   italic nest once, and code spans inside either stay code.
// - Links, images and URLs are never links. `[label](https://x)` reads as
//   `label (https://x)` and `![alt](https://x)` as `alt (https://x)`, plain text
//   in both. A backslash before ASCII punctuation drops the backslash.
//
// What is not read, and so stays as the literal text it was written as: HTML
// tags and entities, tables, setext headings, reference links, footnotes and
// task boxes. A marker that never closes (`**bold`, a lone backtick) stays as
// the characters it is.
//
// Caps: at most `maxReleaseNotesMarkdownInputScalars` scalars are read, a line is
// cut at `maxReleaseNotesMarkdownLineScalars`, and the blocks hold at most
// `maxReleaseNotesRenderedScalars` characters in at most
// `maxReleaseNotesBlocks` blocks. Past any of them the document is marked
// truncated and the section says so in a plain line. Every scan is a single
// pass over a line, with a closer search bounded by that line's length.

import Foundation

let maxReleaseNotesMarkdownInputScalars = 70_000
let maxReleaseNotesMarkdownLineScalars = 1_000
let maxReleaseNotesRenderedScalars = 8_000
let maxReleaseNotesBlocks = 200
let maxReleaseNotesBulletDepth = 3

/// A stretch of text with one style. Never holds a link.
struct ReleaseNotesRun: Equatable {
    var text: String
    var bold = false
    var italic = false
    var code = false
}

enum ReleaseNotesBlock: Equatable {
    /// `level` is 1 to 3.
    case heading(level: Int, runs: [ReleaseNotesRun])
    case paragraph([ReleaseNotesRun])
    /// `depth` is 0 to `maxReleaseNotesBulletDepth`.
    case bullet(depth: Int, runs: [ReleaseNotesRun])
    case numbered(number: Int, depth: Int, runs: [ReleaseNotesRun])
    case quote([ReleaseNotesRun])
    /// Lines of a fenced block, shown as they were written.
    case code(lines: [String])
    case rule
}

struct ReleaseNotesDocument: Equatable {
    var blocks: [ReleaseNotesBlock]
    /// A cap cut something off.
    var truncated: Bool

    var isEmpty: Bool { blocks.isEmpty }
}

// MARK: - Inline

private func isPunctuation(_ s: Unicode.Scalar) -> Bool {
    let v = s.value
    return (v >= 0x21 && v <= 0x2F) || (v >= 0x3A && v <= 0x40) || (v >= 0x5B && v <= 0x60) || (v >= 0x7B && v <= 0x7E)
}

private func isSpace(_ s: Unicode.Scalar) -> Bool {
    s == " " || s == "\t" || s == "\n"
}

private func isWordScalar(_ s: Unicode.Scalar) -> Bool {
    s.properties.isAlphabetic || (s.value >= 0x30 && s.value <= 0x39) || s == "_"
}

/// The index just past a closing run of exactly `length` copies of `mark` at or
/// after `from`, or nil. A longer run of `mark` never closes a shorter opener.
private func findClosingRun(_ line: [Unicode.Scalar], mark: Unicode.Scalar, length: Int, from: Int) -> Int? {
    var i = from
    while i < line.count {
        if line[i] == mark {
            var j = i
            while j < line.count && line[j] == mark { j += 1 }
            if j - i == length { return i }
            i = j
        } else {
            i += 1
        }
    }
    return nil
}

private struct InlineBuilder {
    var runs: [ReleaseNotesRun] = []
    var pending = String.UnicodeScalarView()
    let bold: Bool
    let italic: Bool

    init(bold: Bool, italic: Bool) {
        self.bold = bold
        self.italic = italic
    }

    mutating func add(_ s: Unicode.Scalar) { pending.append(s) }

    mutating func add(_ text: String) { pending.append(contentsOf: text.unicodeScalars) }

    mutating func flush() {
        guard !pending.isEmpty else { return }
        runs.append(ReleaseNotesRun(text: String(pending), bold: bold, italic: italic, code: false))
        pending = String.UnicodeScalarView()
    }

    mutating func addCode(_ text: String) {
        flush()
        runs.append(ReleaseNotesRun(text: text, bold: bold, italic: italic, code: true))
    }

    mutating func addRuns(_ inner: [ReleaseNotesRun]) {
        flush()
        runs.append(contentsOf: inner)
    }

    mutating func finish() -> [ReleaseNotesRun] {
        flush()
        return runs
    }
}

/// `[label](url)` or `![alt](url)` starting at `start` (the `[`): the label, the
/// url and the index past the `)`. The url has no space and no control
/// character, and the label holds no `]`.
private func readLink(_ line: [Unicode.Scalar], at start: Int) -> (label: String, url: String, end: Int)? {
    var i = start + 1
    var label = String.UnicodeScalarView()
    while i < line.count, line[i] != "]" {
        if line[i] == "[" { return nil }
        label.append(line[i])
        i += 1
    }
    guard i + 1 < line.count, line[i] == "]", line[i + 1] == "(" else { return nil }
    i += 2
    var url = String.UnicodeScalarView()
    while i < line.count, line[i] != ")" {
        if isSpace(line[i]) || line[i].value < 0x20 { return nil }
        url.append(line[i])
        i += 1
    }
    guard i < line.count, line[i] == ")" else { return nil }
    return (String(label), String(url), i + 1)
}

private func parseInline(_ line: [Unicode.Scalar], bold: Bool, italic: Bool) -> [ReleaseNotesRun] {
    var out = InlineBuilder(bold: bold, italic: italic)
    var i = 0
    while i < line.count {
        let c = line[i]
        // Backslash escape of ASCII punctuation.
        if c == "\\", i + 1 < line.count, isPunctuation(line[i + 1]) {
            out.add(line[i + 1])
            i += 2
            continue
        }
        // Code span.
        if c == "`" {
            var j = i
            while j < line.count && line[j] == "`" { j += 1 }
            let length = j - i
            if let close = findClosingRun(line, mark: "`", length: length, from: j) {
                var inner = String(String.UnicodeScalarView(line[j..<close]))
                if inner.count >= 2, inner.hasPrefix(" "), inner.hasSuffix(" "), inner.contains(where: { $0 != " " }) {
                    inner = String(inner.dropFirst().dropLast())
                }
                out.addCode(inner)
                i = close + length
            } else {
                for _ in 0..<length { out.add("`") }
                i = j
            }
            continue
        }
        // Image or link: shown as its text and its address, never as a link.
        if c == "[" || (c == "!" && i + 1 < line.count && line[i + 1] == "[") {
            let open = c == "!" ? i + 1 : i
            if let link = readLink(line, at: open) {
                if link.label.isEmpty || link.label == link.url {
                    out.add(link.url)
                } else {
                    out.add(link.label)
                    out.add(" (")
                    out.add(link.url)
                    out.add(")")
                }
                i = link.end
                continue
            }
        }
        // Bold, then italic. Each opens only before a non-space and closes only
        // after one. A style that is already on is plain text inside itself.
        if c == "*" || c == "_" {
            var j = i
            while j < line.count && line[j] == c { j += 1 }
            let run = j - i
            let before: Unicode.Scalar? = i > 0 ? line[i - 1] : nil
            let canOpen = j < line.count && !isSpace(line[j])
            // An underscore inside a word (snake_case) is text.
            let intraword = c == "_" && before.map(isWordScalar) == true
            if run >= 3, !bold, !italic, canOpen, !intraword,
                let close = findEmphasisClose(line, mark: c, length: 3, from: i + 3)
            {
                out.addRuns(parseInline(Array(line[(i + 3)..<close]), bold: true, italic: true))
                i = close + 3
                continue
            }
            if run == 2, !bold, canOpen, !intraword,
                let close = findEmphasisClose(line, mark: c, length: 2, from: i + 2)
            {
                out.addRuns(parseInline(Array(line[(i + 2)..<close]), bold: true, italic: italic))
                i = close + 2
                continue
            }
            if run == 1, !italic, canOpen, !intraword,
                let close = findEmphasisClose(line, mark: c, length: 1, from: i + 1)
            {
                out.addRuns(parseInline(Array(line[(i + 1)..<close]), bold: bold, italic: true))
                i = close + 1
                continue
            }
            // Not an opener that closes: the marks stay as written.
            for _ in 0..<run { out.add(c) }
            i = j
            continue
        }
        out.add(c)
        i += 1
    }
    return out.finish()
}

/// The start of a closing run of `length` copies of `mark`, outside any code
/// span, after a non-space, and not part of a longer run. Nil when there is none.
private func findEmphasisClose(_ line: [Unicode.Scalar], mark: Unicode.Scalar, length: Int, from: Int) -> Int? {
    var i = from
    while i < line.count {
        let c = line[i]
        if c == "\\", i + 1 < line.count {
            i += 2
            continue
        }
        if c == "`" {
            var j = i
            while j < line.count && line[j] == "`" { j += 1 }
            if let close = findClosingRun(line, mark: "`", length: j - i, from: j) {
                i = close + (j - i)
            } else {
                i = j
            }
            continue
        }
        if c == mark {
            var j = i
            while j < line.count && line[j] == mark { j += 1 }
            if j - i == length, i > from, !isSpace(line[i - 1]) {
                // An underscore that runs into a word does not close.
                if mark == "_", j < line.count, isWordScalar(line[j]) {
                    i = j
                    continue
                }
                return i
            }
            i = j
            continue
        }
        i += 1
    }
    return nil
}

/// The runs of one line of text.
func parseReleaseNotesInline(_ text: String) -> [ReleaseNotesRun] {
    parseInline(Array(text.unicodeScalars.prefix(maxReleaseNotesMarkdownLineScalars)), bold: false, italic: false)
}

// MARK: - Blocks

private struct LineView {
    /// Leading spaces, a tab counting as four.
    let indent: Int
    let body: [Unicode.Scalar]
}

private func splitLeading(_ line: [Unicode.Scalar]) -> LineView {
    var indent = 0
    var i = 0
    while i < line.count, line[i] == " " || line[i] == "\t" {
        indent += line[i] == "\t" ? 4 : 1
        i += 1
    }
    return LineView(indent: indent, body: Array(line[i...]))
}

private func trimmedTrailing(_ s: [Unicode.Scalar]) -> [Unicode.Scalar] {
    var end = s.count
    while end > 0, s[end - 1] == " " || s[end - 1] == "\t" { end -= 1 }
    return Array(s[..<end])
}

private func isFence(_ body: [Unicode.Scalar]) -> Bool {
    guard let first = body.first, first == "`" || first == "~" else { return false }
    var n = 0
    while n < body.count && body[n] == first { n += 1 }
    // The text after a backtick fence holds no backtick, so "```x``` y" is a line of text.
    if first == "`", body[n...].contains("`") { return false }
    return n >= 3
}

private func isRule(_ body: [Unicode.Scalar]) -> Bool {
    guard let first = body.first, first == "-" || first == "*" || first == "_" else { return false }
    var marks = 0
    for s in body {
        if s == first { marks += 1 } else if s != " " && s != "\t" { return false }
    }
    return marks >= 3
}

/// 1 to 6 for `# text`, with the text and the level, or nil.
private func readHeading(_ body: [Unicode.Scalar]) -> (level: Int, text: [Unicode.Scalar])? {
    var n = 0
    while n < body.count && body[n] == "#" { n += 1 }
    guard n >= 1, n <= 6, n < body.count, body[n] == " " || body[n] == "\t" else { return nil }
    var text = trimmedTrailing(Array(body[(n + 1)...]))
    // A closing run of `#` is not part of the heading: `## Title ##`.
    var end = text.count
    while end > 0, text[end - 1] == "#" { end -= 1 }
    if end < text.count, end == 0 || text[end - 1] == " " { text = trimmedTrailing(Array(text[..<end])) }
    return (min(n, 3), text)
}

private func readBullet(_ view: LineView) -> (depth: Int, text: [Unicode.Scalar])? {
    guard let first = view.body.first, first == "-" || first == "*" || first == "+",
        view.body.count >= 2, view.body[1] == " " || view.body[1] == "\t"
    else { return nil }
    return (min(view.indent / 2, maxReleaseNotesBulletDepth), Array(view.body[2...]))
}

private func readNumbered(_ view: LineView) -> (number: Int, depth: Int, text: [Unicode.Scalar])? {
    var n = 0
    while n < view.body.count, n < 9, view.body[n].value >= 0x30, view.body[n].value <= 0x39 { n += 1 }
    guard n >= 1, n + 1 < view.body.count, view.body[n] == "." || view.body[n] == ")",
        view.body[n + 1] == " " || view.body[n + 1] == "\t"
    else { return nil }
    let number = Int(String(String.UnicodeScalarView(view.body[..<n]))) ?? 1
    return (number, min(view.indent / 2, maxReleaseNotesBulletDepth), Array(view.body[(n + 2)...]))
}

private func runsLength(_ runs: [ReleaseNotesRun]) -> Int {
    runs.reduce(0) { $0 + $1.text.unicodeScalars.count }
}

/// `runs` cut to at most `budget` scalars.
private func limitRuns(_ runs: [ReleaseNotesRun], to budget: Int) -> [ReleaseNotesRun] {
    var left = budget
    var out: [ReleaseNotesRun] = []
    for run in runs {
        if left <= 0 { break }
        let length = run.text.unicodeScalars.count
        if length <= left {
            out.append(run)
            left -= length
        } else {
            var cut = run
            cut.text = String(String.UnicodeScalarView(run.text.unicodeScalars.prefix(left)))
            out.append(cut)
            left = 0
        }
    }
    return out
}

private struct BlockCollector {
    var blocks: [ReleaseNotesBlock] = []
    var used = 0
    var truncated = false
    /// Source lines of the open paragraph, each already read into runs.
    var paragraph: [[ReleaseNotesRun]] = []
    var inFence = false
    var fenceMark: Unicode.Scalar = "`"
    var fenceLines: [String] = []
    var full: Bool { truncated }

    /// Adds `block` when it fits. A block that overflows is cut to the room left
    /// when it has runs, and ends the document either way.
    mutating func append(_ block: ReleaseNotesBlock) {
        if truncated { return }
        if blocks.count >= maxReleaseNotesBlocks {
            truncated = true
            return
        }
        let room = maxReleaseNotesRenderedScalars - used
        func cutRuns(_ runs: [ReleaseNotesRun]) -> [ReleaseNotesRun]? {
            let length = runsLength(runs)
            if length <= room { used += length; return runs }
            truncated = true
            let cut = limitRuns(runs, to: room)
            used += runsLength(cut)
            return cut.isEmpty ? nil : cut
        }
        switch block {
        case .heading(let level, let runs):
            if let r = cutRuns(runs) { blocks.append(.heading(level: level, runs: r)) }
        case .paragraph(let runs):
            if let r = cutRuns(runs) { blocks.append(.paragraph(r)) }
        case .bullet(let depth, let runs):
            if let r = cutRuns(runs) { blocks.append(.bullet(depth: depth, runs: r)) }
        case .numbered(let number, let depth, let runs):
            if let r = cutRuns(runs) { blocks.append(.numbered(number: number, depth: depth, runs: r)) }
        case .quote(let runs):
            if let r = cutRuns(runs) { blocks.append(.quote(r)) }
        case .code(let lines):
            var kept: [String] = []
            for line in lines {
                let length = line.unicodeScalars.count + 1
                if used + length > maxReleaseNotesRenderedScalars {
                    truncated = true
                    break
                }
                used += length
                kept.append(line)
            }
            if !kept.isEmpty { blocks.append(.code(lines: kept)) }
        case .rule:
            blocks.append(.rule)
        }
    }

    mutating func closeParagraph() {
        guard !paragraph.isEmpty else { return }
        var runs: [ReleaseNotesRun] = []
        for (index, line) in paragraph.enumerated() {
            if index > 0 { runs.append(ReleaseNotesRun(text: "\n")) }
            runs.append(contentsOf: line)
        }
        paragraph = []
        append(.paragraph(mergeRuns(runs)))
    }

    mutating func closeFence() {
        append(.code(lines: fenceLines))
        fenceLines = []
        inFence = false
    }
}

/// Neighbouring runs with the same style become one.
private func mergeRuns(_ runs: [ReleaseNotesRun]) -> [ReleaseNotesRun] {
    var out: [ReleaseNotesRun] = []
    for run in runs {
        if var last = out.last, last.bold == run.bold, last.italic == run.italic, last.code == run.code {
            last.text += run.text
            out[out.count - 1] = last
        } else {
            out.append(run)
        }
    }
    return out
}

/// The lines of `text` within the read cap and the line cap, and whether either cut something.
private func lines(of text: String) -> (lines: [[Unicode.Scalar]], cut: Bool) {
    var out: [[Unicode.Scalar]] = []
    var current: [Unicode.Scalar] = []
    var read = 0
    var cut = false
    for s in text.unicodeScalars {
        if read >= maxReleaseNotesMarkdownInputScalars {
            cut = true
            break
        }
        read += 1
        if s == "\n" {
            out.append(current)
            current = []
        } else if s == "\r" {
            continue
        } else if current.count < maxReleaseNotesMarkdownLineScalars {
            current.append(s)
        } else {
            cut = true
        }
    }
    out.append(current)
    return (out, cut)
}

/// The blocks of `text`. Any string is accepted; the caps in the file header
/// bound the work and the result.
func parseReleaseNotesMarkdown(_ text: String) -> ReleaseNotesDocument {
    var state = BlockCollector()
    let source = lines(of: text)
    for raw in source.lines {
        if state.full { break }
        let view = splitLeading(trimmedTrailing(raw))
        if state.inFence {
            if view.indent < 4, isFence(view.body), view.body.first == state.fenceMark,
                view.body.allSatisfy({ $0 == state.fenceMark || $0 == " " })
            {
                state.closeFence()
            } else {
                state.fenceLines.append(String(String.UnicodeScalarView(raw)))
            }
            continue
        }
        if view.body.isEmpty {
            state.closeParagraph()
            continue
        }
        if view.indent < 4, isFence(view.body) {
            state.closeParagraph()
            state.inFence = true
            state.fenceMark = view.body[0]
            continue
        }
        if view.indent < 4, let heading = readHeading(view.body) {
            state.closeParagraph()
            state.append(.heading(level: heading.level, runs: mergeRuns(parseInline(heading.text, bold: false, italic: false))))
            continue
        }
        if view.indent < 4, isRule(view.body) {
            state.closeParagraph()
            state.append(.rule)
            continue
        }
        if let bullet = readBullet(view) {
            state.closeParagraph()
            state.append(.bullet(depth: bullet.depth, runs: mergeRuns(parseInline(bullet.text, bold: false, italic: false))))
            continue
        }
        if let item = readNumbered(view) {
            state.closeParagraph()
            state.append(.numbered(
                number: item.number, depth: item.depth, runs: mergeRuns(parseInline(item.text, bold: false, italic: false))))
            continue
        }
        if view.indent < 4, view.body.first == ">" {
            state.closeParagraph()
            var rest = Array(view.body.dropFirst())
            if rest.first == " " { rest.removeFirst() }
            state.append(.quote(mergeRuns(parseInline(rest, bold: false, italic: false))))
            continue
        }
        // An indented line under a list item continues that item.
        if view.indent >= 2, state.paragraph.isEmpty, let last = state.blocks.last {
            let extra = mergeRuns([ReleaseNotesRun(text: " ")] + parseInline(view.body, bold: false, italic: false))
            switch last {
            case .bullet(let depth, let runs):
                state.blocks.removeLast()
                state.used -= runsLength(runs)
                state.append(.bullet(depth: depth, runs: mergeRuns(runs + extra)))
                continue
            case .numbered(let number, let depth, let runs):
                state.blocks.removeLast()
                state.used -= runsLength(runs)
                state.append(.numbered(number: number, depth: depth, runs: mergeRuns(runs + extra)))
                continue
            default:
                break
            }
        }
        state.paragraph.append(parseInline(view.body, bold: false, italic: false))
    }
    if state.inFence { state.closeFence() }
    state.closeParagraph()
    if source.cut { state.truncated = true }
    return ReleaseNotesDocument(blocks: state.blocks, truncated: state.truncated)
}

// MARK: - Plain reading

/// The blocks as plain text, one block per line group, for a check or a
/// VoiceOver label. Bullets read `- text`, numbered items `1. text`.
func releaseNotesPlainText(_ document: ReleaseNotesDocument) -> String {
    func join(_ runs: [ReleaseNotesRun]) -> String { runs.map { $0.text }.joined() }
    var out: [String] = []
    for block in document.blocks {
        switch block {
        case .heading(_, let runs), .paragraph(let runs): out.append(join(runs))
        case .bullet(let depth, let runs): out.append(String(repeating: "  ", count: depth) + "- " + join(runs))
        case .numbered(let n, let depth, let runs): out.append(String(repeating: "  ", count: depth) + "\(n). " + join(runs))
        case .quote(let runs): out.append("> " + join(runs))
        case .code(let lines): out.append(lines.joined(separator: "\n"))
        case .rule: out.append("---")
        }
    }
    return out.joined(separator: "\n")
}
