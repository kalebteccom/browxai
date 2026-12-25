//! X11 display operations: window enumeration, foreground active window,
//! stacking-order hit test, screensaver idle time, ZPixmap capture, and XTest
//! synthetic pointer/keyboard input.

use std::collections::HashSet;

use x11rb::connection::Connection;
use x11rb::cookie::Cookie;
use x11rb::errors::{ConnectionError, ReplyError};
use x11rb::protocol::screensaver;
use x11rb::protocol::xproto::{Atom, AtomEnum, ConnectionExt as _, ImageFormat, MapState, Window};
use x11rb::protocol::xtest::{self, ConnectionExt as _};
use x11rb::rust_connection::RustConnection;
use x11rb::x11_utils::TryParse;

use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopCaptureResult, DesktopForeground, DesktopHit, DesktopKeyChord, DesktopMouseButton,
    DesktopPointerEvent, DesktopPointerKind, DesktopWindow, NativePoint, NativeRect,
    DESKTOP_APP_HIGH_REACH, DESKTOP_WINDOW_NOT_FOUND, LINUX_APP_CAPTURE_FAILED, LINUX_APP_NO_X11,
    LINUX_APP_X11_IDLE_UNAVAILABLE,
};

use crate::capture::encode_x11_zpixmap_png;
use crate::keysym::{
    char_to_keysym, key_name_to_keysym, lookup_keycode, modifier_keysym, ResolvedKey, XK_SHIFT_L,
};
use crate::proc::{identity_for_pid, is_protected_pid};

const KEY_PRESS: u8 = 2;
const KEY_RELEASE: u8 = 3;
const BUTTON_PRESS: u8 = 4;
const BUTTON_RELEASE: u8 = 5;
const MOTION_NOTIFY: u8 = 6;
const MAX_SCROLL_STEPS: u32 = 24;

fn await_reply<R: TryParse>(
    cookie: Result<Cookie<'_, RustConnection, R>, ConnectionError>,
) -> Result<R, ReplyError> {
    cookie?.reply()
}

struct Atoms {
    net_active_window: Atom,
    net_wm_pid: Atom,
    net_client_list_stacking: Atom,
    net_wm_name: Atom,
    utf8_string: Atom,
    net_wm_state: Atom,
    net_wm_state_hidden: Atom,
}

pub struct X11Client {
    conn: RustConnection,
    root: Window,
    atoms: Atoms,
}

impl X11Client {
    pub fn connect() -> HelperResult<Self> {
        let (conn, screen_num) = RustConnection::connect(None).map_err(|err| {
            HelperError::refused(
                LINUX_APP_NO_X11,
                format!("failed to connect to X11 display: {err}"),
            )
        })?;
        let root = conn
            .setup()
            .roots
            .get(screen_num)
            .ok_or_else(|| HelperError::refused(LINUX_APP_NO_X11, "X11 screen index out of range"))?
            .root;

        // Verify XTEST is present so input failures are caught early.
        let xtest_ext = await_reply(xtest::get_version(&conn, 2, 2)).map_err(|err| {
            HelperError::refused(
                LINUX_APP_NO_X11,
                format!("XTEST extension is not available on this display: {err}"),
            )
        })?;
        let _ = (xtest_ext.major_version, xtest_ext.minor_version);

        let atoms = Atoms {
            net_active_window: intern(&conn, b"_NET_ACTIVE_WINDOW")?,
            net_wm_pid: intern(&conn, b"_NET_WM_PID")?,
            net_client_list_stacking: intern(&conn, b"_NET_CLIENT_LIST_STACKING")?,
            net_wm_name: intern(&conn, b"_NET_WM_NAME")?,
            utf8_string: intern(&conn, b"UTF8_STRING")?,
            net_wm_state: intern(&conn, b"_NET_WM_STATE")?,
            net_wm_state_hidden: intern(&conn, b"_NET_WM_STATE_HIDDEN")?,
        };
        Ok(Self { conn, root, atoms })
    }

    pub fn frontmost(&self) -> HelperResult<DesktopForeground> {
        let active = self.active_window_id()?;
        let Some(win) = active else {
            return Ok(DesktopForeground {
                pid: 0,
                identity: None,
                focused_window_id: None,
            });
        };
        let pid = self.window_pid(win)?.unwrap_or(0);
        let identity = if pid > 0 { identity_for_pid(pid) } else { None };
        Ok(DesktopForeground {
            pid,
            identity,
            focused_window_id: Some(win.to_string()),
        })
    }

