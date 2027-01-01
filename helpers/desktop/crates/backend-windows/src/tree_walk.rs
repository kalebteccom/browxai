//! Pure Windows UIA tree materialization: applies `WalkBudget`, hidden
//! pruning, `IsDialog` subrole annotation, `IsPassword` secure-field masking,
//! and tree query matching. Tested on Linux CI without UIA.

use browxai_desktop_core::budget::should_prune;
use browxai_desktop_core::{HelperError, HelperResult, WalkBudget};
use browxai_desktop_protocol::{
    DesktopElementPath, DesktopMatch, DesktopNode, DesktopQuery, DesktopTree, DesktopTreeBudget,
    DesktopTruncation, NativeRect,
};

/// Hard ceiling on UIA tree recursion depth enforced across walk, materialize,
/// convert, and query matching.
pub(crate) const MAX_UIA_TREE_DEPTH: u32 = 64;

/// Hard ceiling on matches returned by `match_query_in_tree` to bound clone growth.
pub(crate) const MAX_UIA_MATCHES: usize = 512;

/// Raw UIA node fields captured from a `CacheRequest` walk (or unit test fixture).
#[derive(Debug, Clone)]
pub struct RawUiaNode {
    pub class_name: String,
    pub role: String,
    pub is_dialog: bool,
    pub automation_id: Option<String>,
    pub name: Option<String>,
    /// Always `None` when `is_password` is true; enforced again during conversion.
    pub value: Option<String>,
    pub is_password: bool,
    pub is_enabled: bool,
    pub is_offscreen: bool,
    pub has_keyboard_focus: bool,
    pub rect: NativeRect,
    pub window_id: String,
    pub pid: u32,
    pub children: Vec<RawUiaNode>,
}

/// True when the walk keeps a node at `depth`. The root is kept with any budget,
/// so a window whose elements took too long to fetch is a truncated tree.
pub(crate) fn admit_node(budget: &mut WalkBudget, depth: u32) -> bool {
    budget.try_visit(depth) || depth == 0
}

/// Convert a `RawUiaNode` tree into a `DesktopTree` under `budget`.
/// Enforces node/depth/time limits, hidden pruning, and `<secure>` password masking.
pub fn build_tree_from_raw(raw: &RawUiaNode, budget: &DesktopTreeBudget) -> DesktopTree {
    let mut walk = WalkBudget::new(budget);
    let root = convert_node(raw, 0, &mut walk).unwrap_or_else(|| to_desktop_node(raw, Vec::new()));
    DesktopTree {
        root,
        nodes: walk.nodes(),
        ms: walk.elapsed_ms(),
        truncated: walk.truncation(),
    }
}

/// Convert an already-budgeted `RawUiaNode` tree into a `DesktopTree`,
/// preserving the `WalkBudget` truncation state and elapsed time recorded by
/// the upstream UIA walk.
pub fn materialize_tree_from_walk(raw: &RawUiaNode, walk: &WalkBudget) -> DesktopTree {
    let (root, nodes) = materialize_node(raw, 0);
    DesktopTree {
        root,
        nodes,
        ms: walk.elapsed_ms(),
        truncated: walk.truncation().map(|truncation| DesktopTruncation {
            nodes,
            ..truncation
        }),
    }
}

fn materialize_node(raw: &RawUiaNode, depth: u32) -> (DesktopNode, u32) {
    if depth >= MAX_UIA_TREE_DEPTH {
        return (to_desktop_node(raw, Vec::new()), 1);
    }
    let mut children = Vec::with_capacity(raw.children.len());
    let mut total = 1u32;
    for child in &raw.children {
        let (node, count) = materialize_node(child, depth + 1);
        children.push(node);
        total = total.saturating_add(count);
    }
    (to_desktop_node(raw, children), total)
}

fn to_desktop_node(raw: &RawUiaNode, children: Vec<DesktopNode>) -> DesktopNode {
    let subrole = if raw.is_dialog && raw.role == "Window" {
        Some("IsDialog".to_string())
    } else {
        None
    };
    let identifier = raw
        .automation_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let label = raw
        .name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    // Security invariant (RFC 0016 section 9, D17): password fields never expose raw values.
    let value = if raw.is_password {
        Some("<secure>".to_string())
    } else {
        raw.value.clone()
    };
    DesktopNode {
        node_type: if raw.class_name.is_empty() {
            raw.role.clone()
        } else {
            raw.class_name.clone()
        },
        role: raw.role.clone(),
        subrole,
        identifier,
        label,
        value,
        placeholder: None,
        secure: raw.is_password,
        enabled: raw.is_enabled,
        visible: !raw.is_offscreen && raw.rect.width > 0.0 && raw.rect.height > 0.0,
        focused: if raw.has_keyboard_focus {
            Some(true)
        } else {
            None
        },
        selected: None,
        rect: raw.rect,
        window_id: raw.window_id.clone(),
        pid: raw.pid,
        children,
    }
}

