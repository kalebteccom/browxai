// Local self-check for the release notes Markdown reader
// (status-update-markdown-model.swift): headings, lists, bold, code spans,
// links that stay plain text, HTML that stays literal, markers that never
// close, and the caps on a 1 MB input. Part of status-model-check.swift. Not
// compiled into Browxai.app and not run in CI.

import Foundation

extension StatusModelCheck {
    static func checkUpdateMarkdown() {
        checkMarkdownBlocks()
        checkMarkdownInline()
        checkMarkdownLinks()
        checkMarkdownLiteral()
        checkMarkdownUnterminated()
        checkMarkdownCaps()
    }

    static func md(_ text: String) -> ReleaseNotesDocument { parseReleaseNotesMarkdown(text) }

    static func plainRuns(_ text: String) -> [ReleaseNotesRun] { [ReleaseNotesRun(text: text)] }

    /// Every run of every block, for the rules that hold for all of them.
    static func allRuns(_ doc: ReleaseNotesDocument) -> [ReleaseNotesRun] {
        var out: [ReleaseNotesRun] = []
        for block in doc.blocks {
            switch block {
            case .heading(_, let runs), .paragraph(let runs), .bullet(_, let runs), .numbered(_, _, let runs), .quote(let runs):
                out.append(contentsOf: runs)
            case .code(let lines):
                out.append(contentsOf: lines.map { ReleaseNotesRun(text: $0) })
            case .rule:
                break
            }
        }
        return out
    }

    // MARK: - Blocks

    static func checkMarkdownBlocks() {
        check(md("") == ReleaseNotesDocument(blocks: [], truncated: false), "markdown: an empty string is an empty document")
        check(md("\n\n   \n").isEmpty, "markdown: only blank lines is an empty document")
        check(md("Plain words.").blocks == [.paragraph(plainRuns("Plain words."))], "markdown: plain text is a paragraph")

        let headings = md("# One\n## Two\n### Three\n#### Four\n###### Six\n####### Seven\n#NoSpace")
        check(
            headings.blocks == [
                .heading(level: 1, runs: plainRuns("One")), .heading(level: 2, runs: plainRuns("Two")),
                .heading(level: 3, runs: plainRuns("Three")), .heading(level: 3, runs: plainRuns("Four")),
                .heading(level: 3, runs: plainRuns("Six")),
                .paragraph(plainRuns("####### Seven\n#NoSpace")),
            ], "markdown: headings run to six and draw at three, seven hashes and no space are text")
        check(md("## Added ##").blocks == [.heading(level: 2, runs: plainRuns("Added"))], "markdown: a closing run of hashes is dropped")
        check(md("### Added").blocks == [.heading(level: 3, runs: plainRuns("Added"))], "markdown: the changelog heading")

        let list = md("- a\n* b\n+ c\n  - nested\n    - deeper\n1. one\n2) two\n10. ten")
        check(
            list.blocks == [
                .bullet(depth: 0, runs: plainRuns("a")), .bullet(depth: 0, runs: plainRuns("b")),
                .bullet(depth: 0, runs: plainRuns("c")), .bullet(depth: 1, runs: plainRuns("nested")),
                .bullet(depth: 2, runs: plainRuns("deeper")),
                .numbered(number: 1, depth: 0, runs: plainRuns("one")), .numbered(number: 2, depth: 0, runs: plainRuns("two")),
                .numbered(number: 10, depth: 0, runs: plainRuns("ten")),
            ], "markdown: bullets with three markers, nesting and numbered items")
        check(md("          - far").blocks == [.bullet(depth: 3, runs: plainRuns("far"))], "markdown: nesting stops at three levels")
        check(md("-not a bullet").blocks == [.paragraph(plainRuns("-not a bullet"))], "markdown: a dash without a space is text")
        check(md("**Bold** line\n* real bullet").blocks.count == 2, "markdown: a bold start is not a bullet")

        check(md("a\nb\n\nc").blocks == [.paragraph(plainRuns("a\nb")), .paragraph(plainRuns("c"))], "markdown: a line break stays, a blank line splits")
        check(md("- item\n  continues").blocks == [.bullet(depth: 0, runs: plainRuns("item continues"))], "markdown: an indented line continues its item")
        check(md("> quoted\n> more").blocks == [.quote(plainRuns("quoted")), .quote(plainRuns("more"))], "markdown: quotes")
        check(md("one\n---\ntwo").blocks == [.paragraph(plainRuns("one")), .rule, .paragraph(plainRuns("two"))], "markdown: a rule splits")
        check(md("* * *").blocks == [.rule], "markdown: a spaced rule is a rule, not a bullet")
        check(md("a\r\nb\rc").blocks == [.paragraph(plainRuns("a\nbc"))], "markdown: CR is dropped, LF splits")

        let fenced = md("Before\n```swift\nlet a = **1**\n  indented\n```\nAfter")
        check(
            fenced.blocks == [.paragraph(plainRuns("Before")), .code(lines: ["let a = **1**", "  indented"]), .paragraph(plainRuns("After"))],
            "markdown: a fenced block keeps its lines literal")
        check(md("```\nnever closed\n# not a heading").blocks == [.code(lines: ["never closed", "# not a heading"])], "markdown: an unclosed fence runs to the end")
        check(md("~~~\nx\n~~~").blocks == [.code(lines: ["x"])], "markdown: a tilde fence")
        check(md("```x``` after").blocks == [.paragraph([ReleaseNotesRun(text: "x", code: true), ReleaseNotesRun(text: " after")])], "markdown: a fence mark with backticks after it is an inline span")

        let real = md("**Upgrading from 0.29.0.** Default behavior is unchanged.\n\n### Added\n- `browxai doctor` now lists the **runtime**.\n\n### Fixed\n- The Updates pane shows notes.")
        check(real.blocks.count == 5, "markdown: a release body reads as five blocks")
        check(releaseNotesPlainText(real) == "Upgrading from 0.29.0. Default behavior is unchanged.\nAdded\n- browxai doctor now lists the runtime.\nFixed\n- The Updates pane shows notes.", "markdown: the plain reading drops the markers")
    }

