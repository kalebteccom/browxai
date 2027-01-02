//! X11 display operations: window enumeration, foreground active window,
//! stacking-order hit test, screensaver idle time, ZPixmap capture, and XTest
//! synthetic pointer/keyboard input.

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};

use x11rb::connection::Connection;
use x11rb::cookie::Cookie;
use x11rb::errors::{ConnectionError, ReplyError};
use x11rb::protocol::screensaver;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ConnectionExt as _, ImageFormat, KeyButMask, MapState, Window,
};
use x11rb::protocol::xtest::{self, ConnectionExt as _};
use x11rb::rust_connection::RustConnection;
use x11rb::x11_utils::TryParse;

use browxai_desktop_core::{scroll_notches, HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopCaptureResult, DesktopForeground, DesktopHit, DesktopKeyChord, DesktopMouseButton,
    DesktopPointerEvent, DesktopPointerKind, DesktopWindow, NativePoint, NativeRect,
    DESKTOP_APP_HIGH_REACH, DESKTOP_KEY_INVALID, DESKTOP_POINT_NOT_IN_TARGET,
    DESKTOP_WINDOW_NOT_FOUND, LINUX_APP_CAPTURE_FAILED, LINUX_APP_NO_X11,
    LINUX_APP_X11_IDLE_UNAVAILABLE,
};

use crate::capture::{encode_x11_zpixmap_png, validate_capture_dimensions};
use crate::keysym::{
    char_to_keysym, chord_keysym, is_shortcut, lookup_keycode, modifier_keysym, single_char,
    ResolvedKey, XK_SHIFT_L,
};
use crate::proc::{check_protected_pid, identity_for_pid};

const KEY_PRESS: u8 = 2;
const KEY_RELEASE: u8 = 3;
const BUTTON_PRESS: u8 = 4;
const BUTTON_RELEASE: u8 = 5;
const MOTION_NOTIFY: u8 = 6;
/// How deep the window tree is followed, up to a client or down to a point.
const MAX_WINDOW_DEPTH: usize = 32;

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
    broken: AtomicBool,
}

impl X11Client {
    pub fn is_broken(&self) -> bool {
        self.broken.load(Ordering::Acquire)
    }

    fn mark_if_io_error(&self, err: &ConnectionError) {
        if matches!(err, ConnectionError::IoError(_)) {
            self.broken.store(true, Ordering::Release);
        }
    }

    fn mark_if_reply_io_error(&self, err: &ReplyError) {
        if let ReplyError::ConnectionError(conn_err) = err {
            self.mark_if_io_error(conn_err);
        }
    }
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
        Ok(Self {
            conn,
            root,
            atoms,
            broken: AtomicBool::new(false),
        })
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

    /// The process that owns the topmost window at `point` in root screen coordinates,
    /// windows the window manager does not manage included.
    pub fn hit_test(&self, point: NativePoint) -> HelperResult<DesktopHit> {
        let (x, y) = point_to_i16(point)?;
        let chain = self.windows_at(x, y)?;
        let clients = self.managed_windows().unwrap_or_default();
        let hit = pick_hit(&chain, &clients);
        Ok(DesktopHit {
            pid: hit.map_or(0, |(_, pid)| pid),
            window_id: hit.map(|(win, _)| win.to_string()),
            role: None,
        })
    }

