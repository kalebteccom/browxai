// Local self-check for four pure parts of the desktop helper, part of
// status-model-check.swift. Not compiled into Browxai.app or the helper and not
// run in CI: the human-first idle time with the helper's own events left out
// (macos/desktop-helper/human-idle-model.swift), the mouse buttons a Stop
// lifts (held-mouse-model.swift), resolving an element path in a
// fake tree or by identifier (ax-path-model.swift), and the checked state of a toggle
// (ax-toggle-model.swift), with the tree result's JSON from the helper's own
// encoder (protocol.swift).

import CoreGraphics
import Foundation

/// A fake accessibility tree: each node has a role, a label and listed children.
final class FakeAxNode {
    let role: String
    let label: String?
    var children: [FakeAxNode]
    init(_ role: String, _ label: String? = nil, _ children: [FakeAxNode] = []) {
        self.role = role
        self.label = label
        self.children = children
    }
}

struct FakeAxTree: AxPathTree {
    func listedChildren(of node: FakeAxNode) -> [FakeAxNode] { node.children }
    func role(of node: FakeAxNode) -> String { node.role }
    func label(of node: FakeAxNode) -> String? { node.label }
}

extension StatusModelCheck {
    static func checkDesktopInputModels() {
        checkHumanIdleLedger()
        checkHeldMouseLedger()
        checkElementPathResolution()
        checkIdentifierRoute()
        checkPartlyTypedRefusal()
        checkToggleState()
        checkMouseMoveEvent()
        checkLayoutKeyResolution()
    }

    // MARK: - Buttons lifted on Stop

    static func checkHeldMouseLedger() {
        var ledger = HeldMouseLedger()
        check(ledger.takeForStop().isEmpty, "held mouse: a Stop with nothing pressed lifts nothing")
        check(!ledger.wasReleasedOnStop("left"), "held mouse: a button never pressed was not lifted")

        ledger.pressed("left", x: 10, y: 20, connection: 1)
        ledger.released("left")
        check(ledger.takeForStop().isEmpty, "held mouse: a finished click leaves nothing to lift")

        ledger.pressed("left", x: 10, y: 20, connection: 1)
        ledger.pressed("right", x: 30, y: 40, connection: 2)
        check(ledger.takeForStop() == [
            HeldMouseButton(button: "left", x: 10, y: 20, connection: 1),
            HeldMouseButton(button: "right", x: 30, y: 40, connection: 2),
        ],
              "held mouse: a Stop lifts each held button")
        check(ledger.takeForStop().isEmpty, "held mouse: a second Stop lifts nothing more")
        check(ledger.wasReleasedOnStop("left") && ledger.wasReleasedOnStop("right") && !ledger.wasReleasedOnStop("middle"),
              "held mouse: only the lifted buttons accept a late up")
    }

    // MARK: - Moves with a button held

    static func checkMouseMoveEvent() {
        check(mouseMoveEvent(held: nil).type == .mouseMoved, "mouse drag: no button held is a plain move")
        for (button, type) in [("left", CGEventType.leftMouseDragged), ("right", .rightMouseDragged), ("middle", .otherMouseDragged)] {
            let held = HeldMouseButton(button: button, x: 0, y: 0, connection: 1)
            check(mouseMoveEvent(held: held).type == type, "mouse drag: \(button) held posts its dragged type")
        }

        var ledger = HeldMouseLedger()
        ledger.pressed("left", x: 1, y: 2, connection: 1)
        ledger.pressed("right", x: 3, y: 4, connection: 2)
        check(ledger.dragging { _ in false }?.button == "right",
              "mouse drag: the latest press drags, and the system state is ignored mid-drag")
        ledger.released("right")
        check(ledger.dragging { _ in true }?.button == "left", "mouse drag: an earlier held button drags again")

        ledger.upRefused("left", connection: 1) { _ in false }
        check(ledger.dragging { _ in true }?.button == "left", "mouse drag: a refused up still drags while down")
        check(ledger.dragging { _ in false } == nil, "mouse drag: a refused up stops dragging once released")
        check(ledger.takeForStop().map { $0.button } == ["left"], "mouse drag: a Stop still lifts it")

        var refused = HeldMouseLedger()
        refused.pressed("left", x: 1, y: 2, connection: 1)
        refused.pressed("right", x: 3, y: 4, connection: 1)
        refused.upRefused("left", connection: 2) { _ in true }
        check(refused.held.count == 2, "held mouse: another connection's refused up lifts nothing")
        refused.upRefused("left", connection: 1) { _ in true }
        check(refused.held.map { $0.button } == ["right"], "held mouse: a refused up lifts that button")
        refused.upRefused("left", connection: 1) { _ in
            check(false, "held mouse: a button that is not held is not lifted")
            return true
        }

        var ended = HeldMouseLedger()
        ended.pressed("left", x: 1, y: 2, connection: 1)
        ended.disconnected(2)
        check(ended.dragging { _ in true }?.button == "left", "mouse drag: another connection's end keeps the drag")
        ended.disconnected(1)
        check(ended.dragging { _ in true } == nil, "mouse drag: the pressing connection's end stops the drag")
        check(ended.takeForStop().map { $0.button } == ["left"], "mouse drag: a Stop lifts a disconnected press")
    }

    // MARK: - Chord characters on the current layout