    pub fn windows_for_pid(&self, target_pid: u32) -> HelperResult<Vec<DesktopWindow>> {
        let active = self.active_window_id()?;
        let candidates = self.top_level_windows()?;
        let mut out = Vec::new();
        for win in candidates {
            if self.window_pid(win)? != Some(target_pid) {
                continue;
            }
            if let Some(info) = self.inspect_window(win, target_pid, active)? {
                out.push(info);
            }
        }
        Ok(out)
    }

    /// Topmost viewable window containing `point` in root screen coordinates.
    pub fn hit_test(&self, point: NativePoint) -> HelperResult<DesktopHit> {
        let stacked = self.top_level_windows()?;
        // `_NET_CLIENT_LIST_STACKING` and `QueryTree` both return bottom-to-top
        // order, so iterate in reverse to hit the topmost window first.
        for win in stacked.into_iter().rev() {
            let Ok(attrs) = await_reply(self.conn.get_window_attributes(win)) else {
                continue;
            };
            if attrs.map_state != MapState::VIEWABLE {
                continue;
            }
            let Some(frame) = self.window_frame(win)? else {
                continue;
            };
            if point_in_rect(point, frame) {
                let pid = self.window_pid(win)?.unwrap_or(0);
                return Ok(DesktopHit {
                    pid,
                    window_id: Some(win.to_string()),
                    role: None,
                });
            }
        }
        Ok(DesktopHit {
            pid: 0,
            window_id: None,
            role: None,
        })
    }

    /// Milliseconds since the X server last observed user input (MIT-SCREEN-SAVER).
    /// A display that cannot say refuses: an unknown idle time may mean the person
    /// is typing (G8).
    pub fn human_idle_ms(&self) -> HelperResult<u64> {
        await_reply(screensaver::query_info(&self.conn, self.root))
            .map(|reply| u64::from(reply.ms_since_user_input))
            .map_err(|err| {
                HelperError::refused(
                    LINUX_APP_X11_IDLE_UNAVAILABLE,
                    format!("the X server reports no idle time (MIT-SCREEN-SAVER: {err}); refusing input to preserve the human-first fence (G8). BROWX_DESKTOP_HUMAN_IDLE_MS=0 turns the pause off."),
                )
            })
    }

    pub fn capture_window(&self, window_id: &str) -> HelperResult<DesktopCaptureResult> {
        let win = parse_window_id(window_id)?;
        if let Ok(Some(pid)) = self.window_pid(win) {
            if is_protected_pid(pid) {
                return Err(HelperError::refused(
                    DESKTOP_APP_HIGH_REACH,
                    "refusing to capture a protected Linux system, lock-screen, polkit, or portal surface (G9).",
                ));
            }
        }
        let geom = await_reply(self.conn.get_geometry(win)).map_err(|err| {
            HelperError::refused(
                DESKTOP_WINDOW_NOT_FOUND,
                format!("window {window_id} geometry unavailable: {err}"),
            )
        })?;
        let img = await_reply(self.conn.get_image(
            ImageFormat::Z_PIXMAP,
            win,
            0,
            0,
            geom.width,
            geom.height,
            u32::MAX,
        ))
        .map_err(|err| {
            HelperError::refused(
                LINUX_APP_CAPTURE_FAILED,
                format!("X11 GetImage failed for window {window_id}: {err}"),
            )
        })?;
        encode_x11_zpixmap_png(
            &img.data,
            u32::from(geom.width),
            u32::from(geom.height),
            img.depth,
        )
    }

    pub fn send_pointer(&self, event: &DesktopPointerEvent) -> HelperResult<()> {
        let x = event.at.x.round() as i16;
        let y = event.at.y.round() as i16;
        let btn = button_code(event.button);
        match event.kind {
            DesktopPointerKind::Move => {
                self.fake_motion(x, y)?;
            }
            DesktopPointerKind::Down => {
                self.fake_motion(x, y)?;
                self.fake_button(btn, true)?;
            }
            DesktopPointerKind::Up => {
                self.fake_motion(x, y)?;
                self.fake_button(btn, false)?;
            }
            DesktopPointerKind::Click => {
                self.fake_motion(x, y)?;
                self.fake_button(btn, true)?;
                self.fake_button(btn, false)?;
            }
            DesktopPointerKind::DoubleClick => {
                self.fake_motion(x, y)?;
                self.fake_button(btn, true)?;
                self.fake_button(btn, false)?;
                self.fake_button(btn, true)?;
                self.fake_button(btn, false)?;
            }
        }
        self.flush()
    }

