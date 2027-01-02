//! AT-SPI2 over D-Bus client for Linux accessibility trees, queries, actions,
//! and editable text (RFC 0016 section 7.1).

use std::collections::{HashMap, HashSet};
use std::hash::Hash;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use zbus::{Message, OwnedObjectPath, OwnedVariant};

use browxai_desktop_core::budget::{is_secure_role, should_prune, WalkBudget};
use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopApp, DesktopElementAction, DesktopElementPath, DesktopForeground, DesktopHit,
    DesktopMatch, DesktopNode, DesktopQuery, DesktopTree, DesktopTreeBudget, DesktopTruncation,
    DesktopWindow, NativePoint, NativeRect, TreeScope, TruncationReason, DESKTOP_APP_HIGH_REACH,
    DESKTOP_POINT_NOT_IN_TARGET, DESKTOP_SECURE_FIELD, DESKTOP_WINDOW_NOT_FOUND,
    LINUX_APP_ACTION_UNSUPPORTED, LINUX_APP_NO_ACCESSIBILITY, LINUX_APP_NO_ATSPI_BUS,
    LINUX_APP_WAYLAND_FOREGROUND_UNAVAILABLE,
};

use crate::bus::{is_timeout, is_transport_closed, Connection};
use crate::proc::{identity_for_pid, is_protected_linux_system_surface};

/// Prefix used for AT-SPI2-backed window identifiers on Wayland sessions.
pub const ATSPI_WINDOW_ID_PREFIX: &str = "atspi:";

const REGISTRY_BUS: &str = "org.a11y.atspi.Registry";
const REGISTRY_ROOT: &str = "/org/a11y/atspi/accessible/root";
const IFACE_ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
const IFACE_APPLICATION: &str = "org.a11y.atspi.Application";
const IFACE_COMPONENT: &str = "org.a11y.atspi.Component";
const IFACE_ACTION: &str = "org.a11y.atspi.Action";
const IFACE_TEXT: &str = "org.a11y.atspi.Text";
const IFACE_EDITABLE_TEXT: &str = "org.a11y.atspi.EditableText";
const IFACE_PROPS: &str = "org.freedesktop.DBus.Properties";

// Standard AT-SPI2 AtspiStateType bit indices (atspi/atspi-constants.h).
const STATE_ACTIVE: u32 = 1; // ATSPI_STATE_ACTIVE
const STATE_ENABLED: u32 = 8; // ATSPI_STATE_ENABLED
const STATE_FOCUSED: u32 = 12; // ATSPI_STATE_FOCUSED (bit 11 is FOCUSABLE)
const STATE_ICONIFIED: u32 = 15; // ATSPI_STATE_ICONIFIED
const STATE_SELECTED: u32 = 23; // ATSPI_STATE_SELECTED
const STATE_SENSITIVE: u32 = 24; // ATSPI_STATE_SENSITIVE
const STATE_SHOWING: u32 = 25; // ATSPI_STATE_SHOWING
const STATE_VISIBLE: u32 = 30; // ATSPI_STATE_VISIBLE

/// `ATSPI_ROLE_PASSWORD_TEXT`, and the role name this module gives it.
const ROLE_PASSWORD_TEXT: u32 = 40;
const PASSWORD_TEXT: &str = "password text";
/// The role names that may be a password field's when `GetRole` does not say.
const TEXT_ENTRY_ROLES: [&str; 3] = ["text", "text box", "entry"];

const MAX_SECURE_FOCUS_SCAN_NODES: usize = 4096;
const MAX_SECURE_FOCUS_SCAN_TIME: Duration = Duration::from_secs(3);
const MAX_IDENTIFIER_SCAN_NODES: usize = 4096;
const MAX_IDENTIFIER_SCAN_TIME: Duration = Duration::from_secs(3);
const MAX_INDEX_PATH_SCAN_TIME: Duration = Duration::from_secs(3);
const MAX_ELEMENT_INDEX_PATH_LEN: usize = 64;
const MAX_WINDOW_GEOM_MATCH_DIST: f64 = 64.0;
const MAX_VALUE_CHARS: i32 = 4096;
const HARD_MAX_TREE_NODES: u32 = 10_000;
const HARD_MAX_TREE_DEPTH: u32 = 64;
const HARD_MAX_TREE_MS: u64 = 15_000;
const MAX_INSPECTED_NODES_CEILING: usize = 40_000;

type ObjRef = (String, OwnedObjectPath);

struct WalkState {
    budget: WalkBudget,
    visited: HashSet<(String, String)>,
    inspected: usize,
    max_inspected: usize,
    hit_inspected_cap: bool,
}

impl WalkState {
    fn new(budget: &DesktopTreeBudget) -> Self {
        let clamped = clamp_tree_budget(budget);
        let max_inspected = (clamped.max_nodes.max(1) as usize)
            .saturating_mul(4)
            .min(MAX_INSPECTED_NODES_CEILING);
        Self {
            budget: WalkBudget::new(&clamped),
            visited: HashSet::new(),
            inspected: 0,
            max_inspected,
            hit_inspected_cap: false,
        }
    }
}

pub struct AtSpiClient {
    conn: Connection,
    broken: AtomicBool,
}

impl AtSpiClient {
    #[cfg(test)]
    pub(crate) fn over(conn: Connection) -> Self {
        Self {
            conn,
            broken: AtomicBool::new(false),
        }
    }

    pub fn is_broken(&self) -> bool {
        self.broken.load(Ordering::Acquire)
    }

    /// Call `method` on the accessibility bus. The outer `Err` is an unanswered call or
    /// fatal transport loss, which every caller must pass on: it ends the whole operation
    /// at the first one. The inner result is the peer's own answer, which callers may
    /// treat as an optional attribute.
    fn call<B>(
        &self,
        bus: &str,
        path: &str,
        iface: &str,
        method: &str,
        body: &B,
    ) -> HelperResult<zbus::Result<Message>>
    where
        B: serde::ser::Serialize + zbus::DynamicType,
    {
        match self
            .conn
            .call_method(Some(bus), path, Some(iface), method, body)
        {
            Err(err) if is_transport_closed(&err) => {
                self.broken.store(true, Ordering::Release);
                Err(HelperError::refused(
                    LINUX_APP_NO_ATSPI_BUS,
                    format!("AT-SPI2 bus connection lost during {method} on {bus}{path}: {err}"),
                ))
            }
            Err(err) if is_timeout(&err) => Err(HelperError::refused(
                LINUX_APP_NO_ACCESSIBILITY,
                format!("{method} on {bus}{path} got no reply in time; refusing."),
            )),
            reply => Ok(reply),
        }
    }

    /// Discover the AT-SPI2 accessibility bus via the session bus and connect.
    pub fn connect() -> HelperResult<Self> {
        let session = Connection::session().map_err(|err| {
            HelperError::refused(
                LINUX_APP_NO_ATSPI_BUS,
                format!("cannot connect to D-Bus session bus: {err}"),
            )
        })?;
        let reply = session
            .call_method(
                Some("org.a11y.Bus"),
                "/org/a11y/bus",
                Some("org.a11y.Bus"),
                "GetAddress",
                &(),
            )
            .map_err(|err| {
                HelperError::refused(
                    LINUX_APP_NO_ATSPI_BUS,
                    format!("org.a11y.Bus.GetAddress failed (is at-spi2-core running?): {err}"),
                )
            })?;
        let address: String = reply.body().deserialize().map_err(|err| {
            HelperError::refused(
                LINUX_APP_NO_ATSPI_BUS,
                format!("invalid accessibility bus address: {err}"),
            )
        })?;
        if address.trim().is_empty() {
            return Err(HelperError::refused(
                LINUX_APP_NO_ATSPI_BUS,
                "org.a11y.Bus.GetAddress returned an empty address.",
            ));
        }
        let conn = Connection::address(address.as_str()).map_err(|err| {
            HelperError::refused(
                LINUX_APP_NO_ATSPI_BUS,
                format!("failed to connect to AT-SPI2 bus: {err}"),
            )
        })?;
        Ok(Self {
            conn,
            broken: AtomicBool::new(false),
        })
    }