    /// A layout as `code: (unshifted, shifted)`, with other keys under Command
    /// when `command` is given.
    static func fakeLayout(
        _ plain: [UInt16: (String, String)], command: [UInt16: (String, String)]? = nil
    ) -> KeyTranslate {
        return { code, state in
            let table = state.command ? (command ?? plain) : plain
            return table[code].map { state.shift ? $0.1 : $0.0 }
        }
    }

    static func checkLayoutKeyResolution() {
        func resolve(_ character: String, _ modifiers: [String], _ layout: KeyTranslate) -> LayoutKeyResolution {
            return resolveLayoutKey(character: character, modifiers: modifiers, translate: layout)
        }
        let us = fakeLayout([0: ("a", "A"), 6: ("z", "Z"), 18: ("1", "!"), 44: ("/", "?"), 83: ("1", "1")])
        check(resolve("a", ["meta"], us) == .keyCode(0), "key layout: US Cmd+A")
        check(resolve("A", ["meta"], us) == .keyCode(0), "key layout: Meta+A names the A key")
        check(resolve("A", [], us) == .unicodeString, "key layout: a bare capital gets no added Shift")
        check(resolve("A", ["shift"], us) == .keyCode(0), "key layout: Shift+A")
        check(resolve("z", ["meta", "shift"], us) == .keyCode(6), "key layout: Cmd+Shift+z")
        check(resolve("?", ["meta", "shift"], us) == .keyCode(44), "key layout: the shifted character")
        check(resolve("/", ["shift"], us) == .keyCode(44), "key layout: the unshifted key under Shift")
        check(resolve("?", ["meta"], us) == .refused, "key layout: a chord gets no added Shift")
        check(resolve("?", [], us) == .unicodeString, "key layout: a plain shifted symbol is typed")
        check(resolve("1", ["meta"], us) == .keyCode(18), "key layout: the main key before the keypad")

        // French: A and Q swapped, digits under Shift, the keypad unshifted.
        let french = fakeLayout([12: ("a", "A"), 0: ("q", "Q"), 18: ("&", "1"), 30: ("^", "\u{a8}"), 83: ("1", "1")])
        check(resolve("a", ["meta"], french) == .keyCode(12), "key layout: AZERTY Cmd+A is not Cmd+Q")
        check(resolve("q", ["control"], french) == .keyCode(0), "key layout: AZERTY Ctrl+Q")
        check(resolve("a", ["alt"], french) == .keyCode(12), "key layout: AZERTY Option+A")
        check(resolve("1", ["meta"], french) == .refused, "key layout: AZERTY Cmd+1 without a digit under Command")
        check(resolve("1", ["meta", "shift"], french) == .keyCode(18), "key layout: AZERTY Cmd+Shift+1")
        check(resolve("1", [], french) == .unicodeString, "key layout: AZERTY plain digit is typed")
        let frenchDigits = fakeLayout([18: ("&", "1")], command: [18: ("1", "1")])
        check(resolve("1", ["meta"], frenchDigits) == .keyCode(18), "key layout: a digit the Command table gives")

        let german = fakeLayout([6: ("y", "Y"), 16: ("z", "Z")])
        check(resolve("z", ["meta"], german) == .keyCode(16), "key layout: QWERTZ Cmd+Z")
        check(resolve("y", ["meta"], german) == .keyCode(6), "key layout: QWERTZ Cmd+Y")

        let dvorakQwertyCommand = fakeLayout([34: ("c", "C"), 8: ("j", "J")], command: [8: ("c", "C"), 34: ("i", "I")])
        check(resolve("c", ["meta"], dvorakQwertyCommand) == .keyCode(8), "key layout: Dvorak-QWERTY Command under Command")
        check(resolve("c", [], dvorakQwertyCommand) == .keyCode(34), "key layout: Dvorak-QWERTY Command without it")
        check(resolve("c", ["control"], dvorakQwertyCommand) == .keyCode(34), "key layout: Control keeps the Dvorak table")

        let russian = fakeLayout([0: ("\u{444}", "\u{424}")], command: [0: ("a", "A")])
        check(resolve("a", ["meta"], russian) == .keyCode(0), "key layout: Cyrillic Cmd+A")
        check(resolve("a", ["control"], russian) == .keyCode(0), "key layout: Cyrillic Ctrl+A is the key Cmd+A uses")
        check(resolve("a", ["alt", "shift"], russian) == .keyCode(0), "key layout: Cyrillic Option+Shift+A")
        check(resolve("a", [], russian) == .unicodeString, "key layout: Cyrillic plain a is typed")
        check(resolve("\u{444}", [], russian) == .keyCode(0), "key layout: Cyrillic plain letter")

        let keypadOnly = fakeLayout([69: ("+", "+")])
        check(resolve("+", ["meta"], keypadOnly) == .keyCode(69), "key layout: the keypad when no main key has it")

        let none = fakeLayout([:])
        check(resolve("a", ["meta"], none) == .refused && resolve("a", ["control"], none) == .refused
            && resolve("a", ["alt"], none) == .refused, "key layout: a missing character refuses a chord")
        check(resolve("a", ["shift"], none) == .unicodeString, "key layout: a missing character is typed with Shift")
    }

    // MARK: - Human first

