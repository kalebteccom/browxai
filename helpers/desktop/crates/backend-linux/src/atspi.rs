//! AT-SPI2 over D-Bus client for Linux accessibility trees, queries, actions,
//! and editable text (RFC 0016 section 7.1).

use std::collections::HashMap;

use zbus::{Message, OwnedObjectPath, OwnedVariant};

use browxai_desktop_core::budget::{is_secure_role, should_prune, WalkBudget};
use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopApp, DesktopElementAction, DesktopElementPath, DesktopForeground, DesktopHit,
    DesktopMatch, DesktopNode, DesktopQuery, DesktopTree, DesktopTreeBudget, DesktopWindow,
    NativePoint, NativeRect, TreeScope, DESKTOP_APP_HIGH_REACH, DESKTOP_SECURE_FIELD,
    DESKTOP_WINDOW_NOT_FOUND, LINUX_APP_ACTION_UNSUPPORTED, LINUX_APP_NO_ACCESSIBILITY,
    LINUX_APP_NO_ATSPI_BUS, LINUX_APP_WAYLAND_FOREGROUND_UNAVAILABLE,
};

use crate::bus::{is_timeout, Connection};
use crate::proc::{identity_for_pid, is_protected_linux_system_surface, is_protected_pid};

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

const MAX_SECURE_FOCUS_SCAN_NODES: usize = 4096;

type ObjRef = (String, OwnedObjectPath);

pub struct AtSpiClient {
    conn: Connection,
}

impl AtSpiClient {
    #[cfg(test)]
    pub(crate) fn over(conn: Connection) -> Self {
        Self { conn }
    }