    pub fn send_scroll(&self, at: NativePoint, dx: f64, dy: f64) -> HelperResult<()> {
        self.fake_motion(at.x.round() as i16, at.y.round() as i16)?;
        let v_steps = scroll_steps(dy);
        let v_btn = if dy < 0.0 { 4 } else { 5 };
        for _ in 0..v_steps {
            self.fake_button(v_btn, true)?;
            self.fake_button(v_btn, false)?;
        }
        let h_steps = scroll_steps(dx);
        let h_btn = if dx < 0.0 { 6 } else { 7 };
        for _ in 0..h_steps {
            self.fake_button(h_btn, true)?;
            self.fake_button(h_btn, false)?;
        }
        self.flush()
    }

    pub fn send_keys(&self, chord: &DesktopKeyChord) -> HelperResult<()> {
        let keysym = key_name_to_keysym(&chord.key).ok_or_else(|| {
            HelperError::refused(
                LINUX_APP_NO_X11,
                format!("unsupported X11 key name {:?}", chord.key),
            )
        })?;
        let map = self.keyboard_mapping()?;
        let resolved = map.resolve(keysym).ok_or_else(|| {
            HelperError::refused(
                LINUX_APP_NO_X11,
                format!("no X11 keycode mapped for key {:?}", chord.key),
            )
        })?;

        let mut mod_codes = Vec::new();
        for m in &chord.modifiers {
            if let Some(rm) = map.resolve(modifier_keysym(*m)) {
                mod_codes.push(rm.keycode);
            }
        }
        if resolved.needs_shift {
            if let Some(shift) = map.resolve(XK_SHIFT_L) {
                if !mod_codes.contains(&shift.keycode) {
                    mod_codes.push(shift.keycode);
                }
            }
        }

        for &code in &mod_codes {
            self.fake_key(code, true)?;
        }
        self.fake_key(resolved.keycode, true)?;
        self.fake_key(resolved.keycode, false)?;
        for &code in mod_codes.iter().rev() {
            self.fake_key(code, false)?;
        }
        self.flush()
    }

    pub fn send_text_chunk(&self, chunk: &str) -> HelperResult<usize> {
        let map = self.keyboard_mapping()?;
        let shift_code = map.resolve(XK_SHIFT_L).map(|r| r.keycode);
        let mut sent = 0usize;
        for ch in chunk.chars() {
            let keysym = char_to_keysym(ch).ok_or_else(|| {
                HelperError::refused(
                    LINUX_APP_NO_X11,
                    format!(
                        "character U+{:04X} cannot be mapped to an X11 keysym",
                        ch as u32
                    ),
                )
            })?;
            let resolved = map.resolve(keysym).ok_or_else(|| {
                HelperError::refused(
                    LINUX_APP_NO_X11,
                    format!(
                        "character U+{:04X} has no keycode in current X11 keymap",
                        ch as u32
                    ),
                )
            })?;
            if resolved.needs_shift {
                if let Some(sc) = shift_code {
                    self.fake_key(sc, true)?;
                }
            }
            self.fake_key(resolved.keycode, true)?;
            self.fake_key(resolved.keycode, false)?;
            if resolved.needs_shift {
                if let Some(sc) = shift_code {
                    self.fake_key(sc, false)?;
                }
            }
            sent += 1;
        }
        self.flush()?;
        Ok(sent)
    }

    fn keyboard_mapping(&self) -> HelperResult<KeyboardMap> {
        let setup = self.conn.setup();
        let min_keycode = setup.min_keycode;
        let count = setup
            .max_keycode
            .saturating_sub(min_keycode)
            .saturating_add(1);
        let reply =
            await_reply(self.conn.get_keyboard_mapping(min_keycode, count)).map_err(|err| {
                HelperError::refused(
                    LINUX_APP_NO_X11,
                    format!("GetKeyboardMapping failed: {err}"),
                )
            })?;
        Ok(KeyboardMap {
            keysyms: reply.keysyms,
            per_keycode: reply.keysyms_per_keycode,
            min_keycode,
        })
    }