    static func checkHumanIdleLedger() {
        check(syntheticEventToleranceMs == 100, "human idle: the default tolerance is 100 ms")

        // No posts yet: the HID age is the person's.
        var fresh = HumanIdleLedger()
        check(fresh.read(nowMs: 10_000, observedIdleMs: 30) == HumanIdleReading(idleMs: 30, newestWasSynthetic: false),
              "human idle: with no posts a recent event is the person's")
        check(fresh.read(nowMs: 10_000, observedIdleMs: 5_000).idleMs == 5_000, "human idle: with no posts the age is passed through")

        // A post, then an immediate post: a click then a key chord.
        var ledger = HumanIdleLedger()
        _ = ledger.read(nowMs: 100_000, observedIdleMs: 60_000)  // person last active at 40,000
        ledger.recordPost(atMs: 100_010)
        let afterClick = ledger.read(nowMs: 100_200, observedIdleMs: 185)  // HID event at 100,015
        check(afterClick.newestWasSynthetic, "human idle: the helper's click is its own")
        check(afterClick.idleMs == 60_200, "human idle: the person's idle time runs on from their last event")
        ledger.recordPost(atMs: 100_210)
        let afterChord = ledger.read(nowMs: 100_215, observedIdleMs: 3)
        check(afterChord.newestWasSynthetic && afterChord.idleMs == 60_215, "human idle: post then immediate post never trips itself")

        // A key chord posted to a pid that does not reset the HID age: the
        // newest event is still the earlier click, which a recorded post explains.
        var toPid = HumanIdleLedger()
        _ = toPid.read(nowMs: 0, observedIdleMs: 9_000)
        toPid.recordPost(atMs: 50)
        toPid.recordPost(atMs: 400)
        let older = toPid.read(nowMs: 450, observedIdleMs: 395)  // event at 55
        check(older.newestWasSynthetic && older.idleMs >= 1_500, "human idle: an earlier recorded post explains an older HID event")

        // A person's event between two posts pauses.
        var between = HumanIdleLedger()
        _ = between.read(nowMs: 1_000, observedIdleMs: 20_000)
        between.recordPost(atMs: 1_000)
        let human = between.read(nowMs: 1_600, observedIdleMs: 200)  // event at 1,400, 400 ms after the post
        check(!human.newestWasSynthetic && human.idleMs == 200, "human idle: an event between two posts is the person's")
        between.recordPost(atMs: 1_700)
        let afterNext = between.read(nowMs: 1_750, observedIdleMs: 48)  // the second post
        check(afterNext.newestWasSynthetic && afterNext.idleMs == 350,
              "human idle: the person's event stays remembered once the helper posts again")
        check(afterNext.idleMs < 1_500, "human idle: so the next input still pauses")

        // A person's event just before a post: the check before the post sees it.
        var before = HumanIdleLedger()
        _ = before.read(nowMs: 5_000, observedIdleMs: 30_000)
        let prePost = before.read(nowMs: 5_300, observedIdleMs: 250)  // event at 5,050
        check(!prePost.newestWasSynthetic && prePost.idleMs == 250, "human idle: an event before a post is the person's")
        before.recordPost(atMs: 5_400)
        let postRead = before.read(nowMs: 5_420, observedIdleMs: 15)
        check(postRead.newestWasSynthetic && postRead.idleMs == 370,
              "human idle: after the post the person's earlier event still counts")
        // More than the tolerance before a post is the person's even when no check ran.
        var early = HumanIdleLedger()
        _ = early.read(nowMs: 0, observedIdleMs: 50_000)
        early.recordPost(atMs: 2_000)
        let early150 = early.read(nowMs: 2_050, observedIdleMs: 200)  // event at 1,850
        check(!early150.newestWasSynthetic && early150.idleMs == 200, "human idle: 150 ms before a post is outside the tolerance")

        // The tolerance edges.
        var edge = HumanIdleLedger()
        _ = edge.read(nowMs: 0, observedIdleMs: 50_000)
        edge.recordPost(atMs: 1_000)
        check(edge.isSynthetic(eventMs: 1_100, nowMs: 1_200), "human idle: exactly the tolerance after a post is the helper's")
        check(!edge.isSynthetic(eventMs: 1_101, nowMs: 1_200), "human idle: just past the tolerance is the person's")
        check(edge.isSynthetic(eventMs: 900, nowMs: 1_200), "human idle: exactly the tolerance before a post is the helper's")
        check(!edge.isSynthetic(eventMs: 899, nowMs: 1_200), "human idle: just before the tolerance is the person's")
        var zero = HumanIdleLedger(toleranceMs: 0)
        _ = zero.read(nowMs: 0, observedIdleMs: 50_000)
        zero.recordPost(atMs: 1_000)
        check(zero.isSynthetic(eventMs: 1_000, nowMs: 1_000) && !zero.isSynthetic(eventMs: 1_001, nowMs: 1_001),
              "human idle: a zero tolerance matches only the post's own time")

        // Clock edge cases.
        var clock = HumanIdleLedger()
        check(clock.read(nowMs: 1_000, observedIdleMs: -1).idleMs == 0, "human idle: a negative HID age fails closed")
        check(clock.read(nowMs: .nan, observedIdleMs: 9_000).idleMs == 0, "human idle: an unreadable clock fails closed")
        clock.recordPost(atMs: 5_000)  // a post later than now: the clock went back
        let back = clock.read(nowMs: 2_000, observedIdleMs: 10)
        check(!back.newestWasSynthetic && back.idleMs == 10, "human idle: a post in the future explains nothing")
        var noHuman = HumanIdleLedger()
        noHuman.recordPost(atMs: 1_000)
        let unknownHuman = noHuman.read(nowMs: 1_020, observedIdleMs: 15)
        check(unknownHuman.newestWasSynthetic && unknownHuman.idleMs == 15,
              "human idle: a helper event with no earlier reading of the person answers the raw age")
        var future = HumanIdleLedger()
        _ = future.read(nowMs: 3_000, observedIdleMs: 0)  // person at 3,000
        future.recordPost(atMs: 1_000)
        let rewound = future.read(nowMs: 1_050, observedIdleMs: 40)  // clock went back; event at 1,010
        check(rewound.idleMs == 40, "human idle: a remembered event later than now gives the raw age")
        var ledgerNaN = HumanIdleLedger()
        ledgerNaN.recordPost(atMs: .infinity)
        check(ledgerNaN.postsMs.isEmpty, "human idle: a post at a time that is not finite is not recorded")

        // The refusal's numbers.
        check(
            humanIdleDiagnostic(reading: HumanIdleReading(idleMs: 200, newestWasSynthetic: false), hidIdleMs: 200)
                == "Newest mouse or keyboard event: 200 ms ago, not one of the helper's own events (tolerance 100 ms).",
            "human idle: the refusal says the newest event was the person's")
        check(
            humanIdleDiagnostic(reading: HumanIdleReading(idleMs: 350, newestWasSynthetic: true), hidIdleMs: 48)
                .contains("48 ms ago, one of the helper's own events"),
            "human idle: the refusal says the newest event was the helper's")

        // Memory is bounded and keeps the newest posts.
        var bounded = HumanIdleLedger(memory: 4)
        for t in 0..<10 { bounded.recordPost(atMs: Double(t * 1_000)) }
        check(bounded.postsMs == [6_000, 7_000, 8_000, 9_000], "human idle: memory keeps the newest posts")
        _ = bounded.read(nowMs: 9_000, observedIdleMs: 60_000)
        let evicted = bounded.read(nowMs: 9_500, observedIdleMs: 8_500)  // event at 1,000, forgotten
        check(!evicted.newestWasSynthetic, "human idle: an event only a forgotten post explains reads as the person's")
    }

