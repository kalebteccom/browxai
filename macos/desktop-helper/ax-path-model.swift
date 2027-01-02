// Finding the element a snapshot path names, at act time (RFC 0016 section 3.2).
//
// A path is the window, then one child index per level, counted in the
// children the snapshot listed. The tree walk leaves out every child with no
// area (`includeHidden` is false for every snapshot the daemon takes), so an
// index counts listed children only. The tree walk and the resolver both
// enumerate children through `axForEachListedChild` in accessibility.swift,
// with `axChildListed` below deciding which child is listed, so the two count
// the same way.
//
// Before, the resolver counted every AXChildren entry, hidden ones included,
// so under a parent with children of no area (common in a web area) a ref named
// another element or none (`stale-element`). Native controls with an
// identifier are found by identifier first and were not affected.
//
// A web tree can also change between the snapshot and the act: Chromium builds
// children lazily and reorders them. When the path carries the element's role
// and label and the node at the last index does not match them, the resolver
// looks among the children of the recorded parent for the one node with that
// role and label. One match is the element; none or several is `stale-element`
// as before. Without a role in the path (an older daemon) only the index counts.
//
// No Accessibility calls here: input.swift passes a tree reader in, so the local
// self-check (macos/launcher/status-model-check.swift) drives every case with a
// fake tree.

/// Whether the tree walk lists a child: every child when hidden nodes are
/// asked for, else only a child with an area.
func axChildListed(width: Double, height: Double, includeHidden: Bool) -> Bool {
    return includeHidden || (width > 0 && height > 0)
}

/// How to find an element whose path carries an identifier.
enum AxIdentifierRoute<Node> {
    /// The one element with the identifier.
    case element(Node)
    /// Several have it, or the search ended early: the path, role and label
    /// decide, and the element found must carry the identifier.
    case pathWithIdentifier
    /// None has it any more: the path, role and label decide alone.
    case path
}

/// Table cells often share one identifier, so it names an element only when the
/// whole window holds it once. `matches` needs no more than the first two.
func axIdentifierRoute<Node>(matches: [Node], searchedAll: Bool) -> AxIdentifierRoute<Node> {
    if matches.count > 1 || !searchedAll { return .pathWithIdentifier }
    guard let only = matches.first else { return .path }
    return .element(only)
}

/// What the snapshot saw at the end of the path: the raw role and the label
/// (title, else description). A nil label means the node had none.
struct AxPathExpectation: Equatable {
    let role: String
    let label: String?
}

/// A tree the resolver walks: the listed children of a node, and its role and label.
protocol AxPathTree {
    associatedtype Node
    func listedChildren(of node: Node) -> [Node]
    func role(of node: Node) -> String
    func label(of node: Node) -> String?
}

/// Why a path did not resolve, in numbers only: never a title or a value.
struct AxPathStale: Equatable {
    /// 1-based step of the path where it stopped.
    let step: Int
    let steps: Int
    let index: Int
    /// How many children the node at that step listed.
    let listed: Int
    /// At the last step, how many children matched the role and label; nil
    /// when the path carried none or the stop was at an earlier step.
    let candidates: Int?

    var detail: String {
        var out = "step \(step) of \(steps): index \(index), \(listed) children listed"
        if let candidates = candidates { out += ", \(candidates) matching the snapshot's role and label" }
        return out
    }
}

enum AxPathResolution<Node> {
    /// `reresolved` when the index no longer matched and the role and label did.
    case found(Node, reresolved: Bool)
    case stale(AxPathStale)
}

func axResolvePath<Tree: AxPathTree>(
    _ tree: Tree,
    root: Tree.Node,
    indexPath: [Int],
    expect: AxPathExpectation?
) -> AxPathResolution<Tree.Node> {
    func matches(_ node: Tree.Node, _ want: AxPathExpectation) -> Bool {
        return tree.role(of: node) == want.role && tree.label(of: node) == want.label
    }
    var current = root
    let steps = indexPath.count
    for (offset, idx) in indexPath.enumerated() {
        let children = tree.listedChildren(of: current)
        let isLast = offset == steps - 1
        let atIndex: Tree.Node? = (idx >= 0 && idx < children.count) ? children[idx] : nil
        guard isLast, let want = expect else {
            guard let next = atIndex else {
                return .stale(AxPathStale(step: offset + 1, steps: steps, index: idx, listed: children.count, candidates: nil))
            }
            current = next
            continue
        }
        if let node = atIndex, matches(node, want) { return .found(node, reresolved: false) }
        let candidates = children.filter { matches($0, want) }
        if candidates.count == 1, let only = candidates.first { return .found(only, reresolved: true) }
        return .stale(AxPathStale(step: offset + 1, steps: steps, index: idx, listed: children.count, candidates: candidates.count))
    }
    // An empty path is the window itself.
    return .found(current, reresolved: false)
}