    /// List accessible applications with their `exe:` identity and PID.
    pub fn apps(&self, frontmost_pid: u32) -> HelperResult<Vec<DesktopApp>> {
        let children = self.get_children(REGISTRY_BUS, REGISTRY_ROOT)?;
        let mut out = Vec::new();
        for (bus_name, path) in children {
            let Ok(pid) = self.try_pid_for_bus(&bus_name)? else {
                continue;
            };
            let Some(identity) = identity_for_pid(pid) else {
                continue;
            };
            let name = self
                .get_string_prop(&bus_name, path.as_str(), IFACE_ACCESSIBLE, "Name")?
                .unwrap_or_default();
            out.push(DesktopApp {
                identity,
                pid,
                name,
                frontmost: pid == frontmost_pid,
                started: None,
            });
        }
        Ok(out)
    }

    /// List top-level accessible windows for `pid` (used on Wayland where X11
    /// `_NET_CLIENT_LIST` does not see native Wayland surfaces).
    pub fn windows_for_pid(&self, pid: u32) -> HelperResult<Vec<DesktopWindow>> {
        let (app_bus, app_path) = self.find_app_root(pid)?;
        let children = self.get_children(&app_bus, app_path.as_str())?;
        let mut out = Vec::with_capacity(children.len());
        for (bus, path) in children {
            let states = self.get_states(&bus, path.as_str())?;
            let title = self
                .get_string_prop(&bus, path.as_str(), IFACE_ACCESSIBLE, "Name")?
                .unwrap_or_default();
            let frame = self.get_extents(&bus, path.as_str())?;
            let focused = has_state(&states, STATE_ACTIVE) || has_state(&states, STATE_FOCUSED);
            let on_screen = has_state(&states, STATE_SHOWING) || has_state(&states, STATE_VISIBLE);
            let minimized = has_state(&states, STATE_ICONIFIED);
            out.push(DesktopWindow {
                window_id: format!("{ATSPI_WINDOW_ID_PREFIX}{}", path.as_str()),
                pid,
                title,
                frame,
                on_screen,
                focused,
                minimized,
            });
        }
        Ok(out)
    }

    /// Determine the frontmost window from AT-SPI2 `STATE_ACTIVE` on Wayland
    /// (RFC 0016 section 7.2). Fails closed with
    /// `linux-app-wayland-foreground-unavailable` if no window is active or if
    /// active state is ambiguous across different processes.
    pub fn frontmost(&self) -> HelperResult<DesktopForeground> {
        let apps = self.get_children(REGISTRY_BUS, REGISTRY_ROOT)?;
        let mut active: Option<DesktopForeground> = None;
        for (app_bus, app_path) in apps {
            let Ok(pid) = self.try_pid_for_bus(&app_bus)? else {
                continue;
            };
            let Ok(windows) = self.try_get_children(&app_bus, app_path.as_str())? else {
                continue;
            };
            for (win_bus, win_path) in windows {
                let states = self.get_states(&win_bus, win_path.as_str())?;
                if !has_state(&states, STATE_ACTIVE) {
                    continue;
                }
                let candidate = DesktopForeground {
                    pid,
                    identity: identity_for_pid(pid),
                    focused_window_id: Some(format!(
                        "{ATSPI_WINDOW_ID_PREFIX}{}",
                        win_path.as_str()
                    )),
                };
                merge_active_window(&mut active, candidate)?;
            }
        }
        active.ok_or_else(|| {
            HelperError::refused(
                LINUX_APP_WAYLAND_FOREGROUND_UNAVAILABLE,
                "AT-SPI2 reported no active top-level window on Wayland; cannot verify foreground fence (G5).",
            )
        })
    }

    /// Hit-test a screen point on Wayland using AT-SPI2 `Component.GetAccessibleAtPoint`
    /// (coord_type = 0, screen coordinates) on the currently active top-level window
    /// (RFC 0016 section 7.2). Note: `NotifyPointerMotionAbsolute` dispatches in
    /// ScreenCast stream-local coordinates, which align with screen coordinates for a
    /// full-monitor stream (coordinate alignment across multi-monitor/window streams is
    /// still unverified on a live Wayland compositor). Fails closed (`pid: 0`) when no
    /// accessible node answers at the point.
    pub fn hit_test(&self, point: NativePoint) -> HelperResult<DesktopHit> {
        let fg = self.frontmost()?;
        let Some(focused_id) = fg.focused_window_id.as_deref() else {
            return Ok(DesktopHit {
                pid: 0,
                window_id: None,
                role: None,
            });
        };
        let (app_bus, app_path) = self.find_app_root(fg.pid)?;
        let win_ref = self.find_window_root(&app_bus, app_path.as_str(), focused_id, &[])?;
        let (x, y) = point_to_i32(point)?;
        let hit_ref = self
            .call(
                &win_ref.0,
                win_ref.1.as_str(),
                IFACE_COMPONENT,
                "GetAccessibleAtPoint",
                &(x, y, 0u32),
            )?
            .ok()
            .and_then(|r| r.body().deserialize::<ObjRef>().ok());
        match hit_ref {
            Some((bus, path))
                if !bus.is_empty()
                    && !path.as_str().is_empty()
                    && path.as_str() != "/org/a11y/atspi/null" =>
            {
                let role = self.get_role_name(&bus, path.as_str())?;
                Ok(DesktopHit {
                    pid: fg.pid,
                    window_id: Some(focused_id.to_string()),
                    role,
                })
            }
            _ => Ok(DesktopHit {
                pid: 0,
                window_id: None,
                role: None,
            }),
        }
    }

    /// Check whether any currently focused node in `(pid, window_id)` has a
    /// secure password role (RFC 0016 G10). Fails closed when AT-SPI2 cannot
    /// be queried, when a focused node's role cannot be read, or when the scan
    /// reaches `MAX_SECURE_FOCUS_SCAN_NODES` before finishing the tree.
    pub fn focused_node_is_secure(
        &self,
        pid: u32,
        window_id: &str,
        x11_windows: &[DesktopWindow],
    ) -> HelperResult<bool> {
        let (app_bus, app_path) = self.find_app_root(pid)?;
        let win_ref = self.find_window_root(&app_bus, app_path.as_str(), window_id, x11_windows)?;
        scan_secure_focus(
            win_ref,
            MAX_SECURE_FOCUS_SCAN_NODES,
            Instant::now() + MAX_SECURE_FOCUS_SCAN_TIME,
            |(bus, path)| self.try_get_states(bus, path.as_str()),
            |(bus, path)| self.get_role_name(bus, path.as_str()),
            |(bus, path)| self.get_children(bus, path.as_str()),
        )
    }