fn convert_node(raw: &RawUiaNode, depth: u32, walk: &mut WalkBudget) -> Option<DesktopNode> {
    if depth > MAX_UIA_TREE_DEPTH {
        return None;
    }
    let visible = !raw.is_offscreen;
    if depth > 0 && should_prune(visible, raw.rect, walk.include_hidden()) {
        return None;
    }
    if !admit_node(walk, depth) {
        return None;
    }
    let mut children = Vec::new();
    if depth < MAX_UIA_TREE_DEPTH {
        for child in &raw.children {
            if !walk.can_descend(depth + 1) {
                break;
            }
            if let Some(converted) = convert_node(child, depth + 1, walk) {
                children.push(converted);
            }
        }
    }
    Some(to_desktop_node(raw, children))
}

/// Find the node `path` names in a fresh walk of its window, and return its place
/// in pre-order. The index path counts the nodes a snapshot shows, so `tree` must
/// come from the walk that builds one. Refuses as stale unless exactly one node
/// fits, role and label included.
pub fn locate_in_tree(tree: &DesktopTree, path: &DesktopElementPath) -> HelperResult<usize> {
    let wanted_id = path.identifier.as_deref().filter(|id| !id.is_empty());
    let mut at_path = None;
    let mut by_id = Vec::new();
    visit_in_order(
        &tree.root,
        &mut Vec::new(),
        &mut 0,
        &mut |order, node, index_path| {
            let named = fits_role_and_label(node, path);
            if index_path == path.index_path {
                at_path = Some((order, named));
            }
            if named && wanted_id.is_some() && node.identifier.as_deref() == wanted_id {
                by_id.push(order);
            }
        },
    );
    let Some(id) = wanted_id else {
        return match at_path {
            Some((order, true)) => Ok(order),
            Some(_) => Err(stale(path, "holds another element now")),
            None => Err(stale(path, "is gone")),
        };
    };
    match by_id[..] {
        // A walk cut short can't rule out a second one, unless it is where it was.
        [order] if tree.truncated.is_none() || at_path.is_some_and(|(place, _)| place == order) => {
            Ok(order)
        }
        [_] => Err(HelperError::stale_element(format!(
            "the window is too large to confirm that '{id}' names one element in it."
        ))),
        [] => Err(HelperError::stale_element(format!(
            "no element with identifier '{id}' has the role and label it had."
        ))),
        _ => Err(HelperError::stale_element(format!(
            "{} elements share identifier '{id}', role and label.",
            by_id.len()
        ))),
    }
}

fn stale(path: &DesktopElementPath, what: &str) -> HelperError {
    HelperError::stale_element(format!(
        "element index path {:?} in window '{}' {what}.",
        path.index_path, path.window_id
    ))
}

/// A path with a role names an element that had exactly `label`, or none. A path
/// without one comes from a client that sends neither.
fn fits_role_and_label(node: &DesktopNode, path: &DesktopElementPath) -> bool {
    match path.role.as_deref() {
        Some(role) => node.role == role && node.label == path.label,
        None => path.label.is_none() || node.label == path.label,
    }
}

/// Visit every node in pre-order with its place and its index path.
fn visit_in_order(
    node: &DesktopNode,
    index_path: &mut Vec<u32>,
    next: &mut usize,
    visit: &mut impl FnMut(usize, &DesktopNode, &[u32]),
) {
    visit(*next, node, index_path);
    *next += 1;
    for (idx, child) in (0u32..).zip(&node.children) {
        index_path.push(idx);
        visit_in_order(child, index_path, next, visit);
        index_path.pop();
    }
}

/// Match every node in `root` satisfying all set fields of `query`.
pub fn match_query_in_tree(root: &DesktopNode, query: &DesktopQuery) -> Vec<DesktopMatch> {
    let mut out = Vec::new();
    let mut path = Vec::new();
    visit_matches(root, query, &mut path, 0, &mut out);
    out
}