    fn fake_motion(&self, x: i16, y: i16) -> HelperResult<()> {
        self.conn
            .xtest_fake_input(MOTION_NOTIFY, 0, x11rb::CURRENT_TIME, self.root, x, y, 0)
            .map_err(|err| {
                HelperError::refused(LINUX_APP_NO_X11, format!("XTest motion failed: {err}"))
            })?;
        Ok(())
    }

    fn fake_button(&self, button: u8, press: bool) -> HelperResult<()> {
        let kind = if press { BUTTON_PRESS } else { BUTTON_RELEASE };
        self.conn
            .xtest_fake_input(kind, button, x11rb::CURRENT_TIME, self.root, 0, 0, 0)
            .map_err(|err| {
                HelperError::refused(LINUX_APP_NO_X11, format!("XTest button failed: {err}"))
            })?;
        Ok(())
    }

    fn fake_key(&self, keycode: u8, press: bool) -> HelperResult<()> {
        let kind = if press { KEY_PRESS } else { KEY_RELEASE };
        self.conn
            .xtest_fake_input(kind, keycode, x11rb::CURRENT_TIME, self.root, 0, 0, 0)
            .map_err(|err| {
                HelperError::refused(LINUX_APP_NO_X11, format!("XTest key failed: {err}"))
            })?;
        Ok(())
    }

    fn flush(&self) -> HelperResult<()> {
        self.conn.flush().map_err(|err| {
            HelperError::refused(LINUX_APP_NO_X11, format!("X11 flush failed: {err}"))
        })?;
        let _ = await_reply(self.conn.get_input_focus()).map_err(|err| {
            HelperError::refused(LINUX_APP_NO_X11, format!("X11 sync failed: {err}"))
        })?;
        Ok(())
    }

    fn active_window_id(&self) -> HelperResult<Option<Window>> {
        let prop =
            self.get_u32_property(self.root, self.atoms.net_active_window, AtomEnum::WINDOW)?;
        if let Some(w) = prop.filter(|&w| w != 0) {
            return Ok(Some(w));
        }
        // Fallback when no EWMH window manager runs (e.g. bare Xvfb):
        // ask X11 input focus and walk up to its top-level client window.
        let focus = await_reply(self.conn.get_input_focus()).map_err(|err| {
            HelperError::refused(LINUX_APP_NO_X11, format!("GetInputFocus failed: {err}"))
        })?;
        if focus.focus == 0 || focus.focus == 1 || focus.focus == self.root {
            return Ok(None);
        }
        Ok(Some(self.find_client_ancestor(focus.focus)?))
    }

    fn find_client_ancestor(&self, mut win: Window) -> HelperResult<Window> {
        for _ in 0..32 {
            if self.window_pid(win)?.is_some() {
                return Ok(win);
            }
            let Ok(tree) = await_reply(self.conn.query_tree(win)) else {
                break;
            };
            if tree.parent == 0 || tree.parent == self.root {
                break;
            }
            win = tree.parent;
        }
        Ok(win)
    }

    fn top_level_windows(&self) -> HelperResult<Vec<Window>> {
        if let Ok(reply) = await_reply(self.conn.get_property(
            false,
            self.root,
            self.atoms.net_client_list_stacking,
            AtomEnum::WINDOW,
            0,
            4096,
        )) {
            if let Some(iter) = reply.value32() {
                let list: Vec<Window> = iter.collect();
                if !list.is_empty() {
                    return Ok(list);
                }
            }
        }
        // Fallback under Xvfb without EWMH WM: walk root children (recursing one
        // frame level for reparenting WMs like openbox).
        let tree = await_reply(self.conn.query_tree(self.root)).map_err(|err| {
            HelperError::refused(LINUX_APP_NO_X11, format!("QueryTree failed: {err}"))
        })?;
        let mut seen = HashSet::new();
        let mut out = Vec::new();
        for child in tree.children {
            if self.window_pid(child)?.is_some() {
                if seen.insert(child) {
                    out.push(child);
                }
            } else if let Ok(sub) = await_reply(self.conn.query_tree(child)) {
                for grand in sub.children {
                    if self.window_pid(grand)?.is_some() && seen.insert(grand) {
                        out.push(grand);
                    }
                }
            }
        }
        Ok(out)
    }

    fn window_pid(&self, win: Window) -> HelperResult<Option<u32>> {
        self.get_u32_property(win, self.atoms.net_wm_pid, AtomEnum::CARDINAL)
    }