    /// Call `method` on the accessibility bus. The outer `Err` is an unanswered call, which
    /// every caller must pass on: it ends the whole operation at the first one. The inner
    /// result is the peer's own answer, which callers may treat as an optional attribute.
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
        Ok(Self { conn })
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
                if let Some(prev) = &active {
                    if prev.pid != candidate.pid {
                        return Err(HelperError::refused(
                            LINUX_APP_WAYLAND_FOREGROUND_UNAVAILABLE,
                            "AT-SPI2 reported STATE_ACTIVE on windows of multiple processes; refusing to guess foreground app (G5).",
                        ));
                    }
                } else {
                    active = Some(candidate);
                }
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
        let x = point.x.round() as i32;
        let y = point.y.round() as i32;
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
                if is_protected_pid(pid)
                    || identity_for_pid(pid)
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
        let mut walk = WalkBudget::new(budget);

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
                    &mut walk,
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
                    &mut walk,
                )?
                .ok_or_else(|| {
                    HelperError::refused(
                        LINUX_APP_NO_ACCESSIBILITY,
                        "target app exposed an empty accessibility tree.",
                    )
                })?,
        };

        Ok(DesktopTree {
            root,
            nodes: walk.nodes(),
            ms: walk.elapsed_ms(),
            truncated: walk.truncation(),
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
                let _ = self.call(&bus, obj.as_str(), IFACE_COMPONENT, "ScrollTo", &(0u32,))?;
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
        let (app_bus, app_path) = self.find_app_root(path.pid)?;
        let win_ref =
            self.find_window_root(&app_bus, app_path.as_str(), &path.window_id, x11_windows)?;

        // Tier-1 identifier re-resolution (RFC 0016 section 3.2): if the caller
        // supplied an accessible id, resolve by id first and refuse 0 or >1 hits.
        if let Some(target_id) = path.identifier.as_deref() {
            let mut hits = Vec::new();
            self.find_by_identifier(&win_ref.0, win_ref.1.as_str(), target_id, 0, &mut hits)?;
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

        let mut current = win_ref;
        for &child_idx in &path.index_path {
            let children = self.get_children(&current.0, current.1.as_str())?;
            let next = children
                .into_iter()
                .nth(child_idx as usize)
                .ok_or_else(|| {
                    HelperError::stale_element(format!(
                        "element index {child_idx} out of bounds while resolving path."
                    ))
                })?;
            current = next;
        }
        Ok(current)
    }

    fn find_by_identifier(
        &self,
        bus: &str,
        path: &str,
        target_id: &str,
        depth: u32,
        hits: &mut Vec<ObjRef>,
    ) -> HelperResult<()> {
        if depth > browxai_desktop_core::budget::DEFAULT_MAX_DEPTH || hits.len() > 2 {
            return Ok(());
        }
        if self.get_identifier(bus, path)?.as_deref() == Some(target_id) {
            if let Ok(obj_path) = OwnedObjectPath::try_from(path) {
                hits.push((bus.to_string(), obj_path));
            }
        }
        if let Ok(children) = self.try_get_children(bus, path)? {
            for (cbus, cpath) in children {
                self.find_by_identifier(&cbus, cpath.as_str(), target_id, depth + 1, hits)?;
            }
        }
        Ok(())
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
                for cand in &windows {
                    let name = self
                        .get_string_prop(&cand.0, cand.1.as_str(), IFACE_ACCESSIBLE, "Name")?
                        .unwrap_or_default();
                    if name == xw.title {
                        return Ok(cand.clone());
                    }
                }
            }
            // Fall back to closest bounding-box geometry match.
            let mut best: Option<(f64, ObjRef)> = None;
            for cand in &windows {
                let rect = self.get_extents(&cand.0, cand.1.as_str())?;
                let dist = (rect.x - xw.frame.x).abs()
                    + (rect.y - xw.frame.y).abs()
                    + (rect.width - xw.frame.width).abs()
                    + (rect.height - xw.frame.height).abs();
                if best.as_ref().is_none_or(|(b, _)| dist < *b) {
                    best = Some((dist, cand.clone()));
                }
            }
            if let Some((_, matched)) = best {
                return Ok(matched);
            }
        }
        Ok(windows.into_iter().next().unwrap())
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
        walk: &mut WalkBudget,
    ) -> HelperResult<Option<DesktopNode>> {
        let states = self.get_states(bus, path)?;
        let rect = self.get_extents(bus, path)?;
        let visible = has_state(&states, STATE_VISIBLE) || has_state(&states, STATE_SHOWING);
        if !is_root && should_prune(visible, rect, walk.include_hidden()) {
            return Ok(None);
        }
        if !walk.try_visit(depth) {
            return Ok(None);
        }

        let role = self
            .get_role_name(bus, path)?
            .unwrap_or_else(|| "unknown".to_string());
        let secure = is_secure_role(&role);
        let name = self
            .get_string_prop(bus, path, IFACE_ACCESSIBLE, "Name")?
            .filter(|s| !s.is_empty());
        let description = self
            .get_string_prop(bus, path, IFACE_ACCESSIBLE, "Description")?
            .filter(|s| !s.is_empty());
        let label = name.or(description);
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
            for (cbus, cpath) in raw_children {
                if !walk.can_descend(depth + 1) {
                    break;
                }
                if let Some(child_node) = self.walk_node(
                    &cbus,
                    cpath.as_str(),
                    pid,
                    window_id,
                    toolkit,
                    depth + 1,
                    false,
                    walk,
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

    fn get_role_name(&self, bus: &str, path: &str) -> HelperResult<Option<String>> {
        Ok(self
            .call(bus, path, IFACE_ACCESSIBLE, "GetRoleName", &())?
            .ok()
            .and_then(|r| r.body().deserialize::<String>().ok()))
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
        if !matches!(role, "text" | "entry" | "spin button" | "combo box") {
            return Ok(None);
        }
        Ok(self
            .call(bus, path, IFACE_TEXT, "GetText", &(0i32, -1i32))?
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

fn scan_secure_focus<N>(
    root: N,
    max_nodes: usize,
    mut get_states: impl FnMut(&N) -> HelperResult<Vec<u32>>,
    mut get_role: impl FnMut(&N) -> HelperResult<Option<String>>,
    mut get_children: impl FnMut(&N) -> HelperResult<Vec<N>>,
) -> HelperResult<bool> {
    let mut stack = vec![root];
    let mut visited = 0usize;
    while let Some(node) = stack.pop() {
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
        let is_secure = scan_secure_focus(
            0usize,
            64,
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

        // AT-SPI2 GetState error fails closed.
        let err = scan_secure_focus(
            0usize,
            64,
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
            |_| Ok(vec![0]),
            |_| Ok(Some("panel".into())),
            |&i| Ok(if i < 5 { vec![i + 1] } else { vec![] }),
        )
        .unwrap_err();
        assert_eq!(err.code, DESKTOP_SECURE_FIELD);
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