fn visit_matches(
    node: &DesktopNode,
    query: &DesktopQuery,
    path: &mut Vec<u32>,
    depth: u32,
    out: &mut Vec<DesktopMatch>,
) {
    if depth > MAX_UIA_TREE_DEPTH || out.len() >= MAX_UIA_MATCHES {
        return;
    }
    let win_ok = query
        .window_id
        .as_deref()
        .is_none_or(|w| node.window_id == w);
    let id_ok = query
        .identifier
        .as_deref()
        .is_none_or(|id| node.identifier.as_deref() == Some(id));
    let role_ok = query.role.as_deref().is_none_or(|r| node.role == r);
    let label_ok = query
        .label
        .as_deref()
        .is_none_or(|l| node.label.as_deref() == Some(l));

    if win_ok && id_ok && role_ok && label_ok {
        out.push(DesktopMatch {
            path: DesktopElementPath {
                pid: node.pid,
                window_id: node.window_id.clone(),
                index_path: path.clone(),
                identifier: node.identifier.clone(),
                role: Some(node.role.clone()),
                label: node.label.clone(),
            },
            node: node.clone(),
        });
    }
    if depth >= MAX_UIA_TREE_DEPTH || out.len() >= MAX_UIA_MATCHES {
        return;
    }
    for (idx, child) in node.children.iter().enumerate() {
        if out.len() >= MAX_UIA_MATCHES {
            break;
        }
        path.push(u32::try_from(idx).unwrap_or(u32::MAX));
        visit_matches(child, query, path, depth + 1, out);
        path.pop();
    }
}

#[cfg(test)]
mod tests {
    use browxai_desktop_protocol::{TreeScope, TruncationReason};

    use super::*;

    fn rect(w: f64, h: f64) -> NativeRect {
        NativeRect {
            x: 10.0,
            y: 20.0,
            width: w,
            height: h,
        }
    }

    fn sample_raw() -> RawUiaNode {
        RawUiaNode {
            class_name: "WindowsForms10.Window".to_string(),
            role: "Window".to_string(),
            is_dialog: true,
            automation_id: Some("MainForm".to_string()),
            name: Some("Fixture Form".to_string()),
            value: None,
            is_password: false,
            is_enabled: true,
            is_offscreen: false,
            has_keyboard_focus: true,
            rect: rect(400.0, 300.0),
            window_id: "9001".to_string(),
            pid: 42,
            children: vec![
                RawUiaNode {
                    class_name: "Edit".to_string(),
                    role: "Edit".to_string(),
                    is_dialog: false,
                    automation_id: Some("PasswordBox".to_string()),
                    name: Some("Password".to_string()),
                    value: Some("must-never-leak".to_string()),
                    is_password: true,
                    is_enabled: true,
                    is_offscreen: false,
                    has_keyboard_focus: false,
                    rect: rect(200.0, 24.0),
                    window_id: "9001".to_string(),
                    pid: 42,
                    children: vec![],
                },
                RawUiaNode {
                    class_name: "Button".to_string(),
                    role: "Button".to_string(),
                    is_dialog: false,
                    automation_id: Some("HiddenBtn".to_string()),
                    name: Some("Hidden".to_string()),
                    value: None,
                    is_password: false,
                    is_enabled: true,
                    is_offscreen: true,
                    has_keyboard_focus: false,
                    rect: rect(80.0, 24.0),
                    window_id: "9001".to_string(),
                    pid: 42,
                    children: vec![],
                },
                RawUiaNode {
                    class_name: "Button".to_string(),
                    role: "Button".to_string(),
                    is_dialog: false,
                    automation_id: Some("SubmitBtn".to_string()),
                    name: Some("Save".to_string()),
                    value: None,
                    is_password: false,
                    is_enabled: true,
                    is_offscreen: false,
                    has_keyboard_focus: false,
                    rect: rect(80.0, 24.0),
                    window_id: "9001".to_string(),
                    pid: 42,
                    children: vec![],
                },
            ],
        }
    }

    #[test]
    fn masks_password_fields_annotates_dialog_and_prunes_offscreen() {
        let budget = DesktopTreeBudget {
            max_nodes: 100,
            max_depth: 10,
            max_ms: 5_000,
            include_hidden: false,
            scope: TreeScope::Window,
        };
        let tree = build_tree_from_raw(&sample_raw(), &budget);
        assert_eq!(tree.root.subrole.as_deref(), Some("IsDialog"));
        assert_eq!(tree.nodes, 3);
        assert!(tree.truncated.is_none());
        assert_eq!(tree.root.children.len(), 2);

        let pwd = &tree.root.children[0];
        assert!(pwd.secure);
        assert_eq!(pwd.value.as_deref(), Some("<secure>"));
        assert!(!serde_json::to_string(&tree)
            .unwrap()
            .contains("must-never-leak"));
    }