    // MARK: - Element paths

    static func checkElementPathResolution() {
        check(axChildListed(width: 10, height: 5, includeHidden: false), "path: a child with an area is listed")
        check(!axChildListed(width: 0, height: 5, includeHidden: false), "path: a child with no width is left out")
        check(!axChildListed(width: 10, height: 0, includeHidden: false), "path: a child with no height is left out")
        check(axChildListed(width: 0, height: 0, includeHidden: true), "path: hidden children are listed when asked for")

        let tree = FakeAxTree()
        func web() -> (root: FakeAxNode, area: FakeAxNode, link: FakeAxNode) {
            let link = FakeAxNode("AXLink", "Docs")
            let area = FakeAxNode("AXWebArea", nil, [
                FakeAxNode("AXHeading", "Title"), FakeAxNode("AXLink", "Home"), link, FakeAxNode("AXButton", "Go"),
            ])
            let root = FakeAxNode("AXWindow", "w", [FakeAxNode("AXToolbar"), FakeAxNode("AXGroup", nil, [area])])
            return (root, area, link)
        }
        let want = AxPathExpectation(role: "AXLink", label: "Docs")
        func found(_ r: AxPathResolution<FakeAxNode>) -> (FakeAxNode, Bool)? {
            if case .found(let node, let again) = r { return (node, again) }
            return nil
        }
        func stale(_ r: AxPathResolution<FakeAxNode>) -> AxPathStale? {
            if case .stale(let why) = r { return why }
            return nil
        }

        // The index still matches.
        var w = web()
        if let (node, again) = found(axResolvePath(tree, root: w.root, indexPath: [1, 0, 2], expect: want)) {
            check(node === w.link && !again, "path: the index finds the link")
        } else { check(false, "path: the index finds the link") }

        // Reordered siblings.
        w = web()
        w.area.children.swapAt(1, 2)
        if let (node, again) = found(axResolvePath(tree, root: w.root, indexPath: [1, 0, 2], expect: want)) {
            check(node === w.link && again, "path: reordered siblings re-resolve by role and label")
        } else { check(false, "path: reordered siblings re-resolve by role and label") }

        // A lazily added sibling ahead of the link.
        w = web()
        w.area.children.insert(FakeAxNode("AXStaticText", "new"), at: 0)
        if let (node, again) = found(axResolvePath(tree, root: w.root, indexPath: [1, 0, 2], expect: want)) {
            check(node === w.link && again, "path: a lazily added sibling re-resolves")
        } else { check(false, "path: a lazily added sibling re-resolves") }

        // The link moved past the end of the recorded index.
        w = web()
        w.area.children = [w.link]
        check(found(axResolvePath(tree, root: w.root, indexPath: [1, 0, 2], expect: want))?.0 === w.link,
              "path: an index past the end still re-resolves the one match")

        // Ambiguous: two links named Docs.
        w = web()
        w.area.children.swapAt(1, 2)
        w.area.children.append(FakeAxNode("AXLink", "Docs"))
        if let why = stale(axResolvePath(tree, root: w.root, indexPath: [1, 0, 2], expect: want)) {
            check(why == AxPathStale(step: 3, steps: 3, index: 2, listed: 5, candidates: 2), "path: an ambiguous match is stale")
            check(why.detail == "step 3 of 3: index 2, 5 children listed, 2 matching the snapshot's role and label",
                  "path: the stale detail is numbers only")
        } else { check(false, "path: an ambiguous match is stale") }

        // Gone: no match.
        w = web()
        w.area.children.remove(at: 2)
        check(stale(axResolvePath(tree, root: w.root, indexPath: [1, 0, 2], expect: want))?.candidates == 0,
              "path: a link that is gone is stale")

        // Same role, other label at the index: not the element.
        w = web()
        w.area.children[2] = FakeAxNode("AXLink", "Other")
        check(stale(axResolvePath(tree, root: w.root, indexPath: [1, 0, 2], expect: want)) != nil,
              "path: a node with the role but another label is never taken")
        // Label must match exactly, nil included.
        let unnamed = AxPathExpectation(role: "AXButton", label: nil)
        w = web()
        w.area.children.append(FakeAxNode("AXButton"))
        check(found(axResolvePath(tree, root: w.root, indexPath: [1, 0, 0], expect: unnamed))?.0.label == nil,
              "path: an unnamed node matches an unnamed expectation only")

        // An earlier step out of range is stale, with the step named.
        w = web()
        let early = stale(axResolvePath(tree, root: w.root, indexPath: [5, 0, 2], expect: want))
        check(early == AxPathStale(step: 1, steps: 3, index: 5, listed: 2, candidates: nil), "path: an earlier step out of range is stale")
        check(stale(axResolvePath(tree, root: w.root, indexPath: [-1], expect: nil)) != nil, "path: a negative index is stale")

        // Without an expectation (an older daemon) only the index counts.
        w = web()
        w.area.children.swapAt(1, 2)
        check(found(axResolvePath(tree, root: w.root, indexPath: [1, 0, 2], expect: nil))?.0.label == "Home",
              "path: without a role the index alone decides")
        check(stale(axResolvePath(tree, root: w.root, indexPath: [1, 0, 9], expect: nil))?.candidates == nil,
              "path: without a role an index past the end is stale")

        // The empty path is the window.
        w = web()
        check(found(axResolvePath(tree, root: w.root, indexPath: [], expect: want))?.0 === w.root, "path: an empty path is the window")

        // Hidden children: the walk and the resolver count the same list. A
        // fake tree that lists like the walk (no zero-area child) finds the
        // link at the index the snapshot recorded; counting every child would not.
        struct Sized { let role: String; let label: String?; let width: Double; var children: [Sized] }
        struct SizedTree: AxPathTree {
            func listedChildren(of node: Sized) -> [Sized] {
                node.children.filter { axChildListed(width: $0.width, height: 10, includeHidden: false) }
            }
            func role(of node: Sized) -> String { node.role }
            func label(of node: Sized) -> String? { node.label }
        }
        let sizedRoot = Sized(role: "AXWebArea", label: nil, width: 100, children: [
            Sized(role: "AXGroup", label: nil, width: 0, children: []),
            Sized(role: "AXGroup", label: nil, width: 0, children: []),
            Sized(role: "AXLink", label: "Docs", width: 40, children: []),
        ])
        let listedIndex = SizedTree().listedChildren(of: sizedRoot).firstIndex { $0.label == "Docs" } ?? -1
        check(listedIndex == 0, "path: the snapshot records the link at listed index 0")
        if case .found(let node, let again) = axResolvePath(SizedTree(), root: sizedRoot, indexPath: [listedIndex], expect: want) {
            check(node.label == "Docs" && !again, "path: the resolver finds it at that index with no re-resolution")
        } else { check(false, "path: the resolver finds it at that index with no re-resolution") }
    }