    // MARK: - Inline

    static func checkMarkdownInline() {
        func runs(_ text: String) -> [ReleaseNotesRun] { parseReleaseNotesInline(text) }
        check(runs("a **b** c") == [ReleaseNotesRun(text: "a "), ReleaseNotesRun(text: "b", bold: true), ReleaseNotesRun(text: " c")], "inline: bold")
        check(runs("a __b__ c") == [ReleaseNotesRun(text: "a "), ReleaseNotesRun(text: "b", bold: true), ReleaseNotesRun(text: " c")], "inline: bold with underscores")
        check(runs("a *b* c") == [ReleaseNotesRun(text: "a "), ReleaseNotesRun(text: "b", italic: true), ReleaseNotesRun(text: " c")], "inline: italic")
        check(runs("a _b_ c") == [ReleaseNotesRun(text: "a "), ReleaseNotesRun(text: "b", italic: true), ReleaseNotesRun(text: " c")], "inline: italic with underscores")
        check(runs("***both***") == [ReleaseNotesRun(text: "both", bold: true, italic: true)], "inline: bold and italic")
        check(runs("**a *b* c**") == [
            ReleaseNotesRun(text: "a ", bold: true), ReleaseNotesRun(text: "b", bold: true, italic: true), ReleaseNotesRun(text: " c", bold: true),
        ], "inline: italic inside bold")
        check(runs("use `x` now") == [ReleaseNotesRun(text: "use "), ReleaseNotesRun(text: "x", code: true), ReleaseNotesRun(text: " now")], "inline: a code span")
        check(runs("`` a`b ``") == [ReleaseNotesRun(text: "a`b", code: true)], "inline: a double-backtick span holds a backtick")
        check(runs("`**not bold**`") == [ReleaseNotesRun(text: "**not bold**", code: true)], "inline: code holds markers literally")
        check(runs("**`code` in bold**") == [
            ReleaseNotesRun(text: "code", bold: true, code: true), ReleaseNotesRun(text: " in bold", bold: true),
        ], "inline: a code span inside bold")
        check(runs("snake_case_name and file_name.txt") == [ReleaseNotesRun(text: "snake_case_name and file_name.txt")], "inline: underscores inside words are text")
        check(runs("2 * 3 * 4") == [ReleaseNotesRun(text: "2 * 3 * 4")], "inline: spaced stars are text")
        check(runs("a \\*b\\* c") == [ReleaseNotesRun(text: "a *b* c")], "inline: an escaped star is a star")
        check(runs("path\\to") == [ReleaseNotesRun(text: "path\\to")], "inline: a backslash before a letter stays")
        check(runs("") == [], "inline: empty is no runs")
    }