    fn get_u32_property(
        &self,
        win: Window,
        property: Atom,
        prop_type: AtomEnum,
    ) -> HelperResult<Option<u32>> {
        let Ok(reply) = await_reply(
            self.conn
                .get_property(false, win, property, prop_type, 0, 1),
        ) else {
            return Ok(None);
        };
        Ok(reply.value32().and_then(|mut it| it.next()))
    }

    fn window_title(&self, win: Window) -> String {
        if let Ok(reply) = await_reply(self.conn.get_property(
            false,
            win,
            self.atoms.net_wm_name,
            self.atoms.utf8_string,
            0,
            1024,
        )) {
            if !reply.value.is_empty() {
                if let Ok(s) = String::from_utf8(reply.value) {
                    return s;
                }
            }
        }
        if let Ok(reply) = await_reply(self.conn.get_property(
            false,
            win,
            AtomEnum::WM_NAME,
            AtomEnum::STRING,
            0,
            1024,
        )) {
            if !reply.value.is_empty() {
                return String::from_utf8_lossy(&reply.value).into_owned();
            }
        }
        String::new()
    }

    fn window_minimized(&self, win: Window) -> bool {
        let Ok(reply) = await_reply(self.conn.get_property(
            false,
            win,
            self.atoms.net_wm_state,
            AtomEnum::ATOM,
            0,
            64,
        )) else {
            return false;
        };
        reply
            .value32()
            .map(|mut it| it.any(|atom| atom == self.atoms.net_wm_state_hidden))
            .unwrap_or(false)
    }

    fn window_frame(&self, win: Window) -> HelperResult<Option<NativeRect>> {
        let Ok(geom) = await_reply(self.conn.get_geometry(win)) else {
            return Ok(None);
        };
        let Ok(pos) = await_reply(self.conn.translate_coordinates(win, self.root, 0, 0)) else {
            return Ok(None);
        };
        Ok(Some(NativeRect {
            x: f64::from(pos.dst_x),
            y: f64::from(pos.dst_y),
            width: f64::from(geom.width),
            height: f64::from(geom.height),
        }))
    }

    fn inspect_window(
        &self,
        win: Window,
        pid: u32,
        active: Option<Window>,
    ) -> HelperResult<Option<DesktopWindow>> {
        let Ok(attrs) = await_reply(self.conn.get_window_attributes(win)) else {
            return Ok(None);
        };
        let Some(frame) = self.window_frame(win)? else {
            return Ok(None);
        };
        Ok(Some(DesktopWindow {
            window_id: win.to_string(),
            pid,
            title: self.window_title(win),
            frame,
            on_screen: attrs.map_state == MapState::VIEWABLE,
            focused: active == Some(win),
            minimized: self.window_minimized(win),
        }))
    }
}

struct KeyboardMap {
    keysyms: Vec<u32>,
    per_keycode: u8,
    min_keycode: u8,
}

impl KeyboardMap {
    fn resolve(&self, keysym: u32) -> Option<ResolvedKey> {
        lookup_keycode(&self.keysyms, self.per_keycode, self.min_keycode, keysym)
    }
}

fn intern(conn: &RustConnection, name: &[u8]) -> HelperResult<Atom> {
    await_reply(conn.intern_atom(false, name))
        .map(|r| r.atom)
        .map_err(|err| HelperError::refused(LINUX_APP_NO_X11, format!("InternAtom failed: {err}")))
}

fn button_code(button: DesktopMouseButton) -> u8 {
    match button {
        DesktopMouseButton::Left => 1,
        DesktopMouseButton::Middle => 2,
        DesktopMouseButton::Right => 3,
    }
}

fn scroll_steps(delta: f64) -> u32 {
    if delta.abs() < f64::EPSILON {
        return 0;
    }
    let raw = delta.abs().round() as u32;
    raw.clamp(1, MAX_SCROLL_STEPS)
}

fn parse_window_id(window_id: &str) -> HelperResult<Window> {
    window_id.parse::<u32>().map_err(|_| {
        HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("invalid X11 windowId {window_id:?}: expected decimal window id"),
        )
    })
}

pub fn point_in_rect(point: NativePoint, rect: NativeRect) -> bool {
    point.x >= rect.x
        && point.y >= rect.y
        && point.x < rect.x + rect.width
        && point.y < rect.y + rect.height
}