    static func checkIdentifierRoute() {
        func name(_ route: AxIdentifierRoute<String>) -> String {
            switch route {
            case .element(let node): return node
            case .pathWithIdentifier: return "path with identifier"
            case .path: return "path"
            }
        }
        check(name(axIdentifierRoute(matches: ["row 1"], searchedAll: true)) == "row 1",
              "identifier: the only element with it is the element")
        check(name(axIdentifierRoute(matches: ["row 1", "row 2"], searchedAll: false)) == "path with identifier",
              "identifier: rows that share one are told apart by the path")
        check(name(axIdentifierRoute(matches: ["row 1"], searchedAll: false)) == "path with identifier",
              "identifier: a search that ended early does not prove the only match")
        check(name(axIdentifierRoute(matches: [], searchedAll: true)) == "path", "identifier: none left falls back to the path")
    }

    // MARK: - Typing

    static func checkPartlyTypedRefusal() {
        let refusal = HelperError(code: "desktop-secure-field", message: "refused.")
        check(refusal.afterSending(0).sent == nil, "typing: a refusal before the first chunk has no count")
        let partly = refusal.afterSending(32)
        check(partly.sent == 32 && partly.code == refusal.code, "typing: a later refusal keeps its code and carries the count")
        check(partly.message == "refused. Stopped after sending 32 characters.", "typing: the message says how much was typed")
    }

    // MARK: - Checked state

