//! Windows bounded window screenshot capture via `PrintWindow(PW_RENDERFULLCONTENT)`
//! into a 32bpp top-down DIB section (RFC 0016). Compiled only on `cfg(windows)`.

use std::ffi::c_void;
use std::mem::size_of;
use std::ptr;

use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetWindowDC, ReleaseDC,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{IsIconic, IsWindowVisible};

use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{
    DesktopCaptureResult, DESKTOP_APP_HIGH_REACH, DESKTOP_WINDOW_NOT_FOUND,
    WINDOWS_APP_CAPTURE_FAILED,
};

use crate::capture::{encode_bgra_top_down_png, validate_capture_dimensions};
use crate::identity::parse_hwnd;
use crate::input::{is_denied_system_surface, require_not_stopped};
use crate::win32::{ensure_not_elevated, process_exe_basename, window_pid, window_rect};

/// Win32 `PW_RENDERFULLCONTENT` (captures DWM-composed/DirectComposition content).
const PW_RENDERFULLCONTENT: u32 = 0x0000_0002;

struct WindowDcGuard(HWND, HDC);
impl Drop for WindowDcGuard {
    fn drop(&mut self) {
        if !self.1.is_invalid() {
            // SAFETY: releases window DC acquired by `GetWindowDC`.
            let _ = unsafe { ReleaseDC(Some(self.0), self.1) };
        }
    }
}

struct MemDcGuard(HDC);
impl Drop for MemDcGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            // SAFETY: deletes memory DC created by `CreateCompatibleDC`.
            let _ = unsafe { DeleteDC(self.0) };
        }
    }
}

struct BitmapGuard(HBITMAP);
impl Drop for BitmapGuard {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            // SAFETY: deletes GDI bitmap created by `CreateDIBSection`.
            let _ = unsafe { DeleteObject(HGDIOBJ(self.0 .0)) };
        }
    }
}

/// Capture `window_id` as a bounded opaque PNG, enforcing non-elevated target,
/// non-system-surface, visible/non-minimized state, and dimension/size caps.
pub fn capture_window_png(window_id: &str) -> HelperResult<DesktopCaptureResult> {
    require_not_stopped()?;
    let hwnd_val =
        parse_hwnd(window_id).map_err(|e| HelperError::refused(DESKTOP_WINDOW_NOT_FOUND, e))?;
    let hwnd = HWND(hwnd_val as *mut c_void);
    let owner_pid = window_pid(hwnd);
    if owner_pid == 0 {
        return Err(HelperError::refused(
            DESKTOP_WINDOW_NOT_FOUND,
            format!("window '{window_id}' has no owning process."),
        ));
    }
    ensure_not_elevated(owner_pid)?;
    let Some(exe) = process_exe_basename(owner_pid) else {
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            "refusing to capture a window whose owning executable cannot be verified.",
        ));
    };
    if is_denied_system_surface(&exe) {
        return Err(HelperError::refused(
            DESKTOP_APP_HIGH_REACH,
            "refusing to capture a protected Windows system surface.",
        ));
    }

    // SAFETY: checks window visibility and iconic (minimized) state.
    let visible = unsafe { IsWindowVisible(hwnd) }.as_bool();
    let minimized = unsafe { IsIconic(hwnd) }.as_bool();
    if !visible || minimized {
        return Err(HelperError::refused(
            WINDOWS_APP_CAPTURE_FAILED,
            format!("window '{window_id}' is minimized or not visible; restore it before capture."),
        ));
    }

    let rect = window_rect(hwnd);
    let width = rect.width.round().max(0.0) as u32;
    let height = rect.height.round().max(0.0) as u32;
    let byte_len = validate_capture_dimensions(width, height)?;

    // SAFETY: allocates a 32bpp top-down DIB section and renders `hwnd` into it via `PrintWindow`.
    let bgra = unsafe {
        let win_dc = GetWindowDC(Some(hwnd));
        if win_dc.is_invalid() {
            return Err(HelperError::refused(
                WINDOWS_APP_CAPTURE_FAILED,
                format!("GetWindowDC({window_id}) failed."),
            ));
        }
        let _win_dc_guard = WindowDcGuard(hwnd, win_dc);

        let mem_dc = CreateCompatibleDC(Some(win_dc));
        if mem_dc.is_invalid() {
            return Err(HelperError::refused(
                WINDOWS_APP_CAPTURE_FAILED,
                "CreateCompatibleDC failed.",
            ));
        }
        let _mem_dc_guard = MemDcGuard(mem_dc);

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                // Negative height requests a top-down DIB matching `encode_bgra_top_down_png`.
                biHeight: -(height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };

        let mut bits: *mut c_void = ptr::null_mut();
        let bitmap = CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0)
            .map_err(|e| {
                HelperError::refused(
                    WINDOWS_APP_CAPTURE_FAILED,
                    format!("CreateDIBSection failed: {e}"),
                )
            })?;
        let _bmp_guard = BitmapGuard(bitmap);
        if bitmap.is_invalid() || bits.is_null() {
            return Err(HelperError::refused(
                WINDOWS_APP_CAPTURE_FAILED,
                "CreateDIBSection returned a null pixel buffer.",
            ));
        }

        let prev = SelectObject(mem_dc, HGDIOBJ(bitmap.0));
        if prev.is_invalid() {
            return Err(HelperError::refused(
                WINDOWS_APP_CAPTURE_FAILED,
                "SelectObject failed for capture DIB section.",
            ));
        }
        let ok = PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(PW_RENDERFULLCONTENT)).as_bool();
        let _ = SelectObject(mem_dc, prev);
        if !ok {
            return Err(HelperError::refused(
                WINDOWS_APP_CAPTURE_FAILED,
                format!("PrintWindow({window_id}, PW_RENDERFULLCONTENT) failed."),
            ));
        }
        let _ = GdiFlush();

        std::slice::from_raw_parts(bits.cast::<u8>(), byte_len).to_vec()
    };

    encode_bgra_top_down_png(&bgra, width, height)
}