    #[test]
    fn enforces_node_budget_and_finds_by_identifier() {
        let tight = DesktopTreeBudget {
            max_nodes: 2,
            max_depth: 10,
            max_ms: 5_000,
            include_hidden: false,
            scope: TreeScope::Window,
        };
        let trunc = build_tree_from_raw(&sample_raw(), &tight);
        assert_eq!(trunc.nodes, 2);
        assert_eq!(trunc.truncated.unwrap().reason, TruncationReason::Nodes);

        let full_budget = DesktopTreeBudget {
            max_nodes: 100,
            max_depth: 10,
            max_ms: 5_000,
            include_hidden: false,
            scope: TreeScope::Window,
        };
        let full = build_tree_from_raw(&sample_raw(), &full_budget);
        let hits = match_query_in_tree(
            &full.root,
            &DesktopQuery {
                pid: 42,
                window_id: Some("9001".to_string()),
                identifier: Some("SubmitBtn".to_string()),
                role: Some("Button".to_string()),
                label: None,
            },
        );
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path.index_path, vec![1]);
    }

    #[test]
    fn materialize_tree_from_walk_preserves_truncation_and_masks_passwords() {
        let tight = DesktopTreeBudget {
            max_nodes: 2,
            max_depth: 10,
            max_ms: 5_000,
            include_hidden: false,
            scope: TreeScope::Window,
        };
        let mut walk = WalkBudget::new(&tight);
        assert!(walk.try_visit(0));
        assert!(walk.try_visit(1));
        assert!(!walk.try_visit(1));

        let mut pruned = sample_raw();
        pruned.children.truncate(1);
        let tree = materialize_tree_from_walk(&pruned, &walk);
        assert_eq!(tree.nodes, 2);
        assert_eq!(
            tree.truncated.as_ref().map(|t| t.reason),
            Some(TruncationReason::Nodes)
        );
        assert!(tree.root.children[0].secure);
        assert_eq!(tree.root.children[0].value.as_deref(), Some("<secure>"));
    }

    /// `sample_raw` as a snapshot shows it. The offscreen button between the
    /// password field and "Save" is not in it.
    fn sample_tree(children: Vec<RawUiaNode>) -> DesktopTree {
        let raw = RawUiaNode {
            children,
            ..sample_raw()
        };
        let budget = DesktopTreeBudget {
            max_nodes: 100,
            max_depth: 10,
            max_ms: 5_000,
            include_hidden: false,
            scope: TreeScope::Window,
        };
        build_tree_from_raw(&raw, &budget)
    }

    fn element_path(index_path: &[u32], id: Option<&str>, label: &str) -> DesktopElementPath {
        DesktopElementPath {
            pid: 42,
            window_id: "9001".to_string(),
            index_path: index_path.to_vec(),
            identifier: id.map(ToOwned::to_owned),
            role: Some("Button".to_string()),
            label: Some(label.to_string()),
        }
    }

    fn located_label(tree: &DesktopTree, path: &DesktopElementPath) -> HelperResult<String> {
        let order = locate_in_tree(tree, path)?;
        let mut label = None;
        visit_in_order(&tree.root, &mut Vec::new(), &mut 0, &mut |at, node, _| {
            if at == order {
                label.clone_from(&node.label);
            }
        });
        Ok(label.unwrap())
    }

    #[test]
    fn an_index_path_counts_the_nodes_a_snapshot_shows() {
        let mut children = sample_raw().children;
        for child in &mut children {
            child.automation_id = None;
        }
        let tree = sample_tree(children);
        let save = element_path(&[1], None, "Save");
        assert_eq!(located_label(&tree, &save).unwrap(), "Save");
        // Every path `find` returns leads back to its own node.
        let any = DesktopQuery {
            pid: 42,
            window_id: None,
            identifier: None,
            role: None,
            label: None,
        };
        for (order, found) in match_query_in_tree(&tree.root, &any).iter().enumerate() {
            assert_eq!(locate_in_tree(&tree, &found.path).unwrap(), order);
        }
        for stale in [
            element_path(&[1], None, "Delete"),
            element_path(&[0], None, "Save"),
            element_path(&[2], None, "Save"),
        ] {
            let err = locate_in_tree(&tree, &stale).unwrap_err();
            assert_eq!(err.code, HelperError::stale_element("").code);
        }
    }

    #[test]
    fn a_shared_identifier_needs_role_and_label_to_name_one_element() {
        let button = |name: &str| RawUiaNode {
            automation_id: Some("DeleteButton".to_string()),
            name: Some(name.to_string()),
            ..sample_raw().children[2].clone()
        };
        let mut tree = sample_tree(vec![button("Delete A"), button("Delete B")]);
        // The element moved since the snapshot. Its identifier still finds it.
        let b = element_path(&[5], Some("DeleteButton"), "Delete B");
        assert_eq!(located_label(&tree, &b).unwrap(), "Delete B");
        let c = element_path(&[1], Some("DeleteButton"), "Delete C");
        assert!(locate_in_tree(&tree, &c).is_err());

        // A walk cut short vouches for it only where the snapshot had it.
        tree.truncated = Some(DesktopTruncation {
            reason: TruncationReason::Nodes,
            nodes: 3,
            ms: 1,
        });
        assert!(locate_in_tree(&tree, &b).is_err());
        let b = element_path(&[1], Some("DeleteButton"), "Delete B");
        assert_eq!(located_label(&tree, &b).unwrap(), "Delete B");

        let twins = sample_tree(vec![button("Delete"), button("Delete")]);
        let twin = element_path(&[1], Some("DeleteButton"), "Delete");
        assert!(locate_in_tree(&twins, &twin).is_err());
    }

    #[test]
    fn a_spent_time_budget_keeps_the_root_and_says_so() {
        let budget = DesktopTreeBudget {
            max_nodes: 100,
            max_depth: 10,
            max_ms: 1,
            include_hidden: false,
            scope: TreeScope::Window,
        };
        let mut walk = WalkBudget::new(&budget);
        std::thread::sleep(std::time::Duration::from_millis(5));
        assert!(admit_node(&mut walk, 0));
        assert!(!walk.can_descend(1));
        assert!(!admit_node(&mut walk, 1));

        let mut root = sample_raw();
        root.children.clear();
        let tree = materialize_tree_from_walk(&root, &walk);
        assert_eq!(tree.root.identifier.as_deref(), Some("MainForm"));
        let truncated = tree.truncated.unwrap();
        assert_eq!(truncated.reason, TruncationReason::Time);
        assert_eq!(truncated.nodes, 1);
    }

    #[test]
    fn enforces_hard_depth_cap_and_match_cap() {
        let mut deep = RawUiaNode {
            class_name: "Pane".to_string(),
            role: "Pane".to_string(),
            is_dialog: false,
            automation_id: None,
            name: None,
            value: None,
            is_password: false,
            is_enabled: true,
            is_offscreen: false,
            has_keyboard_focus: false,
            rect: rect(10.0, 10.0),
            window_id: "1".to_string(),
            pid: 42,
            children: vec![],
        };
        for _ in 0..(MAX_UIA_TREE_DEPTH + 10) {
            deep = RawUiaNode {
                children: vec![deep],
                ..sample_raw()
            };
        }
        let budget = DesktopTreeBudget {
            max_nodes: 500,
            max_depth: 64,
            max_ms: 5_000,
            include_hidden: true,
            scope: TreeScope::Window,
        };
        let walk = WalkBudget::new(&budget);
        let materialized = materialize_tree_from_walk(&deep, &walk);
        assert_eq!(materialized.nodes, MAX_UIA_TREE_DEPTH + 1);

        let mut cur = &materialized.root;
        let mut depth = 0u32;
        while let Some(next) = cur.children.first() {
            cur = next;
            depth += 1;
        }
        assert_eq!(depth, MAX_UIA_TREE_DEPTH);

        let wide_children: Vec<RawUiaNode> = (0..(MAX_UIA_MATCHES + 20))
            .map(|i| RawUiaNode {
                class_name: "Button".to_string(),
                role: "Button".to_string(),
                is_dialog: false,
                automation_id: Some(format!("b{i}")),
                name: Some("btn".to_string()),
                value: None,
                is_password: false,
                is_enabled: true,
                is_offscreen: false,
                has_keyboard_focus: false,
                rect: rect(10.0, 10.0),
                window_id: "1".to_string(),
                pid: 42,
                children: vec![],
            })
            .collect();
        let wide = RawUiaNode {
            children: wide_children,
            ..sample_raw()
        };
        let wide_tree = materialize_tree_from_walk(&wide, &walk);
        let matches = match_query_in_tree(
            &wide_tree.root,
            &DesktopQuery {
                pid: 42,
                window_id: Some("1".to_string()),
                identifier: None,
                role: Some("Button".to_string()),
                label: None,
            },
        );
        assert_eq!(matches.len(), MAX_UIA_MATCHES);
    }
}