    static func checkToggleState() {
        let cases: [(role: String, subrole: String?, value: String?, want: String?, name: String)] = [
            ("AXCheckBox", nil, "1", "true", "a native check box on"),
            ("AXCheckBox", nil, "0", "false", "a native check box off"),
            ("AXCheckBox", nil, "2", "mixed", "a native check box mixed"),
            ("AXCheckBox", nil, "true", "true", "a boolean value on"),
            ("AXCheckBox", nil, "false", "false", "a boolean value off"),
            ("AXCheckBox", nil, " TRUE ", "true", "a string value, any case and spacing"),
            ("AXCheckBox", nil, "mixed", "mixed", "a mixed string"),
            ("AXCheckBox", nil, "on", "true", "on"),
            ("AXCheckBox", nil, "off", "false", "off"),
            ("AXCheckBox", nil, nil, nil, "no value"),
            ("AXCheckBox", nil, "", nil, "an empty value"),
            ("AXCheckBox", nil, "7", nil, "a number that is no state"),
            ("AXCheckBox", nil, "<secure>", nil, "a secure value"),
            ("AXRadioButton", nil, "1", "true", "a radio button"),
            ("AXRadioButton", nil, "0", "false", "a radio button off"),
            ("AXCheckBox", "AXSwitch", "1", "true", "a switch"),
            ("AXCheckBox", "AXToggle", "0", "false", "a toggle button"),
            ("AXButton", "AXToggle", "1", "true", "a toggle subrole on another role"),
            ("AXSwitch", nil, "1", "true", "the switch role"),
            ("AXButton", nil, "1", nil, "a button"),
            ("AXTextField", nil, "true", nil, "a text field that says true"),
            ("AXSlider", nil, "1", nil, "a slider"),
        ]
        for c in cases {
            check(axToggleState(role: c.role, subrole: c.subrole, value: c.value) == c.want, "toggle: \(c.name)")
        }
        check(axIsToggle(role: "AXCheckBox", subrole: nil) && axIsToggle(role: "AXButton", subrole: "AXSwitch"), "toggle: toggle roles")
        check(!axIsToggle(role: "AXButton", subrole: nil) && !axIsToggle(role: "AXTextField", subrole: "AXSecureTextField"),
              "toggle: other roles are not toggles")
        check(axToggleGapDiagnostic(count: 0) == nil, "toggle: no gap, no log line")
        check(
            axToggleGapDiagnostic(count: 1) == "tree walk: 1 check box, radio button, switch or toggle element gave no value the checked state rule reads",
            "toggle: one gap is counted")
        check(axToggleGapDiagnostic(count: 3)?.hasPrefix("tree walk: 3 ") == true && axToggleGapDiagnostic(count: 3)?.contains("elements") == true,
              "toggle: the log line is a count only")
        checkToggleDescriptionsAndRereads()
        checkToggleWire()
        checkToggleAttributeProbe()
    }

    static func checkToggleDescriptionsAndRereads() {
        let words: [(String, String?)] = [
            ("checked", "true"), ("Unchecked", "false"), ("not checked", "false"),
            ("partially checked", "mixed"), ("indeterminate", "mixed"), ("coché", nil),
        ]
        for (word, want) in words {
            check(axToggleState(role: "AXCheckBox", subrole: nil, value: word) == want, "toggle: value description \(word)")
        }
        check(axToggleState(role: "AXButton", subrole: nil, value: "checked") == nil, "toggle: a description on a button is no state")

        check(axToggleShouldReread(stateFromFirstRead: nil, firstReadError: 0, firstReadWasSingle: false),
              "toggle reread: a value with no state is read again")
        check(axToggleShouldReread(stateFromFirstRead: nil, firstReadError: -25212, firstReadWasSingle: false),
              "toggle reread: no value is read again")
        check(!axToggleShouldReread(stateFromFirstRead: "true", firstReadError: 0, firstReadWasSingle: false),
              "toggle reread: a state is not read again")
        check(!axToggleShouldReread(stateFromFirstRead: nil, firstReadError: -25212, firstReadWasSingle: true),
              "toggle reread: a first read already made singly is not repeated")
        check(!axToggleShouldReread(stateFromFirstRead: nil, firstReadError: -25204, firstReadWasSingle: false),
              "toggle reread: a timed out read is not repeated")

        check(axCFTypeName(nil) == "none", "toggle type: nothing came back")
        check(axCFTypeName(NSNumber(value: 1)) == "CFNumber", "toggle type: a number")
        check(axCFTypeName(kCFBooleanTrue) == "CFBoolean", "toggle type: a boolean")
        check(axCFTypeName("x" as NSString) == "CFString", "toggle type: a string")
        check(axCFTypeName(NSAttributedString(string: "x")) == "CFAttributedString", "toggle type: an attributed string")

        let gap = WireToggleGap(role: "AXCheckBox", subrole: nil, reads: [
            WireToggleRead(attribute: "AXValue", call: "multiple", error: "kAXErrorNoValue", valueType: "none"),
            WireToggleRead(attribute: "AXValueDescription", call: "single", error: "kAXErrorSuccess", valueType: "CFString"),
        ])
        check(
            axToggleGapSampleDiagnostic(gap)
                == "tree walk: AXCheckBox without a state: AXValue multiple kAXErrorNoValue none; AXValueDescription single kAXErrorSuccess CFString",
            "toggle gap: one line per sampled toggle, error names and types only")
        check(
            axToggleGapSampleDiagnostic(WireToggleGap(role: "AXButton", subrole: "AXToggle", reads: [])).hasPrefix("tree walk: AXButton/AXToggle "),
            "toggle gap: the subrole follows the role")
    }