    // MARK: - Links stay inert

    static func checkMarkdownLinks() {
        func text(_ source: String) -> String { allRuns(md(source)).map { $0.text }.joined() }
        check(text("See [the notes](https://example.invalid/notes) now.") == "See the notes (https://example.invalid/notes) now.", "links: a link is its text and its address")
        check(text("[https://example.invalid](https://example.invalid)") == "https://example.invalid", "links: a link whose text is its address shows it once")
        check(text("[](https://example.invalid)") == "https://example.invalid", "links: an empty label shows the address")
        check(text("![logo](https://example.invalid/a.png)") == "logo (https://example.invalid/a.png)", "links: an image is its text and its address")
        check(text("[x](javascript:alert(1))") == "x (javascript:alert(1))", "links: a javascript address is only text")
        check(text("[x](file:///etc/passwd)") == "x (file:///etc/passwd)", "links: a file address is only text")
        check(text("Visit https://example.invalid/plain today") == "Visit https://example.invalid/plain today", "links: a bare address stays text")
        check(text("<https://example.invalid>") == "<https://example.invalid>", "links: an autolink stays as written")
        check(text("[a **b**](https://x.invalid)") == "a **b** (https://x.invalid)", "links: the label is not styled")
        check(text("[no close](https://x.invalid") == "[no close](https://x.invalid", "links: an open address stays text")
        check(text("[a](b c)") == "[a](b c)", "links: an address with a space stays text")
        check(text("[a [b]](https://x.invalid)") == "[a [b]](https://x.invalid)", "links: nested brackets stay text")
        // The type has no link field: nothing built here can carry one into the view.
        let mirror = Mirror(reflecting: ReleaseNotesRun(text: "x"))
        check(mirror.children.map { $0.label ?? "" } == ["text", "bold", "italic", "code"], "links: a run has a style and a text, no link")
    }

    // MARK: - HTML and other syntax stay literal

    static func checkMarkdownLiteral() {
        func text(_ source: String) -> String { releaseNotesPlainText(md(source)) }
        check(text("<script>alert(1)</script>") == "<script>alert(1)</script>", "literal: a script tag is text")
        check(text("<b>bold</b> and <img src=x onerror=alert(1)>") == "<b>bold</b> and <img src=x onerror=alert(1)>", "literal: tags are text")
        check(text("<a href=\"https://x.invalid\">link</a>") == "<a href=\"https://x.invalid\">link</a>", "literal: an anchor tag is text")
        check(text("&amp; &lt;b&gt; &#x41;") == "&amp; &lt;b&gt; &#x41;", "literal: entities are text")
        check(text("<!-- comment -->") == "<!-- comment -->", "literal: a comment is text")
        check(text("| a | b |\n|---|---|\n| 1 | 2 |").contains("| a | b |"), "literal: a table keeps its pipes")
        check(text("- [ ] todo\n- [x] done") == "- [ ] todo\n- [x] done", "literal: task boxes stay")
        check(text("[ref]: https://x.invalid") == "[ref]: https://x.invalid", "literal: a reference definition stays")
        check(text("Title\n=====") == "Title\n=====", "literal: a setext underline stays")
        let html = md("<div>\n# heading inside\n</div>")
        check(html.blocks.count == 3, "literal: tags do not hide the lines around them")
        check(!allRuns(md("<b>x</b>")).contains { $0.bold }, "literal: a tag does not make bold")
    }

    // MARK: - Markers that never close

    static func checkMarkdownUnterminated() {
        func text(_ source: String) -> String { allRuns(md(source)).map { $0.text }.joined() }
        func styled(_ source: String) -> Bool { allRuns(md(source)).contains { $0.bold || $0.italic || $0.code } }
        check(text("**never closed") == "**never closed" && !styled("**never closed"), "unterminated: bold")
        check(text("*never closed") == "*never closed" && !styled("*never closed"), "unterminated: italic")
        check(text("`never closed") == "`never closed" && !styled("`never closed"), "unterminated: code")
        check(text("``double `single` mix") == "``double single mix" && allRuns(md("``double `single` mix")).contains { $0.code && $0.text == "single" }, "unterminated: a longer opener than any closer stays text, a later span still reads")
        check(text("**a** and **b") == "a and **b", "unterminated: the closed one is bold, the open one is text")
        check(text("a ** b ** c") == "a ** b ** c" && !styled("a ** b ** c"), "unterminated: spaced marks are text")
        check(text("***x**") == "***x**", "unterminated: a mismatched run is text")
        check(text("**a *b** c*") == "a *b c*", "unterminated: crossed markers keep the unmatched star")
        check(text("_") == "_" && text("*") == "*" && text("**") == "**" && text("`") == "`" && text("[") == "[" && text("![") == "![" && text("\\") == "\\", "unterminated: a lone marker is itself")
        check(text("[a](") == "[a](" && text("[a]") == "[a]" && text("![a](b") == "![a](b", "unterminated: partial links are text")
        check(styled("a **b** c") && styled("a `b` c"), "unterminated: the styled control cases do style")
    }

