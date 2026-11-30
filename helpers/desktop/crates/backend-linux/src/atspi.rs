//! AT-SPI2 over D-Bus client for Linux accessibility trees, queries, actions,
//! and editable text (RFC 0016 section 7.1).

use std::collections::HashMap;

use zbus::blocking::Connection;
use zbus::zvariant::{OwnedObjectPath, OwnedValue};

use browxai_desktop_core::budget::{is_secure_role, should_prune, WalkBudget};
use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopApp, DesktopElementAction, DesktopElementPath, DesktopMatch, DesktopNode, DesktopQuery,
    DesktopTree, DesktopTreeBudget, DesktopWindow, NativeRect, TreeScope,
    LINUX_APP_ACTION_UNSUPPORTED, LINUX_APP_NO_ACCESSIBILITY, LINUX_APP_NO_ATSPI_BUS,
};

use crate::proc::identity_for_pid;

const REGISTRY_BUS: &str = "org.a11y.atspi.Registry";
const REGISTRY_ROOT: &str = "/org/a11y/atspi/accessible/root";
const IFACE_ACCESSIBLE: &str = "org.a11y.atspi.Accessible";
const IFACE_APPLICATION: &str = "org.a11y.atspi.Application";
const IFACE_COMPONENT: &str = "org.a11y.atspi.Component";
const IFACE_ACTION: &str = "org.a11y.atspi.Action";
const IFACE_TEXT: &str = "org.a11y.atspi.Text";
const IFACE_EDITABLE_TEXT: &str = "org.a11y.atspi.EditableText";
const IFACE_PROPS: &str = "org.freedesktop.DBus.Properties";

// Standard AT-SPI2 state bit indices (atspi-constants.h).
const STATE_ENABLED: u32 = 7;
const STATE_FOCUSED: u32 = 11;
const STATE_SELECTED: u32 = 24;
const STATE_SENSITIVE: u32 = 25;
const STATE_SHOWING: u32 = 26;
const STATE_VISIBLE: u32 = 30;

type ObjRef = (String, OwnedObjectPath);

pub struct AtSpiClient {
    conn: Connection,
}