    /// The tree result as the helper sends it, through `encodeOk` and its
    /// JSONEncoder: `checked` is a key when set and absent when nil, and the
    /// toggle gaps carry no value.
    static func checkToggleWire() {
        func wireNode(_ role: String, checked: String?, children: [WireNode] = []) -> WireNode {
            WireNode(
                type: role, role: role, subrole: nil, identifier: nil, label: "Box", value: nil,
                placeholder: nil, secure: false, enabled: true, visible: true, focused: nil,
                selected: nil, checked: checked, rect: WireRect(x: 0, y: 0, width: 10, height: 10),
                windowId: "1", pid: 1, children: children)
        }
        let root = wireNode("AXWindow", checked: nil, children: [
            wireNode("AXCheckBox", checked: "true"),
            wireNode("AXCheckBox", checked: "false"),
            wireNode("AXCheckBox", checked: "mixed"),
            wireNode("AXCheckBox", checked: nil),
        ])
        let gaps = WireToggleGaps(count: 1, samples: [
            WireToggleGap(role: "AXCheckBox", subrole: nil, reads: [
                WireToggleRead(attribute: "AXValue", call: "multiple", error: "kAXErrorNoValue", valueType: "none"),
            ]),
        ])
        func decoded(_ tree: WireTree) -> [String: Any]? {
            let line = encodeOk(id: 7, result: tree)
            let envelope = try? JSONSerialization.jsonObject(with: line) as? [String: Any]
            return envelope?["result"] as? [String: Any]
        }
        guard let result = decoded(WireTree(root: root, nodes: 5, ms: 1, truncated: nil, toggleGaps: gaps)),
            let wireRoot = result["root"] as? [String: Any],
            let kids = wireRoot["children"] as? [[String: Any]], kids.count == 4
        else {
            check(false, "toggle wire: the tree result decodes")
            return
        }
        check(kids[0]["checked"] as? String == "true", "toggle wire: checked true is a JSON key")
        check(kids[1]["checked"] as? String == "false", "toggle wire: checked false is a JSON key")
        check(kids[2]["checked"] as? String == "mixed", "toggle wire: checked mixed is a JSON key")
        check(kids[3]["checked"] == nil && wireRoot["checked"] == nil, "toggle wire: no state, no key")
        let wireGaps = result["toggleGaps"] as? [String: Any]
        check(wireGaps?["count"] as? Int == 1, "toggle wire: the gap count")
        let sample = (wireGaps?["samples"] as? [[String: Any]])?.first
        check(sample?["role"] as? String == "AXCheckBox" && sample?["subrole"] == nil, "toggle wire: a sample names the role")
        check(Set(sample?.keys.map { $0 } ?? []) == ["role", "reads"], "toggle wire: a sample has no label or value")
        let read = (sample?["reads"] as? [[String: Any]])?.first
        check(Set(read?.keys.map { $0 } ?? []) == ["attribute", "call", "error", "valueType"], "toggle wire: a read has no value")
        let clean = decoded(WireTree(root: root, nodes: 5, ms: 1, truncated: nil, toggleGaps: nil))
        check(clean != nil && clean?["toggleGaps"] == nil, "toggle wire: no gaps, no key")
    }

