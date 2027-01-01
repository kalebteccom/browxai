//! Pure Windows UIA tree materialization: applies `WalkBudget`, hidden
//! pruning, `IsDialog` subrole annotation, `IsPassword` secure-field masking,
//! and tree query matching. Tested on Linux CI without UIA.

use browxai_desktop_core::budget::should_prune;
use browxai_desktop_core::WalkBudget;
use browxai_desktop_protocol::{
    DesktopElementPath, DesktopMatch, DesktopNode, DesktopQuery, DesktopTree, DesktopTreeBudget,
    NativeRect,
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
        truncated: walk.truncation(),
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
    if !walk.try_visit(depth) {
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