    // MARK: - Caps

    static func checkMarkdownCaps() {
        func timed(_ name: String, _ body: () -> ReleaseNotesDocument) -> ReleaseNotesDocument {
            let start = Date()
            let doc = body()
            let seconds = Date().timeIntervalSince(start)
            check(seconds < 5, "caps: \(name) finished in \(seconds) s")
            return doc
        }
        func rendered(_ doc: ReleaseNotesDocument) -> Int {
            releaseNotesPlainText(doc).unicodeScalars.count
        }

        // One megabyte of one character on one line.
        let oneLine = timed("1 MB on one line") { md(String(repeating: "a", count: 1_048_576)) }
        check(oneLine.truncated && oneLine.blocks.count == 1, "caps: 1 MB on one line is one cut block")
        check(rendered(oneLine) <= maxReleaseNotesMarkdownLineScalars, "caps: that block holds at most one line's worth")

        // One megabyte of short lines.
        let lines = timed("1 MB of lines") { md(String(repeating: "word word word\n", count: 70_000)) }
        check(lines.truncated, "caps: 1 MB of lines is truncated")
        check(rendered(lines) <= maxReleaseNotesRenderedScalars + maxReleaseNotesRenderedScalars / 4, "caps: the rendered text stays under its cap")

        // One megabyte of bullets: the block count cap.
        let bullets = timed("1 MB of bullets") { md(String(repeating: "- x\n", count: 262_144)) }
        check(bullets.truncated && bullets.blocks.count == maxReleaseNotesBlocks, "caps: bullets stop at the block cap")

        // One megabyte of openers that never close.
        let openers = timed("1 MB of unclosed markers") { md(String(repeating: "**a *b `c [d](e ", count: 65_536)) }
        check(openers.truncated, "caps: 1 MB of unclosed markers is truncated")
        let stars = timed("1 MB of stars") { md(String(repeating: "*", count: 1_048_576)) }
        check(stars.truncated, "caps: 1 MB of stars is truncated")
        let ticks = timed("1 MB of backticks and spaces") { md(String(repeating: "` ``", count: 262_144)) }
        check(ticks.truncated, "caps: 1 MB of backticks is truncated")
        let fence = timed("1 MB inside a fence") { md("```\n" + String(repeating: "code line\n", count: 100_000)) }
        check(fence.truncated, "caps: a huge fence is truncated")
        let hashes = timed("1 MB of hashes") { md(String(repeating: "#", count: 1_048_576)) }
        check(hashes.truncated, "caps: 1 MB of hashes is truncated")
        let nested = timed("deep nesting marks") { md(String(repeating: "**_*", count: 200_000)) }
        check(nested.truncated, "caps: nested emphasis marks are truncated")

        // Small input is not truncated.
        let small = md("# A\n\n- b\n- c\n")
        check(!small.truncated, "caps: a short body is not truncated")
        // The edge: just under the block cap.
        let edge = md(String(repeating: "- x\n", count: maxReleaseNotesBlocks))
        check(!edge.truncated && edge.blocks.count == maxReleaseNotesBlocks, "caps: exactly the block cap is not truncated")
        let over = md(String(repeating: "- x\n", count: maxReleaseNotesBlocks + 1))
        check(over.truncated && over.blocks.count == maxReleaseNotesBlocks, "caps: one past the block cap is truncated")

        // Odd scalars do not crash the reader.
        let odd = md("\u{0}\u{1}\u{FFFD}\u{200B}\u{202E}**\u{1F469}\u{200D}\u{1F4BB}**\n\u{0301}\u{0301}")
        check(!odd.blocks.isEmpty, "caps: control and format scalars are read without a crash")
    }
}