    /// The windows under a point, from a child of the root down, each with its pid. The
    /// server answers with the topmost mapped child whose shape takes input there.
    fn windows_at(&self, x: i16, y: i16) -> HelperResult<Vec<(Window, Option<u32>)>> {
        let mut chain = Vec::new();
        let mut parent = self.root;
        while chain.len() < MAX_WINDOW_DEPTH {
            let reply = await_reply(self.conn.translate_coordinates(self.root, parent, x, y))
                .map_err(|err| {
                    self.mark_if_reply_io_error(&err);
                    HelperError::refused(
                        LINUX_APP_NO_X11,
                        format!("the window under the point could not be read: {err}"),
                    )
                })?;
            if reply.child == x11rb::NONE {
                break;
            }
            chain.push((reply.child, self.window_pid(reply.child)?));
            parent = reply.child;
        }
        Ok(chain)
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
        if win == self.root {
            return Err(HelperError::refused(
                DESKTOP_APP_HIGH_REACH,
                "refusing to capture the X11 root window.",
            ));
        }
        let pid = match self.window_pid(win)? {
            Some(pid) if pid > 0 => pid,
            _ => {
                return Err(HelperError::refused(
                    DESKTOP_APP_HIGH_REACH,
                    "cannot determine a valid PID for target X11 window; refusing capture (G9).",
                ));
            }
        };
        match check_protected_pid(pid) {
            Ok(true) => {
                return Err(HelperError::refused(
                    DESKTOP_APP_HIGH_REACH,
                    "refusing to capture a protected Linux system, lock-screen, polkit, or portal surface (G9).",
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
        let geom = await_reply(self.conn.get_geometry(win)).map_err(|err| {
            self.mark_if_reply_io_error(&err);
            HelperError::refused(
                DESKTOP_WINDOW_NOT_FOUND,
                format!("window {window_id} geometry unavailable: {err}"),
            )
        })?;
        validate_capture_dimensions(u32::from(geom.width), u32::from(geom.height))?;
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
            self.mark_if_reply_io_error(&err);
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
        let (x, y) = point_to_i16(event.at)?;
        let btn = button_code(event.button);
        let mut result = self.fake_motion(x, y);
        if result.is_ok() {
            result = match event.kind {
                DesktopPointerKind::Move => Ok(()),
                DesktopPointerKind::Down => {
                    let press = self.fake_button(btn, true);
                    if press.is_err() {
                        let _ = self.fake_button(btn, false);
                    }
                    press
                }
                DesktopPointerKind::Up => self.fake_button(btn, false),
                DesktopPointerKind::Click => {
                    let press = self.fake_button(btn, true);
                    let release = self.fake_button(btn, false);
                    press.and(release)
                }
                DesktopPointerKind::DoubleClick => {
                    let p1 = self.fake_button(btn, true);
                    let r1 = self.fake_button(btn, false);
                    let first = p1.and(r1);
                    if first.is_ok() {
                        let p2 = self.fake_button(btn, true);
                        let r2 = self.fake_button(btn, false);
                        p2.and(r2)
                    } else {
                        first
                    }
                }
            };
        }
        let flush = self.flush();
        result.and(flush)
    }

    /// Release `button` where the pointer is.
    pub fn release_button(&self, button: DesktopMouseButton) -> HelperResult<()> {
        let release = self.fake_button(button_code(button), false);
        let flush = self.flush();
        release.and(flush)
    }

    pub fn send_scroll(&self, at: NativePoint, dx: f64, dy: f64) -> HelperResult<()> {
        let (x, y) = point_to_i16(at)?;
        self.fake_motion(x, y)?;
        let v_notches = scroll_notches(dy);
        let v_btn = if v_notches < 0 { 4 } else { 5 };
        for _ in 0..v_notches.unsigned_abs() {
            let press = self.fake_button(v_btn, true);
            let release = self.fake_button(v_btn, false);
            if let Err(err) = press.and(release) {
                let _ = self.flush();
                return Err(err);
            }
        }
        let h_notches = scroll_notches(dx);
        let h_btn = if h_notches < 0 { 6 } else { 7 };
        for _ in 0..h_notches.unsigned_abs() {
            let press = self.fake_button(h_btn, true);
            let release = self.fake_button(h_btn, false);
            if let Err(err) = press.and(release) {
                let _ = self.flush();
                return Err(err);
            }
        }
        self.flush()
    }

    pub fn send_keys(&self, chord: &DesktopKeyChord) -> HelperResult<()> {
        let keysym = chord_keysym(chord).ok_or_else(|| {
            HelperError::refused(
                LINUX_APP_NO_X11,
                format!("unsupported X11 key name {:?}", chord.key),
            )
        })?;
        let map = self.keyboard_mapping()?;
        // Without Control, Alt or Meta a character is typed text. A shortcut names a key.
        let resolved = match single_char(&chord.key).filter(|_| !is_shortcut(chord)) {
            Some(ch) => map.resolve_char(ch)?,
            None => map.resolve(keysym).ok_or_else(|| {
                HelperError::refused(
                    LINUX_APP_NO_X11,
                    format!("no X11 keycode mapped for key {:?}", chord.key),
                )
            })?,
        };

        let mut mod_codes = Vec::new();
        for m in dedup_preserve_order(chord.modifiers.iter().copied()) {
            let rm = map.resolve(modifier_keysym(m)).ok_or_else(|| {
                HelperError::refused(
                    LINUX_APP_NO_X11,
                    format!("no X11 keycode mapped for modifier {m:?}"),
                )
            })?;
            if !mod_codes.contains(&rm.keycode) {
                mod_codes.push(rm.keycode);
            }
        }
        if resolved.needs_shift {
            let shift = map.resolve(XK_SHIFT_L).ok_or_else(|| {
                HelperError::refused(
                    LINUX_APP_NO_X11,
                    format!(
                        "no X11 keycode mapped for Shift required by key {:?}",
                        chord.key
                    ),
                )
            })?;
            if !mod_codes.contains(&shift.keycode) {
                mod_codes.push(shift.keycode);
            }
        }

        let mut attempted_mods = 0usize;
        let mut result = Ok(());
        for &code in &mod_codes {
            attempted_mods += 1;
            result = self.fake_key(code, true);
            if result.is_err() {
                break;
            }
        }
        if result.is_ok() {
            let press = self.fake_key(resolved.keycode, true);
            let release = self.fake_key(resolved.keycode, false);
            result = press.and(release);
        }
        for &code in mod_codes[..attempted_mods].iter().rev() {
            let _ = self.fake_key(code, false);
        }
        let flush = self.flush();
        result.and(flush)
    }

    /// Type `chunk`. Returns how many UTF-16 code units went out, and the error when
    /// not all did. A character without a key refuses before the first one is typed.
    pub fn send_text_chunk(&self, chunk: &str) -> (usize, HelperResult<()>) {
        let mut typed = 0usize;
        let result = self.type_chars(chunk, &mut typed);
        (typed, result)
    }

    fn type_chars(&self, chunk: &str, typed: &mut usize) -> HelperResult<()> {
        let map = self.keyboard_mapping()?;
        let keys = map.keys_for(chunk)?;
        let shift = map.resolve(XK_SHIFT_L).map(|r| r.keycode);
        for (key, units) in keys {
            // `keys_for` refused a shifted key on a keymap without Shift.
            let shift = shift.filter(|_| key.needs_shift);
            if let Err(err) = self.tap_key(key.keycode, shift) {
                let _ = self.flush();
                return Err(err);
            }
            *typed += units;
        }
        self.flush()
    }

    /// Press and release a key, with Shift around it when given. Every attempted press
    /// gets a release.
    fn tap_key(&self, keycode: u8, shift: Option<u8>) -> HelperResult<()> {
        let shifted = shift.map_or(Ok(()), |code| self.fake_key(code, true));
        let tapped = if shifted.is_ok() {
            let press = self.fake_key(keycode, true);
            let release = self.fake_key(keycode, false);
            press.and(release)
        } else {
            Ok(())
        };
        let unshifted = shift.map_or(Ok(()), |code| self.fake_key(code, false));
        shifted.and(tapped).and(unshifted)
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
        // The core state carries the active layout group in bits 13 and 14. Without it
        // the first group is taken, with Caps Lock off.
        let state = await_reply(self.conn.query_pointer(self.root))
            .map_or(0, |reply| u16::from(reply.mask));
        Ok(KeyboardMap {
            keysyms: reply.keysyms,
            per_keycode: reply.keysyms_per_keycode,
            min_keycode,
            group: ((state >> 13) & 0b11) as u8,
            caps_lock: state & u16::from(KeyButMask::LOCK) != 0,
        })
    }

    fn fake_motion(&self, x: i16, y: i16) -> HelperResult<()> {
        self.conn
            .xtest_fake_input(MOTION_NOTIFY, 0, x11rb::CURRENT_TIME, self.root, x, y, 0)
            .map_err(|err| {
                self.mark_if_io_error(&err);
                HelperError::refused(LINUX_APP_NO_X11, format!("XTest motion failed: {err}"))
            })?;
        Ok(())
    }

    fn fake_button(&self, button: u8, press: bool) -> HelperResult<()> {
        let kind = if press { BUTTON_PRESS } else { BUTTON_RELEASE };
        self.conn
            .xtest_fake_input(kind, button, x11rb::CURRENT_TIME, self.root, 0, 0, 0)
            .map_err(|err| {
                self.mark_if_io_error(&err);
                HelperError::refused(LINUX_APP_NO_X11, format!("XTest button failed: {err}"))
            })?;
        Ok(())
    }

    fn fake_key(&self, keycode: u8, press: bool) -> HelperResult<()> {
        let kind = if press { KEY_PRESS } else { KEY_RELEASE };
        self.conn
            .xtest_fake_input(kind, keycode, x11rb::CURRENT_TIME, self.root, 0, 0, 0)
            .map_err(|err| {
                self.mark_if_io_error(&err);
                HelperError::refused(LINUX_APP_NO_X11, format!("XTest key failed: {err}"))
            })?;
        Ok(())
    }

    fn flush(&self) -> HelperResult<()> {
        self.conn.flush().map_err(|err| {
            self.mark_if_io_error(&err);
            HelperError::refused(LINUX_APP_NO_X11, format!("X11 flush failed: {err}"))
        })?;
        let _ = await_reply(self.conn.get_input_focus()).map_err(|err| {
            self.mark_if_reply_io_error(&err);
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
        for _ in 0..MAX_WINDOW_DEPTH {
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

    /// The window manager's client list, or `None` when there is none or it is empty.
    fn managed_windows(&self) -> Option<Vec<Window>> {
        let reply = await_reply(self.conn.get_property(
            false,
            self.root,
            self.atoms.net_client_list_stacking,
            AtomEnum::WINDOW,
            0,
            4096,
        ))
        .ok()?;
        let list: Vec<Window> = reply.value32()?.collect();
        (!list.is_empty()).then_some(list)
    }

    fn top_level_windows(&self) -> HelperResult<Vec<Window>> {
        if let Some(list) = self.managed_windows() {
            return Ok(list);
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
        let reply = match await_reply(
            self.conn
                .get_property(false, win, property, prop_type, 0, 1),
        ) {
            Ok(reply) => reply,
            Err(ReplyError::ConnectionError(err)) => {
                self.mark_if_io_error(&err);
                return Err(HelperError::refused(
                    LINUX_APP_NO_X11,
                    format!("X11 GetProperty connection error: {err}"),
                ));
            }
            Err(_) => return Ok(None),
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
    /// The layout group in use, 0 for the first.
    group: u8,
    caps_lock: bool,
}

impl KeyboardMap {
    fn lookup(&self, keysym: u32, group: u8) -> Option<ResolvedKey> {
        lookup_keycode(
            &self.keysyms,
            self.per_keycode,
            self.min_keycode,
            keysym,
            group,
        )
    }

    /// The key for a named key, a modifier or a shortcut: of the active group, else of
    /// the first, where a shortcut's Latin letter is on a layout without one.
    fn resolve(&self, keysym: u32) -> Option<ResolvedKey> {
        self.lookup(keysym, self.group)
            .or_else(|| self.lookup(keysym, 0))
    }

    /// The key that types `ch` on the active group with the locks as they are.
    fn resolve_char(&self, ch: char) -> HelperResult<ResolvedKey> {
        let code = ch as u32;
        let keysym = char_to_keysym(ch).ok_or_else(|| {
            HelperError::refused(
                LINUX_APP_NO_X11,
                format!("character U+{code:04X} cannot be mapped to an X11 keysym"),
            )
        })?;
        if self.caps_lock && (ch.is_lowercase() || ch.is_uppercase()) {
            return Err(HelperError::refused(
                DESKTOP_KEY_INVALID,
                "Caps Lock is on, so letters would come out in the other case; nothing was typed. Ask the person to turn it off.",
            ));
        }
        let key = if ch.is_control() {
            self.resolve(keysym)
        } else {
            self.lookup(keysym, self.group)
        };
        let key = key.ok_or_else(|| {
            if self.group == 0 {
                HelperError::refused(
                    LINUX_APP_NO_X11,
                    format!("character U+{code:04X} has no keycode in current X11 keymap"),
                )
            } else {
                HelperError::refused(
                    DESKTOP_KEY_INVALID,
                    format!("character U+{code:04X} is not on the keyboard layout in use. Ask the person to switch the layout."),
                )
            }
        })?;
        if key.needs_shift && self.resolve(XK_SHIFT_L).is_none() {
            return Err(HelperError::refused(
                LINUX_APP_NO_X11,
                format!("character U+{code:04X} requires Shift but Shift has no X11 keycode"),
            ));
        }
        Ok(key)
    }

    /// The key for each character of `text`, with its length in UTF-16 code units.
    fn keys_for(&self, text: &str) -> HelperResult<Vec<(ResolvedKey, usize)>> {
        text.chars()
            .map(|ch| Ok((self.resolve_char(ch)?, ch.len_utf16())))
            .collect()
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

fn dedup_preserve_order<T: PartialEq + Copy>(items: impl IntoIterator<Item = T>) -> Vec<T> {
    let mut out = Vec::new();
    for item in items {
        if !out.contains(&item) {
            out.push(item);
        }
    }
    out
}

fn point_to_i16(point: NativePoint) -> HelperResult<(i16, i16)> {
    if !point.x.is_finite() || !point.y.is_finite() {
        return Err(HelperError::refused(
            DESKTOP_POINT_NOT_IN_TARGET,
            "pointer coordinates must be finite.",
        ));
    }
    let rx = point.x.round();
    let ry = point.y.round();
    if rx < f64::from(i16::MIN)
        || rx > f64::from(i16::MAX)
        || ry < f64::from(i16::MIN)
        || ry > f64::from(i16::MAX)
    {
        return Err(HelperError::refused(
            DESKTOP_POINT_NOT_IN_TARGET,
            format!("pointer coordinates ({rx}, {ry}) exceed X11 i16 range."),
        ));
    }
    Ok((rx as i16, ry as i16))
}

fn parse_window_id(window_id: &str) -> HelperResult<Window> {
    window_id.parse::<u32>().map_err(|_| {
        HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("invalid X11 windowId {window_id:?}: expected decimal window id"),
        )
    })
}

/// The window a pointer event at a point goes to, from `chain`: the windows under
/// the point with their pids, a child of the root first. That is the managed client
/// among them, else the first that names a process, such as a menu or a notification
/// the window manager does not manage.
fn pick_hit(chain: &[(Window, Option<u32>)], clients: &[Window]) -> Option<(Window, u32)> {
    let client = chain.iter().find(|(win, _)| clients.contains(win));
    let named = || chain.iter().find(|(_, pid)| pid.is_some());
    let &(win, pid) = client.or_else(named)?;
    Some((win, pid.unwrap_or(0)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use browxai_desktop_protocol::DesktopModifier;

    #[test]
    fn the_topmost_window_answers_the_hit_test() {
        // A frame of the window manager (pid 1) around a client (pid 20).
        let framed = [(5, Some(1)), (6, Some(20)), (7, None)];
        assert_eq!(pick_hit(&framed, &[6, 9]), Some((6, 20)));
        // A window that is not managed is over every client.
        assert_eq!(pick_hit(&[(8, Some(30))], &[6, 9]), Some((8, 30)));
        assert_eq!(pick_hit(&[(8, None)], &[6, 9]), None);
        // A client that names no process is nobody's.
        assert_eq!(pick_hit(&[(6, None), (7, Some(20))], &[6]), Some((6, 0)));
        assert_eq!(pick_hit(&[], &[6]), None);
    }

    /// Keycode 8 gives a/A, then Cyrillic in the second group. Keycode 9 is Shift in both.
    fn keyboard(group: u8, caps_lock: bool) -> KeyboardMap {
        let (ef, capital_ef) = (0x0100_0444, 0x0100_0424);
        KeyboardMap {
            keysyms: vec![
                u32::from(b'a'),
                u32::from(b'A'),
                ef,
                capital_ef,
                XK_SHIFT_L,
                0,
                XK_SHIFT_L,
                0,
            ],
            per_keycode: 4,
            min_keycode: 8,
            group,
            caps_lock,
        }
    }

    fn strokes(map: &KeyboardMap, text: &str) -> HelperResult<Vec<(u8, bool)>> {
        let keys = map.keys_for(text)?;
        Ok(keys
            .iter()
            .map(|(key, _)| (key.keycode, key.needs_shift))
            .collect())
    }

    #[test]
    fn text_is_resolved_on_the_active_layout_group() {
        let first = keyboard(0, false);
        assert_eq!(strokes(&first, "aA").unwrap(), [(8, false), (8, true)]);
        let second = keyboard(1, false);
        assert_eq!(strokes(&second, "\u{444}").unwrap(), [(8, false)]);
        let err = strokes(&second, "a").unwrap_err();
        assert_eq!(err.code, DESKTOP_KEY_INVALID);
        // A shortcut names the key, whatever the active group.
        assert_eq!(second.resolve(u32::from(b'a')).unwrap().keycode, 8);
    }

    #[test]
    fn letters_are_refused_while_caps_lock_is_on() {
        let map = keyboard(0, true);
        assert_eq!(strokes(&map, "a").unwrap_err().code, DESKTOP_KEY_INVALID);
        assert!(map.resolve(u32::from(b'a')).is_some());
    }

    #[test]
    fn a_character_without_a_key_refuses_the_whole_chunk() {
        let err = strokes(&keyboard(0, false), "a\u{20AC}").unwrap_err();
        assert_eq!(err.code, LINUX_APP_NO_X11);
    }

    #[test]
    fn point_to_i16_rejects_non_finite_and_out_of_range() {
        assert_eq!(
            point_to_i16(NativePoint { x: 10.4, y: -20.6 }).unwrap(),
            (10, -21)
        );
        assert_eq!(
            point_to_i16(NativePoint {
                x: f64::NAN,
                y: 0.0
            })
            .unwrap_err()
            .code,
            DESKTOP_POINT_NOT_IN_TARGET
        );
        assert_eq!(
            point_to_i16(NativePoint {
                x: f64::from(i16::MAX) + 1.0,
                y: 0.0
            })
            .unwrap_err()
            .code,
            DESKTOP_POINT_NOT_IN_TARGET
        );
    }

    #[test]
    fn dedup_preserve_order_removes_duplicate_modifiers() {
        let deduped = dedup_preserve_order([
            DesktopModifier::Control,
            DesktopModifier::Shift,
            DesktopModifier::Control,
            DesktopModifier::Alt,
            DesktopModifier::Shift,
        ]);
        assert_eq!(
            deduped,
            vec![
                DesktopModifier::Control,
                DesktopModifier::Shift,
                DesktopModifier::Alt,
            ]
        );
    }
}