    /// The attribute names and number or boolean attributes the walk adds to a
    /// sampled toggle: sorting and the caps, the names the scalar reads leave
    /// out, and that no string or other non-scalar value reaches the wire or
    /// the stderr line.
    static func checkToggleAttributeProbe() {
        check(axToggleAttributeNames(["AXRole", "AXEnabled", "AXRole", "AXChildren"]) == ["AXChildren", "AXEnabled", "AXRole"],
              "toggle probe: names are sorted, each once")
        let many = (0..<100).map { String(format: "AXAttr%03d", 99 - $0) }
        let listed = axToggleAttributeNames(many)
        check(listed.count == 64 && listed.first == "AXAttr000" && listed.last == "AXAttr063",
              "toggle probe: at most 64 names, the first 64 in sorted order")
        check(axToggleAttributeNames([]).isEmpty, "toggle probe: no names, an empty list")

        for name in ["AXValue", "AXValueDescription", "AXTitle", "AXDescription", "AXHelp", "AXLabel",
                     "AXPlaceholderValue", "AXSelectedText", "AXDOMIdentifier", "AXIdentifier", "AXURL",
                     "AXFilename", "AXDocument"] {
            check(!axToggleScalarCandidate(name), "toggle probe: \(name) is never read")
        }
        for name in ["AXVisibleText", "AXStringForRange", "AXTitleUIElement", "AXRoleDescription",
                     "AXARIALiveDescription", "AXLinkedURL", "AXAccessKeyText"] {
            check(!axToggleScalarCandidate(name), "toggle probe: \(name) holds a left out fragment")
        }
        for name in ["AXEnabled", "AXChecked", "AXARIAChecked", "AXSelected", "AXFocused", "AXMinValue", "AXIntValue"] {
            check(axToggleScalarCandidate(name), "toggle probe: \(name) is read")
        }
        check(axToggleScalarAttributes(["AXEnabled", "AXValue", "AXTitle", "AXChecked"]) == ["AXEnabled", "AXChecked"],
              "toggle probe: excluded names drop out, order kept")
        let scalarNames = (0..<50).map { "AXFlag\($0)" }
        check(axToggleScalarAttributes(scalarNames) == Array(scalarNames.prefix(32)), "toggle probe: at most 32 reads")
        check(axToggleScalarAttributes(["AXValue"] + scalarNames).count == 32, "toggle probe: excluded names take no slot")

        check(axToggleScalarValue(kCFBooleanTrue) == .bool(true) && axToggleScalarValue(kCFBooleanFalse) == .bool(false),
              "toggle probe: a boolean keeps its value")
        check(axToggleScalarValue(NSNumber(value: 2)) == .number(2), "toggle probe: an integer keeps its value")
        check(axToggleScalarValue(NSNumber(value: 0.5)) == .number(0.5), "toggle probe: a fraction keeps its value")
        check(axToggleScalarValue(NSNumber(value: Double.nan)) == nil && axToggleScalarValue(NSNumber(value: Double.infinity)) == nil,
              "toggle probe: a number JSON cannot hold has no value")
        let nonScalars: [(AnyObject?, String)] = [
            (nil, "nothing"), ("hunter2" as NSString, "a string"), ("1" as NSString, "a string that reads as a number"),
            (NSAttributedString(string: "hunter2"), "an attributed string"), (["x"] as NSArray, "an array"),
            (URL(string: "https://example.com")! as NSURL, "a URL"), (["k": 1] as NSDictionary, "a dictionary"),
        ]
        for (raw, name) in nonScalars {
            check(axToggleScalarValue(raw) == nil, "toggle probe: \(name) has no value")
            check(axToggleScalar(attribute: "AXChecked", raw: raw).value == nil, "toggle probe: \(name) is a type only")
        }
        check(axToggleScalar(attribute: "AXChecked", raw: "x" as NSString) == WireToggleScalar(attribute: "AXChecked", type: "CFString", value: nil),
              "toggle probe: a string read is the name and CFString")
        check(axToggleScalar(attribute: "AXEnabled", raw: kCFBooleanTrue) == WireToggleScalar(attribute: "AXEnabled", type: "CFBoolean", value: .bool(true)),
              "toggle probe: a boolean read is the name, CFBoolean and the value")

        check(axToggleScalarText(.bool(false)) == "false" && axToggleScalarText(.number(1)) == "1"
              && axToggleScalarText(.number(-3)) == "-3" && axToggleScalarText(.number(0.5)) == "0.5",
              "toggle probe: scalar text")

        let gap = WireToggleGap(
            role: "AXCheckBox", subrole: nil,
            reads: [WireToggleRead(attribute: "AXValue", call: "multiple", error: "kAXErrorSuccess", valueType: "CFString")],
            hasRoleDescription: true,
            attributes: ["AXEnabled", "AXRole", "AXValue"],
            scalars: [
                axToggleScalar(attribute: "AXEnabled", raw: kCFBooleanTrue),
                axToggleScalar(attribute: "AXIntValue", raw: NSNumber(value: 1)),
                axToggleScalar(attribute: "AXRole", raw: "hunter2" as NSString),
            ])
        check(
            axToggleGapSampleDiagnostic(gap)
                == "tree walk: AXCheckBox without a state: AXValue multiple kAXErrorSuccess CFString | role description: yes"
                + " | attributes: AXEnabled,AXRole,AXValue | scalars: AXEnabled CFBoolean true, AXIntValue CFNumber 1, AXRole CFString",
            "toggle probe: the stderr line adds the names and scalars")
        check(!axToggleGapSampleDiagnostic(gap).contains("hunter2"), "toggle probe: no string value on stderr")

        let line = encodeOk(id: 8, result: WireToggleGaps(count: 1, samples: [gap]))
        let text = String(decoding: line, as: UTF8.self)
        check(!text.contains("hunter2"), "toggle probe wire: no string value")
        let envelope = try? JSONSerialization.jsonObject(with: line) as? [String: Any]
        let sample = ((envelope?["result"] as? [String: Any])?["samples"] as? [[String: Any]])?.first
        check(Set(sample?.keys.map { $0 } ?? []) == ["role", "reads", "hasRoleDescription", "attributes", "scalars"],
              "toggle probe wire: the sample keys")
        check(sample?["hasRoleDescription"] as? Bool == true, "toggle probe wire: role description is a boolean")
        check(sample?["attributes"] as? [String] == ["AXEnabled", "AXRole", "AXValue"], "toggle probe wire: the names")
        let scalars = sample?["scalars"] as? [[String: Any]] ?? []
        check(scalars.count == 3, "toggle probe wire: three scalars")
        if scalars.count == 3 {
            check(scalars[0]["value"] as? Bool == true && scalars[0]["type"] as? String == "CFBoolean",
                  "toggle probe wire: a boolean value")
            check((scalars[1]["value"] as? NSNumber)?.doubleValue == 1 && scalars[1]["type"] as? String == "CFNumber",
                  "toggle probe wire: a number value")
            check(scalars[2]["value"] == nil && Set(scalars[2].keys) == ["attribute", "type"],
                  "toggle probe wire: a string read has no value key")
        }
        for scalar in scalars {
            check(!(scalar["value"] is String), "toggle probe wire: no value is a string")
        }
    }
}
