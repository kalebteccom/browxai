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

/// Hard walk ceilings enforced regardless of caller-supplied budgets.
pub const HARD_MAX_NODES: u32 = 10_000;
pub const HARD_MAX_DEPTH: u32 = 64;
pub const HARD_MAX_MS: u64 = 15_000;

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
            max_nodes: budget.max_nodes.clamp(1, HARD_MAX_NODES),
            max_depth: budget.max_depth.min(HARD_MAX_DEPTH),
            max_ms: budget.max_ms.clamp(1, HARD_MAX_MS),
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
#[allow(clippy::neg_cmp_op_on_partial_ord)]
pub fn should_prune(visible: bool, rect: NativeRect, include_hidden: bool) -> bool {
    if include_hidden {
        return false;
    }
    // Negated comparisons are intentional so NaN dimensions are pruned.
    !visible || !(rect.width > 0.0) || !(rect.height > 0.0)
}

/// Returns true when a raw platform role represents a secure password field
/// whose value must never be read or returned.
///
/// This is a secondary heuristic behind native platform password flags
/// (for example UIA `IsPassword` or AT-SPI2 password role/state flags).
pub fn is_secure_role(role: &str) -> bool {
    const SECURE_ROLES: &[&str] = &[
        "password text",
        "password",
        "password entry",
        "passwordfield",
        "axsecuretextfield",
    ];
    SECURE_ROLES.iter().any(|r| role.eq_ignore_ascii_case(r))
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
    fn clamps_budget_to_hard_ceilings() {
        let zero = WalkBudget::new(&test_budget(0, 0, 0));
        assert_eq!(zero.max_nodes, 1);
        assert_eq!(zero.max_depth, 0);
        assert_eq!(zero.max_ms, 1);

        let huge = WalkBudget::new(&test_budget(u32::MAX, u32::MAX, u64::MAX));
        assert_eq!(huge.max_nodes, HARD_MAX_NODES);
        assert_eq!(huge.max_depth, HARD_MAX_DEPTH);
        assert_eq!(huge.max_ms, HARD_MAX_MS);
    }

    #[test]
    fn prunes_nan_and_negative_dimensions_when_include_hidden_false() {
        let nan_w = NativeRect {
            x: 0.0,
            y: 0.0,
            width: f64::NAN,
            height: 10.0,
        };
        let nan_h = NativeRect {
            x: 0.0,
            y: 0.0,
            width: 10.0,
            height: f64::NAN,
        };
        let neg = NativeRect {
            x: 0.0,
            y: 0.0,
            width: -5.0,
            height: 10.0,
        };
        assert!(should_prune(true, nan_w, false));
        assert!(should_prune(true, nan_h, false));
        assert!(should_prune(true, neg, false));
        assert!(!should_prune(true, nan_w, true));
        assert!(!should_prune(true, nan_h, true));
    }

    #[test]
    fn detects_password_text_role() {
        for role in [
            "password text",
            "Password Text",
            "password",
            "PASSWORD",
            "password entry",
            "Password Entry",
            "passwordfield",
            "PasswordField",
            "axsecuretextfield",
            "AXSecureTextField",
        ] {
            assert!(is_secure_role(role), "expected secure role: {role}");
        }
        for safe in ["text", "password_hint", ""] {
            assert!(!is_secure_role(safe), "unexpected secure role: {safe}");
        }
    }
}