impl AtSpiClient {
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
        let conn = zbus::blocking::connection::Builder::address(address.as_str())
            .and_then(zbus::blocking::connection::Builder::build)
            .map_err(|err| {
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
            let Ok(pid) = self.pid_for_bus(&bus_name) else {
                continue;
            };
            let Some(identity) = identity_for_pid(pid) else {
                continue;
            };
            let name = self
                .get_string_prop(&bus_name, path.as_str(), IFACE_ACCESSIBLE, "Name")
                .unwrap_or_default();
            out.push(DesktopApp {
                identity,
                pid,
                name,
                frontmost: pid == frontmost_pid,
            });
        }
        Ok(out)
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
            )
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
                    .conn
                    .call_method(
                        Some(bus.as_str()),
                        obj.as_str(),
                        Some(IFACE_COMPONENT),
                        "GrabFocus",
                        &(),
                    )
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
                let _ = self.conn.call_method(
                    Some(bus.as_str()),
                    obj.as_str(),
                    Some(IFACE_COMPONENT),
                    "ScrollTo",
                    &(0u32,),
                );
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
                    .conn
                    .call_method(
                        Some(bus.as_str()),
                        obj.as_str(),
                        Some(IFACE_ACTION),
                        "DoAction",
                        &(idx,),
                    )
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
        let role = self.get_role_name(&bus, obj.as_str()).unwrap_or_default();
        if is_secure_role(&role) {
            return Err(HelperError::secure_field());
        }
        let ok: bool = self
            .conn
            .call_method(
                Some(bus.as_str()),
                obj.as_str(),
                Some(IFACE_EDITABLE_TEXT),
                "SetTextContents",
                &(text,),
            )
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
            self.find_by_identifier(&win_ref.0, win_ref.1.as_str(), target_id, 0, &mut hits);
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
    ) {
        if depth > browxai_desktop_core::budget::DEFAULT_MAX_DEPTH || hits.len() > 2 {
            return;
        }
        if self.get_identifier(bus, path).as_deref() == Some(target_id) {
            if let Ok(obj_path) = OwnedObjectPath::try_from(path) {
                hits.push((bus.to_string(), obj_path));
            }
        }
        if let Ok(children) = self.get_children(bus, path) {
            for (cbus, cpath) in children {
                self.find_by_identifier(&cbus, cpath.as_str(), target_id, depth + 1, hits);
            }
        }
    }

    fn find_app_root(&self, pid: u32) -> HelperResult<ObjRef> {
        let children = self.get_children(REGISTRY_BUS, REGISTRY_ROOT)?;
        for (bus, path) in children {
            if self.pid_for_bus(&bus).ok() == Some(pid) {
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
        let target_x11 = x11_windows.iter().find(|w| w.window_id == window_id);
        if let Some(xw) = target_x11 {
            // Prefer exact title match against the X11 window title.
            if !xw.title.is_empty() {
                for cand in &windows {
                    let name = self
                        .get_string_prop(&cand.0, cand.1.as_str(), IFACE_ACCESSIBLE, "Name")
                        .unwrap_or_default();
                    if name == xw.title {
                        return Ok(cand.clone());
                    }
                }
            }
            // Fall back to closest bounding-box geometry match.
            let mut best: Option<(f64, ObjRef)> = None;
            for cand in &windows {
                let rect = self.get_extents(&cand.0, cand.1.as_str());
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
        let states = self.get_states(bus, path);
        let rect = self.get_extents(bus, path);
        let visible = has_state(&states, STATE_VISIBLE) || has_state(&states, STATE_SHOWING);
        if !is_root && should_prune(visible, rect, walk.include_hidden()) {
            return Ok(None);
        }
        if !walk.try_visit(depth) {
            return Ok(None);
        }

        let role = self
            .get_role_name(bus, path)
            .unwrap_or_else(|| "unknown".to_string());
        let secure = is_secure_role(&role);
        let name = self
            .get_string_prop(bus, path, IFACE_ACCESSIBLE, "Name")
            .filter(|s| !s.is_empty());
        let description = self
            .get_string_prop(bus, path, IFACE_ACCESSIBLE, "Description")
            .filter(|s| !s.is_empty());
        let label = name.or(description);
        let identifier = self.get_identifier(bus, path);
        // RFC 0016 section 9: never read Text or Value on a `password text` node.
        let value = if secure {
            Some("<secure>".to_string())
        } else {
            self.read_value(bus, path, &role)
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
        if let Ok(raw_children) = self.get_children(bus, path) {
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

    fn pid_for_bus(&self, bus_name: &str) -> HelperResult<u32> {
        let reply = self
            .conn
            .call_method(
                Some("org.freedesktop.DBus"),
                "/org/freedesktop/DBus",
                Some("org.freedesktop.DBus"),
                "GetConnectionUnixProcessID",
                &(bus_name,),
            )
            .map_err(|err| {
                HelperError::refused(
                    LINUX_APP_NO_ATSPI_BUS,
                    format!("GetConnectionUnixProcessID failed: {err}"),
                )
            })?;
        reply.body().deserialize::<u32>().map_err(|err| {
            HelperError::refused(LINUX_APP_NO_ATSPI_BUS, format!("invalid PID reply: {err}"))
        })
    }

    fn get_children(&self, bus: &str, path: &str) -> HelperResult<Vec<ObjRef>> {
        let reply = self
            .conn
            .call_method(Some(bus), path, Some(IFACE_ACCESSIBLE), "GetChildren", &())
            .map_err(|err| {
                HelperError::refused(
                    LINUX_APP_NO_ACCESSIBILITY,
                    format!("Accessible.GetChildren failed on {bus}{path}: {err}"),
                )
            })?;
        reply.body().deserialize::<Vec<ObjRef>>().map_err(|err| {
            HelperError::refused(
                LINUX_APP_NO_ACCESSIBILITY,
                format!("failed to decode GetChildren reply: {err}"),
            )
        })
    }

    fn get_role_name(&self, bus: &str, path: &str) -> Option<String> {
        self.conn
            .call_method(Some(bus), path, Some(IFACE_ACCESSIBLE), "GetRoleName", &())
            .ok()?
            .body()
            .deserialize::<String>()
            .ok()
    }

    fn get_states(&self, bus: &str, path: &str) -> Vec<u32> {
        self.conn
            .call_method(Some(bus), path, Some(IFACE_ACCESSIBLE), "GetState", &())
            .ok()
            .and_then(|r| r.body().deserialize::<Vec<u32>>().ok())
            .unwrap_or_default()
    }

    fn get_extents(&self, bus: &str, path: &str) -> NativeRect {
        let coords = self
            .conn
            .call_method(
                Some(bus),
                path,
                Some(IFACE_COMPONENT),
                "GetExtents",
                &(0u32,),
            )
            .ok()
            .and_then(|r| r.body().deserialize::<(i32, i32, i32, i32)>().ok());
        match coords {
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
        }
    }

    fn get_string_prop(&self, bus: &str, path: &str, iface: &str, prop: &str) -> Option<String> {
        let val: OwnedValue = self
            .conn
            .call_method(Some(bus), path, Some(IFACE_PROPS), "Get", &(iface, prop))
            .ok()?
            .body()
            .deserialize()
            .ok()?;
        String::try_from(val).ok()
    }

    fn get_identifier(&self, bus: &str, path: &str) -> Option<String> {
        if let Some(id) = self
            .get_string_prop(bus, path, IFACE_ACCESSIBLE, "AccessibleId")
            .filter(|s| !s.is_empty())
        {
            return Some(id);
        }
        let attrs = self
            .conn
            .call_method(
                Some(bus),
                path,
                Some(IFACE_ACCESSIBLE),
                "GetAttributes",
                &(),
            )
            .ok()
            .and_then(|r| r.body().deserialize::<HashMap<String, String>>().ok())?;
        attrs
            .get("id")
            .or_else(|| attrs.get("buildable-id"))
            .filter(|s| !s.is_empty())
            .cloned()
    }

    fn read_value(&self, bus: &str, path: &str, role: &str) -> Option<String> {
        if matches!(role, "text" | "entry" | "spin button" | "combo box") {
            let text = self
                .conn
                .call_method(Some(bus), path, Some(IFACE_TEXT), "GetText", &(0i32, -1i32))
                .ok()
                .and_then(|r| r.body().deserialize::<String>().ok());
            if text.is_some() {
                return text;
            }
        }
        None
    }

    fn get_actions(&self, bus: &str, path: &str) -> HelperResult<Vec<(String, String, String)>> {
        let reply = self
            .conn
            .call_method(Some(bus), path, Some(IFACE_ACTION), "GetActions", &())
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