    /// Verify a Wayland `atspi:<path>` window exists and does not belong to a
    /// G9 protected system/portal/polkit surface before allowing capture.
    pub fn verify_wayland_window_for_capture(&self, window_id: &str) -> HelperResult<u32> {
        let target_path = window_id
            .strip_prefix(ATSPI_WINDOW_ID_PREFIX)
            .ok_or_else(|| {
                HelperError::refused(
                    DESKTOP_WINDOW_NOT_FOUND,
                    format!("invalid Wayland window id {window_id:?}."),
                )
            })?;
        let apps = self.get_children(REGISTRY_BUS, REGISTRY_ROOT)?;
        for (app_bus, app_path) in apps {
            let Ok(pid) = self.try_pid_for_bus(&app_bus)? else {
                continue;
            };
            let Ok(windows) = self.try_get_children(&app_bus, app_path.as_str())? else {
                continue;
            };
            if windows.iter().any(|(_, p)| p.as_str() == target_path) {
                match crate::proc::check_protected_pid(pid) {
                    Ok(true) => {
                        return Err(HelperError::refused(
                            DESKTOP_APP_HIGH_REACH,
                            "refusing to capture a protected Linux system or portal surface (G9).",
                        ));
                    }
                    Ok(false) => {}
                    Err(kind) => {
                        return Err(HelperError::refused(
                            DESKTOP_APP_HIGH_REACH,
                            format!(
                                "cannot verify executable identity for pid {pid} ({kind:?}); refusing capture (G9)."
                            ),
                        ));
                    }
                }
                if identity_for_pid(pid)
                    .as_deref()
                    .is_some_and(is_protected_linux_system_surface)
                {
                    return Err(HelperError::refused(
                        DESKTOP_APP_HIGH_REACH,
                        "refusing to capture a protected Linux system or portal surface (G9).",
                    ));
                }
                return Ok(pid);
            }
        }
        Err(HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("no accessible Wayland window matched {window_id:?}."),
        ))
    }

    /// Walk the AT-SPI2 accessibility tree for `pid` / `window_id` within `budget`.
    pub fn tree(
        &self,
        pid: u32,
        window_id: &str,
        budget: &DesktopTreeBudget,
        x11_windows: &[DesktopWindow],
    ) -> HelperResult<DesktopTree> {
        let (app_bus, app_path) = self.find_app_root(pid)?;
        let toolkit = self
            .get_string_prop(
                &app_bus,
                app_path.as_str(),
                IFACE_APPLICATION,
                "ToolkitName",
            )?
            .unwrap_or_else(|| "at-spi".to_string());
        let mut state = WalkState::new(budget);

        let root = match budget.scope {
            TreeScope::Window => {
                let win_ref =
                    self.find_window_root(&app_bus, app_path.as_str(), window_id, x11_windows)?;
                self.walk_node(
                    &win_ref.0,
                    win_ref.1.as_str(),
                    pid,
                    window_id,
                    &toolkit,
                    0,
                    true,
                    &mut state,
                )?
                .ok_or_else(|| {
                    HelperError::refused(
                        LINUX_APP_NO_ACCESSIBILITY,
                        "target window exposed an empty accessibility node.",
                    )
                })?
            }
            TreeScope::App => self
                .walk_node(
                    &app_bus,
                    app_path.as_str(),
                    pid,
                    window_id,
                    &toolkit,
                    0,
                    true,
                    &mut state,
                )?
                .ok_or_else(|| {
                    HelperError::refused(
                        LINUX_APP_NO_ACCESSIBILITY,
                        "target app exposed an empty accessibility tree.",
                    )
                })?,
        };

        let truncated = state.budget.truncation().or_else(|| {
            state.hit_inspected_cap.then(|| DesktopTruncation {
                reason: TruncationReason::Nodes,
                nodes: state.budget.nodes(),
                ms: state.budget.elapsed_ms(),
            })
        });

        Ok(DesktopTree {
            root,
            nodes: state.budget.nodes(),
            ms: state.budget.elapsed_ms(),
            truncated,
        })
    }

    /// Query matching nodes inside `query.pid`'s tree.
    pub fn find(
        &self,
        query: &DesktopQuery,
        x11_windows: &[DesktopWindow],
    ) -> HelperResult<Vec<DesktopMatch>> {
        let window_id = query
            .window_id
            .clone()
            .or_else(|| x11_windows.first().map(|w| w.window_id.clone()))
            .unwrap_or_default();
        let budget = DesktopTreeBudget {
            max_nodes: browxai_desktop_core::budget::DEFAULT_MAX_NODES,
            max_depth: browxai_desktop_core::budget::DEFAULT_MAX_DEPTH,
            max_ms: browxai_desktop_core::budget::DEFAULT_MAX_MS,
            include_hidden: false,
            scope: if query.window_id.is_some() {
                TreeScope::Window
            } else {
                TreeScope::App
            },
        };
        let tree = self.tree(query.pid, &window_id, &budget, x11_windows)?;
        let mut matches = Vec::new();
        let mut index_path = Vec::new();
        collect_matches(&tree.root, query, &window_id, &mut index_path, &mut matches);
        Ok(matches)
    }

    /// Perform an AT-SPI2 element action (`Action.DoAction`, `Component.GrabFocus`,
    /// or `Component.ScrollTo`).
    pub fn act(
        &self,
        path: &DesktopElementPath,
        action: DesktopElementAction,
        x11_windows: &[DesktopWindow],
    ) -> HelperResult<()> {
        let (bus, obj) = self.resolve_element(path, x11_windows)?;
        match action {
            DesktopElementAction::Focus => {
                let ok: bool = self
                    .call(&bus, obj.as_str(), IFACE_COMPONENT, "GrabFocus", &())?
                    .and_then(|r| r.body().deserialize())
                    .unwrap_or(false);
                if !ok {
                    return Err(HelperError::refused(
                        LINUX_APP_ACTION_UNSUPPORTED,
                        "element refused Component.GrabFocus.",
                    ));
                }
                Ok(())
            }
            DesktopElementAction::ScrollToVisible => {
                let ok: bool = self
                    .call(&bus, obj.as_str(), IFACE_COMPONENT, "ScrollTo", &(0u32,))?
                    .and_then(|r| r.body().deserialize())
                    .map_err(|err| {
                        HelperError::refused(
                            LINUX_APP_ACTION_UNSUPPORTED,
                            format!("Component.ScrollTo failed: {err}"),
                        )
                    })?;
                if !ok {
                    return Err(HelperError::refused(
                        LINUX_APP_ACTION_UNSUPPORTED,
                        "element refused Component.ScrollTo.",
                    ));
                }
                Ok(())
            }
            other => {
                let actions = self.get_actions(&bus, obj.as_str())?;
                let idx = pick_action_index(&actions, other).ok_or_else(|| {
                    HelperError::refused(
                        LINUX_APP_ACTION_UNSUPPORTED,
                        format!("element exposes no AT-SPI action for {other:?}."),
                    )
                })?;
                let ok: bool = self
                    .call(&bus, obj.as_str(), IFACE_ACTION, "DoAction", &(idx,))?
                    .and_then(|r| r.body().deserialize())
                    .map_err(|err| {
                        HelperError::refused(
                            LINUX_APP_ACTION_UNSUPPORTED,
                            format!("Action.DoAction({idx}) failed: {err}"),
                        )
                    })?;
                if !ok {
                    return Err(HelperError::refused(
                        LINUX_APP_ACTION_UNSUPPORTED,
                        format!("Action.DoAction({idx}) returned false."),
                    ));
                }
                Ok(())
            }
        }
    }

    /// Set text contents through `EditableText.SetTextContents`, refusing
    /// password fields (`desktop-secure-field`).
    pub fn set_value(
        &self,
        path: &DesktopElementPath,
        text: &str,
        x11_windows: &[DesktopWindow],
    ) -> HelperResult<()> {
        let (bus, obj) = self.resolve_element(path, x11_windows)?;
        let Some(role) = self.get_role_name(&bus, obj.as_str())? else {
            return Err(HelperError::refused(
                DESKTOP_SECURE_FIELD,
                "cannot read the element's role; refusing to set its value (G10).",
            ));
        };
        if is_secure_role(&role) {
            return Err(HelperError::secure_field());
        }
        let ok: bool = self
            .call(
                &bus,
                obj.as_str(),
                IFACE_EDITABLE_TEXT,
                "SetTextContents",
                &(text,),
            )?
            .and_then(|r| r.body().deserialize())
            .map_err(|err| {
                HelperError::refused(
                    LINUX_APP_ACTION_UNSUPPORTED,
                    format!("EditableText.SetTextContents failed: {err}"),
                )
            })?;
        if !ok {
            return Err(HelperError::refused(
                LINUX_APP_ACTION_UNSUPPORTED,
                "EditableText.SetTextContents returned false.",
            ));
        }
        Ok(())
    }

    fn resolve_element(
        &self,
        path: &DesktopElementPath,
        x11_windows: &[DesktopWindow],
    ) -> HelperResult<ObjRef> {
        if path.index_path.len() > MAX_ELEMENT_INDEX_PATH_LEN {
            return Err(HelperError::stale_element(format!(
                "element index_path length {} exceeds maximum {MAX_ELEMENT_INDEX_PATH_LEN}.",
                path.index_path.len()
            )));
        }
        let (app_bus, app_path) = self.find_app_root(path.pid)?;
        let win_ref =
            self.find_window_root(&app_bus, app_path.as_str(), &path.window_id, x11_windows)?;

        // Tier-1 identifier re-resolution (RFC 0016 section 3.2): if the caller
        // supplied an accessible id, resolve by id first and refuse 0, >1, or
        // truncated/timed-out scans.
        if let Some(target_id) = path.identifier.as_deref() {
            let hits = scan_by_identifier(
                win_ref,
                target_id,
                browxai_desktop_core::budget::DEFAULT_MAX_DEPTH,
                MAX_IDENTIFIER_SCAN_NODES,
                Instant::now() + MAX_IDENTIFIER_SCAN_TIME,
                |bus, obj_path| self.get_identifier(bus, obj_path),
                |bus, obj_path| self.try_get_children(bus, obj_path),
            )?;
            return match hits.len() {
                0 => Err(HelperError::stale_element(format!(
                    "no element with identifier {target_id:?} in window {}.",
                    path.window_id
                ))),
                1 => Ok(hits.into_iter().next().unwrap()),
                n => Err(HelperError::stale_element(format!(
                    "{n} elements matched identifier {target_id:?} in window {}; expected 1.",
                    path.window_id
                ))),
            };
        }

        // An empty path is the window itself.
        if path.index_path.is_empty() {
            return Ok(win_ref);
        }
        let deadline = Instant::now() + MAX_INDEX_PATH_SCAN_TIME;
        let mut current = win_ref;
        for &child_idx in &path.index_path {
            current = self.nth_listed_child(&current, child_idx, deadline)?;
        }
        if let Some(role) = path.role.as_deref() {
            let (bus, obj) = (current.0.as_str(), current.1.as_str());
            let live_role = self.get_role_name(bus, obj)?;
            let live_label = self.get_label(bus, obj)?;
            if live_role.as_deref().unwrap_or("unknown") != role || live_label != path.label {
                return Err(HelperError::stale_element(
                    "the element at this path no longer has the role and label of the snapshot.",
                ));
            }
        }
        Ok(current)
    }

    /// The child a snapshot lists at `index` under `parent`. A snapshot leaves hidden
    /// children out, so they are not counted here either.
    fn nth_listed_child(
        &self,
        parent: &ObjRef,
        index: u32,
        deadline: Instant,
    ) -> HelperResult<ObjRef> {
        let mut left = index;
        for child in self.get_children(&parent.0, parent.1.as_str())? {
            if Instant::now() >= deadline {
                return Err(HelperError::stale_element(
                    "resolving the element path took too long.",
                ));
            }
            let states = self.get_states(&child.0, child.1.as_str())?;
            let rect = self.get_extents(&child.0, child.1.as_str())?;
            if should_prune(is_visible(&states), rect, false) {
                continue;
            }
            if left == 0 {
                return Ok(child);
            }
            left -= 1;
        }
        Err(HelperError::stale_element(format!(
            "element index {index} out of bounds while resolving path."
        )))
    }

    fn find_app_root(&self, pid: u32) -> HelperResult<ObjRef> {
        let children = self.get_children(REGISTRY_BUS, REGISTRY_ROOT)?;
        for (bus, path) in children {
            if self.try_pid_for_bus(&bus)?.ok() == Some(pid) {
                return Ok((bus, path));
            }
        }
        Err(HelperError::refused(
            LINUX_APP_NO_ACCESSIBILITY,
            format!(
                "pid {pid} exported no AT-SPI2 accessibility tree. Ensure ATK/AT-SPI is enabled (for Qt set QT_LINUX_ACCESSIBILITY_ALWAYS_ON=1; for Electron apps use the electron engine)."
            ),
        ))
    }

    fn find_window_root(
        &self,
        app_bus: &str,
        app_path: &str,
        window_id: &str,
        x11_windows: &[DesktopWindow],
    ) -> HelperResult<ObjRef> {
        let windows = self.get_children(app_bus, app_path)?;
        if windows.is_empty() {
            return Err(HelperError::refused(
                LINUX_APP_NO_ACCESSIBILITY,
                "target application exposed no top-level accessible windows.",
            ));
        }
        if let Some(atspi_path) = window_id.strip_prefix(ATSPI_WINDOW_ID_PREFIX) {
            return windows
                .into_iter()
                .find(|(_, path)| path.as_str() == atspi_path)
                .ok_or_else(|| {
                    HelperError::refused(
                        DESKTOP_WINDOW_NOT_FOUND,
                        format!("no accessible window matched {window_id:?}."),
                    )
                });
        }
        let target_x11 = x11_windows.iter().find(|w| w.window_id == window_id);
        if let Some(xw) = target_x11 {
            // Prefer exact title match against the X11 window title.
            if !xw.title.is_empty() {
                let mut same_title = Vec::new();
                for cand in &windows {
                    let name = self
                        .get_string_prop(&cand.0, cand.1.as_str(), IFACE_ACCESSIBLE, "Name")?
                        .unwrap_or_default();
                    if name == xw.title {
                        same_title.push(cand.clone());
                    }
                }
                if same_title.len() > 1 {
                    return self.pick_same_title(same_title, xw);
                }
                if let Some(only) = same_title.pop() {
                    return Ok(only);
                }
            }
            // Fall back to closest bounding-box geometry match.
            let mut best: Option<(f64, ObjRef)> = None;
            for cand in &windows {
                let dist = frame_distance(self.get_extents(&cand.0, cand.1.as_str())?, xw.frame);
                if best.as_ref().is_none_or(|(b, _)| dist < *b) {
                    best = Some((dist, cand.clone()));
                }
            }
            if let Some((dist, matched)) = best {
                if dist <= MAX_WINDOW_GEOM_MATCH_DIST {
                    return Ok(matched);
                }
            }
        }
        Err(HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("no accessible window matched {window_id:?}."),
        ))
    }

    /// The accessible window for `xw` among several with its title.
    fn pick_same_title(
        &self,
        mut windows: Vec<ObjRef>,
        xw: &DesktopWindow,
    ) -> HelperResult<ObjRef> {
        let mut seen = Vec::with_capacity(windows.len());
        for (bus, path) in &windows {
            let active = has_state(&self.get_states(bus, path.as_str())?, STATE_ACTIVE);
            let dist = frame_distance(self.get_extents(bus, path.as_str())?, xw.frame);
            seen.push((active, dist));
        }
        match index_of_same_title(xw.focused, &seen) {
            Some(idx) => Ok(windows.swap_remove(idx)),
            None => Err(HelperError::refused(
                DESKTOP_WINDOW_NOT_FOUND,
                format!(
                    "{} windows of the application share the title and place of window {}, so its accessible window cannot be told apart. Ask the person to move one of them.",
                    windows.len(),
                    xw.window_id
                ),
            )),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn walk_node(
        &self,
        bus: &str,
        path: &str,
        pid: u32,
        window_id: &str,
        toolkit: &str,
        depth: u32,
        is_root: bool,
        state: &mut WalkState,
    ) -> HelperResult<Option<DesktopNode>> {
        if !state.visited.insert((bus.to_string(), path.to_string())) {
            return Ok(None);
        }
        if state.inspected >= state.max_inspected {
            state.hit_inspected_cap = true;
            return Ok(None);
        }
        if !state.budget.can_descend(depth) {
            return Ok(None);
        }
        state.inspected += 1;

        let states = self.get_states(bus, path)?;
        let rect = self.get_extents(bus, path)?;
        let visible = is_visible(&states);
        if !is_root && should_prune(visible, rect, state.budget.include_hidden()) {
            return Ok(None);
        }
        if !state.budget.try_visit(depth) {
            return Ok(None);
        }

        let role = self
            .get_role_name(bus, path)?
            .unwrap_or_else(|| "unknown".to_string());
        let secure = is_secure_role(&role);
        let label = self.get_label(bus, path)?;
        let identifier = self.get_identifier(bus, path)?;
        // RFC 0016 section 9: never read Text or Value on a `password text` node.
        let value = if secure {
            Some("<secure>".to_string())
        } else {
            self.read_value(bus, path, &role)?
        };
        let enabled = has_state(&states, STATE_ENABLED) || has_state(&states, STATE_SENSITIVE);
        let focused = if has_state(&states, STATE_FOCUSED) {
            Some(true)
        } else {
            None
        };
        let selected = if has_state(&states, STATE_SELECTED) {
            Some(true)
        } else {
            None
        };

        let mut children = Vec::new();
        if let Ok(raw_children) = self.try_get_children(bus, path)? {
            let next_depth = depth.saturating_add(1);
            for (cbus, cpath) in raw_children {
                if state.inspected >= state.max_inspected {
                    state.hit_inspected_cap = true;
                    break;
                }
                if !state.budget.can_descend(next_depth) {
                    break;
                }
                if let Some(child_node) = self.walk_node(
                    &cbus,
                    cpath.as_str(),
                    pid,
                    window_id,
                    toolkit,
                    next_depth,
                    false,
                    state,
                )? {
                    children.push(child_node);
                }
            }
        }

        Ok(Some(DesktopNode {
            node_type: toolkit.to_string(),
            role,
            subrole: None,
            identifier,
            label,
            value,
            placeholder: None,
            secure,
            enabled,
            visible: if is_root { true } else { visible },
            focused,
            selected,
            rect,
            window_id: window_id.to_string(),
            pid,
            children,
        }))
    }

    /// Like [`Self::call`], the outer `Err` is an unanswered call only.
    fn try_pid_for_bus(&self, bus_name: &str) -> HelperResult<HelperResult<u32>> {
        let reply = self.call(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "GetConnectionUnixProcessID",
            &(bus_name,),
        )?;
        Ok(reply
            .map_err(|err| {
                HelperError::refused(
                    LINUX_APP_NO_ATSPI_BUS,
                    format!("GetConnectionUnixProcessID failed: {err}"),
                )
            })
            .and_then(|reply| {
                reply.body().deserialize::<u32>().map_err(|err| {
                    HelperError::refused(
                        LINUX_APP_NO_ATSPI_BUS,
                        format!("invalid PID reply: {err}"),
                    )
                })
            }))
    }

    /// Like [`Self::call`], the outer `Err` is an unanswered call only.
    fn try_get_children(&self, bus: &str, path: &str) -> HelperResult<HelperResult<Vec<ObjRef>>> {
        let reply = self.call(bus, path, IFACE_ACCESSIBLE, "GetChildren", &())?;
        Ok(reply
            .map_err(|err| {
                HelperError::refused(
                    LINUX_APP_NO_ACCESSIBILITY,
                    format!("Accessible.GetChildren failed on {bus}{path}: {err}"),
                )
            })
            .and_then(|reply| {
                reply.body().deserialize::<Vec<ObjRef>>().map_err(|err| {
                    HelperError::refused(
                        LINUX_APP_NO_ACCESSIBILITY,
                        format!("failed to decode GetChildren reply: {err}"),
                    )
                })
            }))
    }

    fn get_children(&self, bus: &str, path: &str) -> HelperResult<Vec<ObjRef>> {
        self.try_get_children(bus, path)?
    }

    /// The name, else the description.
    fn get_label(&self, bus: &str, path: &str) -> HelperResult<Option<String>> {
        for prop in ["Name", "Description"] {
            let text = self.get_string_prop(bus, path, IFACE_ACCESSIBLE, prop)?;
            if let Some(text) = text.filter(|s| !s.is_empty()) {
                return Ok(Some(text));
            }
        }
        Ok(None)
    }

    /// The role name, and `password text` for every password field. Qt and GTK 4 name a
    /// password field like any other text field and tell them apart in `GetRole` only, so
    /// without that answer any text entry counts as one.
    fn get_role_name(&self, bus: &str, path: &str) -> HelperResult<Option<String>> {
        let number = self
            .call(bus, path, IFACE_ACCESSIBLE, "GetRole", &())?
            .ok()
            .and_then(|r| r.body().deserialize::<u32>().ok());
        if number == Some(ROLE_PASSWORD_TEXT) {
            return Ok(Some(PASSWORD_TEXT.to_string()));
        }
        let name = self
            .call(bus, path, IFACE_ACCESSIBLE, "GetRoleName", &())?
            .ok()
            .and_then(|r| r.body().deserialize::<String>().ok());
        Ok(name.map(|name| {
            if number.is_none() && TEXT_ENTRY_ROLES.contains(&name.as_str()) {
                PASSWORD_TEXT.to_string()
            } else {
                name
            }
        }))
    }

    /// No states when the element answers with an error.
    fn get_states(&self, bus: &str, path: &str) -> HelperResult<Vec<u32>> {
        Ok(self
            .call(bus, path, IFACE_ACCESSIBLE, "GetState", &())?
            .ok()
            .and_then(|r| r.body().deserialize::<Vec<u32>>().ok())
            .unwrap_or_default())
    }

    fn try_get_states(&self, bus: &str, path: &str) -> HelperResult<Vec<u32>> {
        let reply = self
            .call(bus, path, IFACE_ACCESSIBLE, "GetState", &())?
            .map_err(|err| {
                HelperError::refused(
                    LINUX_APP_NO_ACCESSIBILITY,
                    format!("Accessible.GetState failed on {bus}{path}: {err}"),
                )
            })?;
        reply.body().deserialize::<Vec<u32>>().map_err(|err| {
            HelperError::refused(
                LINUX_APP_NO_ACCESSIBILITY,
                format!("failed to decode GetState reply: {err}"),
            )
        })
    }

    fn get_extents(&self, bus: &str, path: &str) -> HelperResult<NativeRect> {
        let coords = self
            .call(bus, path, IFACE_COMPONENT, "GetExtents", &(0u32,))?
            .ok()
            .and_then(|r| r.body().deserialize::<(i32, i32, i32, i32)>().ok());
        Ok(match coords {
            Some((x, y, w, h)) => NativeRect {
                x: f64::from(x),
                y: f64::from(y),
                width: f64::from(w.max(0)),
                height: f64::from(h.max(0)),
            },
            None => NativeRect {
                x: 0.0,
                y: 0.0,
                width: 0.0,
                height: 0.0,
            },
        })
    }

    fn get_string_prop(
        &self,
        bus: &str,
        path: &str,
        iface: &str,
        prop: &str,
    ) -> HelperResult<Option<String>> {
        Ok(self
            .call(bus, path, IFACE_PROPS, "Get", &(iface, prop))?
            .ok()
            .and_then(|r| r.body().deserialize::<OwnedVariant>().ok())
            .and_then(|val| String::try_from(val).ok()))
    }

    fn get_identifier(&self, bus: &str, path: &str) -> HelperResult<Option<String>> {
        if let Some(id) = self
            .get_string_prop(bus, path, IFACE_ACCESSIBLE, "AccessibleId")?
            .filter(|s| !s.is_empty())
        {
            return Ok(Some(id));
        }
        let attrs = self
            .call(bus, path, IFACE_ACCESSIBLE, "GetAttributes", &())?
            .ok()
            .and_then(|r| r.body().deserialize::<HashMap<String, String>>().ok());
        Ok(attrs.and_then(|attrs| {
            attrs
                .get("id")
                .or_else(|| attrs.get("buildable-id"))
                .filter(|s| !s.is_empty())
                .cloned()
        }))
    }

    fn read_value(&self, bus: &str, path: &str, role: &str) -> HelperResult<Option<String>> {
        if !matches!(
            role,
            "text" | "text box" | "entry" | "spin button" | "combo box"
        ) {
            return Ok(None);
        }
        Ok(self
            .call(bus, path, IFACE_TEXT, "GetText", &(0i32, MAX_VALUE_CHARS))?
            .ok()
            .and_then(|r| r.body().deserialize::<String>().ok()))
    }

    fn get_actions(&self, bus: &str, path: &str) -> HelperResult<Vec<(String, String, String)>> {
        let reply = self
            .call(bus, path, IFACE_ACTION, "GetActions", &())?
            .map_err(|err| {
                HelperError::refused(
                    LINUX_APP_ACTION_UNSUPPORTED,
                    format!("element does not expose org.a11y.atspi.Action: {err}"),
                )
            })?;
        reply
            .body()
            .deserialize::<Vec<(String, String, String)>>()
            .map_err(|err| {
                HelperError::refused(
                    LINUX_APP_ACTION_UNSUPPORTED,
                    format!("failed to decode Action.GetActions: {err}"),
                )
            })
    }
}

fn clamp_tree_budget(budget: &DesktopTreeBudget) -> DesktopTreeBudget {
    DesktopTreeBudget {
        max_nodes: budget.max_nodes.min(HARD_MAX_TREE_NODES),
        max_depth: budget.max_depth.min(HARD_MAX_TREE_DEPTH),
        max_ms: budget.max_ms.min(HARD_MAX_TREE_MS),
        include_hidden: budget.include_hidden,
        scope: budget.scope,
    }
}

fn point_to_i32(point: NativePoint) -> HelperResult<(i32, i32)> {
    if !point.x.is_finite() || !point.y.is_finite() {
        return Err(HelperError::refused(
            DESKTOP_POINT_NOT_IN_TARGET,
            "hitTest coordinates must be finite.",
        ));
    }
    let rx = point.x.round();
    let ry = point.y.round();
    if rx < f64::from(i32::MIN)
        || rx > f64::from(i32::MAX)
        || ry < f64::from(i32::MIN)
        || ry > f64::from(i32::MAX)
    {
        return Err(HelperError::refused(
            DESKTOP_POINT_NOT_IN_TARGET,
            format!("hitTest coordinates ({rx}, {ry}) exceed i32 range."),
        ));
    }
    Ok((rx as i32, ry as i32))
}

fn merge_active_window(
    active: &mut Option<DesktopForeground>,
    candidate: DesktopForeground,
) -> HelperResult<()> {
    if let Some(prev) = active.as_ref() {
        if prev.pid != candidate.pid || prev.focused_window_id != candidate.focused_window_id {
            return Err(HelperError::refused(
                LINUX_APP_WAYLAND_FOREGROUND_UNAVAILABLE,
                "AT-SPI2 reported STATE_ACTIVE on multiple windows; refusing to guess foreground window (G5).",
            ));
        }
    } else {
        *active = Some(candidate);
    }
    Ok(())
}

fn scan_by_identifier<FId, FChildren>(
    root: ObjRef,
    target_id: &str,
    max_depth: u32,
    max_nodes: usize,
    deadline: Instant,
    mut get_id: FId,
    mut get_children: FChildren,
) -> HelperResult<Vec<ObjRef>>
where
    FId: FnMut(&str, &str) -> HelperResult<Option<String>>,
    FChildren: FnMut(&str, &str) -> HelperResult<HelperResult<Vec<ObjRef>>>,
{
    let mut visited: HashSet<(String, String)> = HashSet::new();
    let mut stack: Vec<(ObjRef, u32)> = vec![(root, 0)];
    let mut hits = Vec::new();
    let mut scanned = 0usize;

    while let Some(((bus, obj_path), depth)) = stack.pop() {
        if hits.len() >= 2 {
            return Ok(hits);
        }
        if !visited.insert((bus.clone(), obj_path.as_str().to_string())) {
            continue;
        }
        if Instant::now() >= deadline {
            return Err(HelperError::stale_element(format!(
                "identifier scan for {target_id:?} timed out before proving uniqueness."
            )));
        }
        if scanned >= max_nodes {
            return Err(HelperError::stale_element(format!(
                "identifier scan for {target_id:?} exceeded {max_nodes} nodes before proving uniqueness."
            )));
        }
        if depth > max_depth {
            return Err(HelperError::stale_element(format!(
                "identifier scan for {target_id:?} exceeded max depth {max_depth} before proving uniqueness."
            )));
        }
        scanned += 1;

        if get_id(&bus, obj_path.as_str())?.as_deref() == Some(target_id) {
            hits.push((bus.clone(), obj_path.clone()));
            if hits.len() >= 2 {
                return Ok(hits);
            }
        }

        if let Ok(children) = get_children(&bus, obj_path.as_str())? {
            let next_depth = depth.saturating_add(1);
            for child in children.into_iter().rev() {
                stack.push((child, next_depth));
            }
        }
    }
    Ok(hits)
}

fn scan_secure_focus<N>(
    root: N,
    max_nodes: usize,
    deadline: Instant,
    mut get_states: impl FnMut(&N) -> HelperResult<Vec<u32>>,
    mut get_role: impl FnMut(&N) -> HelperResult<Option<String>>,
    mut get_children: impl FnMut(&N) -> HelperResult<Vec<N>>,
) -> HelperResult<bool>
where
    N: Eq + Hash + Clone,
{
    let mut seen = HashSet::new();
    let mut stack = vec![root];
    let mut visited = 0usize;
    while let Some(node) = stack.pop() {
        if !seen.insert(node.clone()) {
            continue;
        }
        if Instant::now() >= deadline {
            return Err(HelperError::refused(
                DESKTOP_SECURE_FIELD,
                "AT-SPI2 secure-field scan timed out; cannot verify focus is non-secure (G10).",
            ));
        }
        if visited >= max_nodes {
            return Err(HelperError::refused(
                DESKTOP_SECURE_FIELD,
                "AT-SPI2 tree exceeded secure-field scan limit; cannot verify focus is non-secure (G10).",
            ));
        }
        visited += 1;
        let states = get_states(&node)?;
        if has_state(&states, STATE_FOCUSED) {
            let Some(role) = get_role(&node)? else {
                return Err(HelperError::refused(
                    DESKTOP_SECURE_FIELD,
                    "cannot read role of focused AT-SPI2 node; refusing keyboard input (G10).",
                ));
            };
            if is_secure_role(&role) {
                return Ok(true);
            }
        }
        for child in get_children(&node)? {
            stack.push(child);
        }
    }
    Ok(false)
}

fn has_state(states: &[u32], bit: u32) -> bool {
    let word = (bit / 32) as usize;
    let offset = bit % 32;
    states
        .get(word)
        .is_some_and(|mask| (mask & (1u32 << offset)) != 0)
}

fn is_visible(states: &[u32]) -> bool {
    has_state(states, STATE_VISIBLE) || has_state(states, STATE_SHOWING)
}

fn frame_distance(a: NativeRect, b: NativeRect) -> f64 {
    (a.x - b.x).abs() + (a.y - b.y).abs() + (a.width - b.width).abs() + (a.height - b.height).abs()
}

/// Which of several accessible windows with one title is the X11 window. `seen` holds
/// whether each is active and how far its frame is from that window's. The active state
/// decides when the toolkit reports one, then the frame, when only one is near.
fn index_of_same_title(focused: bool, seen: &[(bool, f64)]) -> Option<usize> {
    let reported = seen.iter().any(|(active, _)| *active);
    let left: Vec<usize> = (0..seen.len())
        .filter(|&i| !reported || seen[i].0 == focused)
        .collect();
    if let [only] = left[..] {
        return Some(only);
    }
    let mut near = left
        .into_iter()
        .filter(|&i| seen[i].1 <= MAX_WINDOW_GEOM_MATCH_DIST);
    let first = near.next()?;
    near.next().is_none().then_some(first)
}

pub fn pick_action_index(
    actions: &[(String, String, String)],
    action: DesktopElementAction,
) -> Option<i32> {
    if actions.is_empty() {
        return None;
    }
    let wanted: &[&str] = match action {
        DesktopElementAction::Press => &["click", "press", "activate", "toggle"],
        DesktopElementAction::Confirm => &["activate", "click", "press"],
        DesktopElementAction::ShowMenu => &["menu", "popup", "open"],
        DesktopElementAction::Increment => &["increment", "increase", "up"],
        DesktopElementAction::Decrement => &["decrement", "decrease", "down"],
        DesktopElementAction::ScrollToVisible | DesktopElementAction::Focus => &[],
    };
    for candidate in wanted {
        if let Some((idx, _)) = actions
            .iter()
            .enumerate()
            .find(|(_, (name, _, _))| name.eq_ignore_ascii_case(candidate))
        {
            return i32::try_from(idx).ok();
        }
    }
    if matches!(
        action,
        DesktopElementAction::Press | DesktopElementAction::Confirm
    ) {
        return Some(0);
    }
    None
}

fn collect_matches(
    node: &DesktopNode,
    query: &DesktopQuery,
    window_id: &str,
    path: &mut Vec<u32>,
    out: &mut Vec<DesktopMatch>,
) {
    let id_ok = query
        .identifier
        .as_deref()
        .is_none_or(|wanted| node.identifier.as_deref() == Some(wanted));
    let role_ok = query
        .role
        .as_deref()
        .is_none_or(|wanted| node.role.eq_ignore_ascii_case(wanted));
    let label_ok = query
        .label
        .as_deref()
        .is_none_or(|wanted| node.label.as_deref() == Some(wanted));
    if id_ok && role_ok && label_ok {
        out.push(DesktopMatch {
            path: DesktopElementPath {
                pid: node.pid,
                window_id: window_id.to_string(),
                index_path: path.clone(),
                identifier: node.identifier.clone(),
                role: Some(node.role.clone()),
                label: node.label.clone(),
            },
            node: node.clone(),
        });
    }
    for (idx, child) in node.children.iter().enumerate() {
        if let Ok(i) = u32::try_from(idx) {
            path.push(i);
            collect_matches(child, query, window_id, path, out);
            path.pop();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_bitmask_checks_word_and_offset() {
        let states = vec![(1u32 << STATE_ENABLED) | (1u32 << STATE_VISIBLE), 0];
        assert!(has_state(&states, STATE_ENABLED));
        assert!(has_state(&states, STATE_VISIBLE));
        assert!(!has_state(&states, STATE_FOCUSED));
    }

    #[test]
    fn atspi_state_indices_match_spec_and_distinguish_focusable_from_focused() {
        // Official GNOME atspi/atspi-constants.h AtspiStateType bit indices.
        assert_eq!(STATE_ACTIVE, 1);
        assert_eq!(STATE_ENABLED, 8);
        assert_eq!(STATE_FOCUSED, 12);
        assert_eq!(STATE_ICONIFIED, 15);
        assert_eq!(STATE_SELECTED, 23);
        assert_eq!(STATE_SENSITIVE, 24);
        assert_eq!(STATE_SHOWING, 25);
        assert_eq!(STATE_VISIBLE, 30);

        const STATE_FOCUSABLE: u32 = 11;
        let focusable_only = vec![1u32 << STATE_FOCUSABLE, 0];
        assert!(!has_state(&focusable_only, STATE_FOCUSED));
        let focused = vec![(1u32 << STATE_FOCUSABLE) | (1u32 << STATE_FOCUSED), 0];
        assert!(has_state(&focused, STATE_FOCUSED));
    }

    #[test]
    fn secure_focus_scan_distinguishes_focused_textbox_unfocused_and_focused_password() {
        struct MockNode {
            states: Vec<u32>,
            role: Option<&'static str>,
            children: Vec<usize>,
        }
        const FOCUSABLE_BIT: u32 = 1u32 << 11;
        const FOCUSED_BIT: u32 = 1u32 << STATE_FOCUSED;

        // 0: frame -> [1: push button, 2: text, 3: password text (focusable only)]
        let mut nodes = [
            MockNode {
                states: vec![1u32 << STATE_ACTIVE],
                role: Some("frame"),
                children: vec![1, 2, 3],
            },
            MockNode {
                states: vec![FOCUSABLE_BIT],
                role: Some("push button"),
                children: vec![],
            },
            MockNode {
                states: vec![FOCUSABLE_BIT | FOCUSED_BIT],
                role: Some("text"),
                children: vec![],
            },
            MockNode {
                states: vec![FOCUSABLE_BIT],
                role: Some("password text"),
                children: vec![],
            },
        ];

        // Focused text box with an unfocused focusable password sibling is allowed.
        let deadline = Instant::now() + Duration::from_secs(5);
        let is_secure = scan_secure_focus(
            0usize,
            64,
            deadline,
            |&i| Ok(nodes[i].states.clone()),
            |&i| Ok(nodes[i].role.map(str::to_string)),
            |&i| Ok(nodes[i].children.clone()),
        )
        .unwrap();
        assert!(!is_secure);

        // Nothing focused in the window (password field only focusable) is allowed.
        nodes[2].states = vec![FOCUSABLE_BIT];
        let is_secure = scan_secure_focus(
            0usize,
            64,
            deadline,
            |&i| Ok(nodes[i].states.clone()),
            |&i| Ok(nodes[i].role.map(str::to_string)),
            |&i| Ok(nodes[i].children.clone()),
        )
        .unwrap();
        assert!(!is_secure);

        // Focused password field is detected and refused.
        nodes[3].states = vec![FOCUSABLE_BIT | FOCUSED_BIT];
        let is_secure = scan_secure_focus(
            0usize,
            64,
            deadline,
            |&i| Ok(nodes[i].states.clone()),
            |&i| Ok(nodes[i].role.map(str::to_string)),
            |&i| Ok(nodes[i].children.clone()),
        )
        .unwrap();
        assert!(is_secure);
    }

    #[test]
    fn secure_focus_scan_fails_closed_on_atspi_error_unreadable_role_and_cap() {
        const FOCUSED_BIT: u32 = 1u32 << STATE_FOCUSED;
        let deadline = Instant::now() + Duration::from_secs(5);

        // AT-SPI2 GetState error fails closed.
        let err = scan_secure_focus(
            0usize,
            64,
            deadline,
            |_| Err(HelperError::refused(LINUX_APP_NO_ACCESSIBILITY, "bus err")),
            |_| Ok(Some("text".into())),
            |_| Ok(vec![]),
        )
        .unwrap_err();
        assert_eq!(err.code, LINUX_APP_NO_ACCESSIBILITY);

        // AT-SPI2 GetChildren error fails closed.
        let err = scan_secure_focus(
            0usize,
            64,
            deadline,
            |_| Ok(vec![0]),
            |_| Ok(Some("frame".into())),
            |_| {
                Err(HelperError::refused(
                    LINUX_APP_NO_ACCESSIBILITY,
                    "child err",
                ))
            },
        )
        .unwrap_err();
        assert_eq!(err.code, LINUX_APP_NO_ACCESSIBILITY);

        // Focused node with unreadable role fails closed with desktop-secure-field.
        let err = scan_secure_focus(
            0usize,
            64,
            deadline,
            |_| Ok(vec![FOCUSED_BIT]),
            |_| Ok(None),
            |_| Ok(vec![]),
        )
        .unwrap_err();
        assert_eq!(err.code, DESKTOP_SECURE_FIELD);

        // Truncated scan hitting node cap fails closed with desktop-secure-field.
        let err = scan_secure_focus(
            0usize,
            2,
            deadline,
            |_| Ok(vec![0]),
            |_| Ok(Some("panel".into())),
            |&i| Ok(if i < 5 { vec![i + 1] } else { vec![] }),
        )
        .unwrap_err();
        assert_eq!(err.code, DESKTOP_SECURE_FIELD);

        // Cycle completes cleanly without spinning or hitting node cap.
        let is_secure = scan_secure_focus(
            0usize,
            2,
            deadline,
            |_| Ok(vec![0]),
            |_| Ok(Some("panel".into())),
            |&i| Ok(if i == 0 { vec![1] } else { vec![0] }),
        )
        .unwrap();
        assert!(!is_secure);

        // Expired deadline fails closed with desktop-secure-field.
        let err = scan_secure_focus(
            0usize,
            64,
            Instant::now(),
            |_| Ok(vec![0]),
            |_| Ok(Some("panel".into())),
            |_| Ok(vec![]),
        )
        .unwrap_err();
        assert_eq!(err.code, DESKTOP_SECURE_FIELD);
    }

    #[test]
    fn scan_by_identifier_handles_cycles_ambiguity_and_caps() {
        let obj = |p: &str| (":1.9".to_string(), OwnedObjectPath::try_from(p).unwrap());
        let deadline = Instant::now() + Duration::from_secs(5);

        // Cycle with a single matching identifier resolves uniquely.
        let hits = scan_by_identifier(
            obj("/a"),
            "target",
            16,
            16,
            deadline,
            |_, p| Ok((p == "/b").then(|| "target".to_string())),
            |_, p| match p {
                "/a" => Ok(Ok(vec![obj("/b")])),
                "/b" => Ok(Ok(vec![obj("/a")])),
                _ => Ok(Ok(vec![])),
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].1.as_str(), "/b");

        // Two matches stop early and return both hits.
        let hits = scan_by_identifier(
            obj("/root"),
            "dup",
            16,
            16,
            deadline,
            |_, p| Ok((p == "/a" || p == "/b").then(|| "dup".to_string())),
            |_, p| match p {
                "/root" => Ok(Ok(vec![obj("/a"), obj("/b"), obj("/c")])),
                _ => Ok(Ok(vec![])),
            },
        )
        .unwrap();
        assert_eq!(hits.len(), 2);

        // Node cap fails closed.
        let err = scan_by_identifier(
            obj("/0"),
            "missing",
            16,
            2,
            deadline,
            |_, _| Ok(None),
            |_, p| match p {
                "/0" => Ok(Ok(vec![obj("/1")])),
                "/1" => Ok(Ok(vec![obj("/2")])),
                _ => Ok(Ok(vec![])),
            },
        )
        .unwrap_err();
        assert_eq!(err.code, browxai_desktop_protocol::STALE_ELEMENT);
    }

    #[test]
    fn merge_active_window_fails_closed_for_same_pid_different_window() {
        let mut active = None;
        let win1 = DesktopForeground {
            pid: 42,
            identity: Some("exe:/usr/bin/app".into()),
            focused_window_id: Some("atspi:/win1".into()),
        };
        let win2 = DesktopForeground {
            pid: 42,
            identity: Some("exe:/usr/bin/app".into()),
            focused_window_id: Some("atspi:/win2".into()),
        };
        merge_active_window(&mut active, win1.clone()).unwrap();
        merge_active_window(&mut active, win1).unwrap();
        let err = merge_active_window(&mut active, win2).unwrap_err();
        assert_eq!(err.code, LINUX_APP_WAYLAND_FOREGROUND_UNAVAILABLE);
    }

    #[test]
    fn clamp_tree_budget_and_point_to_i32_enforce_bounds() {
        let huge = DesktopTreeBudget {
            max_nodes: u32::MAX,
            max_depth: u32::MAX,
            max_ms: u64::MAX,
            include_hidden: false,
            scope: TreeScope::Window,
        };
        let clamped = clamp_tree_budget(&huge);
        assert_eq!(clamped.max_nodes, HARD_MAX_TREE_NODES);
        assert_eq!(clamped.max_depth, HARD_MAX_TREE_DEPTH);
        assert_eq!(clamped.max_ms, HARD_MAX_TREE_MS);

        assert_eq!(
            point_to_i32(NativePoint { x: 10.6, y: -2.2 }).unwrap(),
            (11, -2)
        );
        assert_eq!(
            point_to_i32(NativePoint {
                x: f64::INFINITY,
                y: 0.0
            })
            .unwrap_err()
            .code,
            DESKTOP_POINT_NOT_IN_TARGET
        );
    }

    #[test]
    fn windows_with_one_title_are_told_apart_by_state_then_frame() {
        let pick = index_of_same_title;
        // The active state decides, whatever the frames.
        assert_eq!(pick(true, &[(false, 0.0), (true, 50.0)]), Some(1));
        assert_eq!(pick(false, &[(false, 50.0), (true, 0.0)]), Some(0));
        // No active state reported, or several windows left: the only near one.
        assert_eq!(pick(true, &[(false, 300.0), (false, 26.0)]), Some(1));
        assert_eq!(
            pick(false, &[(true, 0.0), (false, 300.0), (false, 26.0)]),
            Some(2)
        );
        // Two near ones, or none, are not told apart.
        assert_eq!(pick(true, &[(false, 0.0), (false, 26.0)]), None);
        assert_eq!(pick(true, &[(false, 300.0), (false, 400.0)]), None);
    }

    #[test]
    fn action_picker_matches_click_or_falls_back_to_zero() {
        let actions = vec![
            ("press".to_string(), String::new(), String::new()),
            ("menu".to_string(), String::new(), String::new()),
        ];
        assert_eq!(
            pick_action_index(&actions, DesktopElementAction::Press),
            Some(0)
        );
        assert_eq!(
            pick_action_index(&actions, DesktopElementAction::ShowMenu),
            Some(1)
        );
        assert_eq!(
            pick_action_index(&actions, DesktopElementAction::Increment),
            None
        );
    }
}
