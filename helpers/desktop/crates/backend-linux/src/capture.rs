//! Pure-Rust pixel conversion and PNG validation/encoding for `captureWindow`.

use std::io::Cursor;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{DesktopCaptureResult, LINUX_APP_CAPTURE_FAILED};

/// Upper bound on a captured PNG payload (16 MiB) to keep helper memory bounded.
pub const MAX_CAPTURE_BYTES: usize = 16 * 1024 * 1024;
/// Upper bound on PNG dimensions (16,384 px per side).
pub const MAX_CAPTURE_DIMENSION: u32 = 16_384;

/// Validate an existing PNG byte buffer (for example from the Wayland
/// Screenshot portal), extract its dimensions, and base64-encode it.
pub fn validate_and_encode_png_bytes(png_bytes: &[u8]) -> HelperResult<DesktopCaptureResult> {
    if png_bytes.is_empty() {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            "captured PNG is empty.",
        ));
    }
    if png_bytes.len() > MAX_CAPTURE_BYTES {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!(
                "captured PNG ({} bytes) exceeds {} byte ceiling.",
                png_bytes.len(),
                MAX_CAPTURE_BYTES
            ),
        ));
    }
    if png_bytes.len() < 8 || &png_bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            "captured image does not have a valid PNG signature.",
        ));
    }
    let decoder = png::Decoder::new(Cursor::new(png_bytes));
    let reader = decoder.read_info().map_err(|e| {
        HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!("captured PNG header is invalid: {e}"),
        )
    })?;
    let info = reader.info();
    if info.width == 0
        || info.height == 0
        || info.width > MAX_CAPTURE_DIMENSION
        || info.height > MAX_CAPTURE_DIMENSION
    {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!(
                "captured PNG dimensions {}x{} are out of bounds.",
                info.width, info.height
            ),
        ));
    }
    Ok(DesktopCaptureResult {
        png_base64: STANDARD.encode(png_bytes),
        width: info.width,
        height: info.height,
    })
}

/// Convert an X11 ZPixmap pixel buffer (32-bit BGRA/BGRX or 24-bit BGR) to
/// tightly packed 8-bit RGBA and encode as a base64 PNG.
pub fn encode_x11_zpixmap_png(
    data: &[u8],
    width: u32,
    height: u32,
    depth: u8,
) -> HelperResult<DesktopCaptureResult> {
    if width == 0 || height == 0 {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            "target window has zero width or height.",
        ));
    }
    let rgba = x11_pixels_to_rgba(data, width, height, depth)?;
    let mut png_bytes = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut png_bytes, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| {
            HelperError::refused(LINUX_APP_CAPTURE_FAILED, format!("PNG header failed: {e}"))
        })?;
        writer.write_image_data(&rgba).map_err(|e| {
            HelperError::refused(LINUX_APP_CAPTURE_FAILED, format!("PNG write failed: {e}"))
        })?;
    }
    Ok(DesktopCaptureResult {
        png_base64: STANDARD.encode(&png_bytes),
        width,
        height,
    })
}

/// Convert X11 LSBFirst ZPixmap bytes to RGBA.
pub fn x11_pixels_to_rgba(
    data: &[u8],
    width: u32,
    height: u32,
    depth: u8,
) -> HelperResult<Vec<u8>> {
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| {
            HelperError::refused(LINUX_APP_CAPTURE_FAILED, "window dimensions overflow")
        })?;
    let expected_32 = pixels.saturating_mul(4);
    let expected_24 = pixels.saturating_mul(3);

    let mut rgba = Vec::with_capacity(expected_32);
    if data.len() >= expected_32 {
        // Standard 32bpp X11 ZPixmap (depth 24 or 32, LSBFirst): B, G, R, A/pad.
        for chunk in data[..expected_32].as_chunks::<4>().0 {
            let alpha = if depth == 32 { chunk[3] } else { 255 };
            rgba.push(chunk[2]);
            rgba.push(chunk[1]);
            rgba.push(chunk[0]);
            rgba.push(alpha);
        }
        return Ok(rgba);
    }
    if data.len() >= expected_24 {
        // Packed 24bpp BGR.
        for chunk in data[..expected_24].as_chunks::<3>().0 {
            rgba.push(chunk[2]);
            rgba.push(chunk[1]);
            rgba.push(chunk[0]);
            rgba.push(255);
        }
        return Ok(rgba);
    }

    Err(HelperError::refused(
        LINUX_APP_CAPTURE_FAILED,
        format!(
            "unexpected X11 image buffer length {} for {width}x{height} (depth {depth})",
            data.len()
        ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_bgra_pixels_to_valid_png() {
        // 2x1 image: first pixel pure red (B=0,G=0,R=255), second pixel blue (B=255,G=0,R=0)
        let bgrx = [0u8, 0, 255, 0, 255, 0, 0, 0];
        let res = encode_x11_zpixmap_png(&bgrx, 2, 1, 24).unwrap();
        assert_eq!(res.width, 2);
        assert_eq!(res.height, 1);
        let raw = STANDARD.decode(&res.png_base64).unwrap();
        assert_eq!(&raw[..8], b"\x89PNG\r\n\x1a\n");
    }

    #[test]
    fn rejects_zero_dimension_capture() {
        let err = encode_x11_zpixmap_png(&[], 0, 10, 24).unwrap_err();
        assert_eq!(err.code, LINUX_APP_CAPTURE_FAILED);
    }

    #[test]
    fn validates_and_encodes_portal_png_bytes() {
        let bgrx = [0u8, 0, 255, 0, 255, 0, 0, 0];
        let encoded = encode_x11_zpixmap_png(&bgrx, 2, 1, 24).unwrap();
        let raw = STANDARD.decode(&encoded.png_base64).unwrap();
        let checked = validate_and_encode_png_bytes(&raw).unwrap();
        assert_eq!(checked.width, 2);
        assert_eq!(checked.height, 1);
        assert_eq!(checked.png_base64, encoded.png_base64);

        assert_eq!(
            validate_and_encode_png_bytes(b"not-a-png")
                .unwrap_err()
                .code,
            LINUX_APP_CAPTURE_FAILED
        );
        assert_eq!(
            validate_and_encode_png_bytes(&[]).unwrap_err().code,
            LINUX_APP_CAPTURE_FAILED
        );
    }
}
