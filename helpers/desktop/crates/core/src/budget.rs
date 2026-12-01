//! Role-agnostic tree-walk budget tracker, visibility pruning, and secure-field
//! masking shared across backends.

use std::time::Instant;

use browxai_desktop_protocol::{
    DesktopTreeBudget, DesktopTruncation, NativeRect, TruncationReason,
};

/// Default walk ceilings from RFC 0016 section 3.3 / D15.
pub const DEFAULT_MAX_NODES: u32 = 1500;
pub const DEFAULT_MAX_DEPTH: u32 = 40;
pub const DEFAULT_MAX_MS: u64 = 2000;

/// Tracks node count, depth ceiling, and elapsed milliseconds for one tree walk.
#[derive(Debug)]
pub struct WalkBudget {
    started: Instant,
    max_nodes: u32,
    max_depth: u32,
    max_ms: u64,
    include_hidden: bool,
    nodes: u32,
    truncated: Option<TruncationReason>,
}

impl WalkBudget {
    pub fn new(budget: &DesktopTreeBudget) -> Self {
        Self {
            started: Instant::now(),
            max_nodes: budget.max_nodes.max(1),
            max_depth: budget.max_depth,
            max_ms: budget.max_ms.max(1),
            include_hidden: budget.include_hidden,
            nodes: 0,
            truncated: None,
        }
    }

    pub fn include_hidden(&self) -> bool {
        self.include_hidden
    }

    pub fn nodes(&self) -> u32 {
        self.nodes
    }

    pub fn elapsed_ms(&self) -> u64 {
        u64::try_from(self.started.elapsed().as_millis()).unwrap_or(u64::MAX)
    }

    /// Record visiting one node at `depth`. Returns `false` if a limit was hit
    /// and the caller must stop descending or adding further nodes.
    pub fn try_visit(&mut self, depth: u32) -> bool {
        if self.truncated.is_some() {
            return false;
        }
        if self.elapsed_ms() >= self.max_ms {
            self.truncated = Some(TruncationReason::Time);
            return false;
        }
        if self.nodes >= self.max_nodes {
            self.truncated = Some(TruncationReason::Nodes);
            return false;
        }
        if depth > self.max_depth {
            self.truncated = Some(TruncationReason::Depth);
            return false;
        }
        self.nodes += 1;
        true
    }

    /// Check whether descending to `child_depth` would exceed `max_depth`.
    pub fn can_descend(&mut self, child_depth: u32) -> bool {
        if self.truncated.is_some() {
            return false;
        }
        if self.elapsed_ms() >= self.max_ms {
            self.truncated = Some(TruncationReason::Time);
            return false;
        }
        if self.nodes >= self.max_nodes {
            self.truncated = Some(TruncationReason::Nodes);
            return false;
        }
        if child_depth > self.max_depth {
            self.truncated = Some(TruncationReason::Depth);
            return false;
        }
        true
    }

    pub fn truncation(&self) -> Option<DesktopTruncation> {
        self.truncated.map(|reason| DesktopTruncation {
            reason,
            nodes: self.nodes,
            ms: self.elapsed_ms(),
        })
    }
}

/// Returns true when a node should be pruned from the tree.
/// The root window node is never pruned by callers.
pub fn should_prune(visible: bool, rect: NativeRect, include_hidden: bool) -> bool {
    if include_hidden {
        return false;
    }
    !visible || rect.width <= 0.0 || rect.height <= 0.0
}

/// Returns true when a raw platform role represents a secure password field
/// whose value must never be read or returned.
pub fn is_secure_role(role: &str) -> bool {
    role.eq_ignore_ascii_case("password text")
}

#[cfg(test)]
mod tests {
    use browxai_desktop_protocol::TreeScope;

    use super::*;

    fn test_budget(max_nodes: u32, max_depth: u32, max_ms: u64) -> DesktopTreeBudget {
        DesktopTreeBudget {
            max_nodes,
            max_depth,
            max_ms,
            include_hidden: false,
            scope: TreeScope::Window,
        }
    }

    #[test]
    fn stops_at_node_limit() {
        let mut b = WalkBudget::new(&test_budget(2, 10, 5_000));
        assert!(b.try_visit(0));
        assert!(b.try_visit(1));
        assert!(!b.try_visit(1));
        let t = b.truncation().expect("truncated");
        assert_eq!(t.reason, TruncationReason::Nodes);
        assert_eq!(t.nodes, 2);
    }

    #[test]
    fn stops_at_depth_limit() {
        let mut b = WalkBudget::new(&test_budget(100, 1, 5_000));
        assert!(b.try_visit(0));
        assert!(b.try_visit(1));
        assert!(!b.can_descend(2));
        assert_eq!(b.truncation().unwrap().reason, TruncationReason::Depth);
    }

    #[test]
    fn prunes_hidden_or_zero_size_when_include_hidden_false() {
        let zero = NativeRect {
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 10.0,
        };
        let non_zero = NativeRect {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: 10.0,
        };
        assert!(should_prune(true, zero, false));
        assert!(should_prune(false, non_zero, false));
        assert!(!should_prune(true, non_zero, false));
        assert!(!should_prune(false, zero, true));
    }

    #[test]
    fn detects_password_text_role() {
        assert!(is_secure_role("password text"));
        assert!(is_secure_role("Password Text"));
        assert!(!is_secure_role("text"));
    }
}
