//! Pure-Rust pixel conversion and PNG validation/encoding for `captureWindow`.

use std::io::{Cursor, Write};

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{DesktopCaptureResult, LINUX_APP_CAPTURE_FAILED};

/// Upper bound on a captured PNG payload (16 MiB) to keep helper memory bounded.
pub const MAX_CAPTURE_BYTES: usize = 16 * 1024 * 1024;
/// Upper bound on PNG dimensions (16,384 px per side).
pub const MAX_CAPTURE_DIMENSION: u32 = 16_384;

/// Validate capture dimensions against zero and [`MAX_CAPTURE_DIMENSION`].
pub fn validate_capture_dimensions(width: u32, height: u32) -> HelperResult<()> {
    if width == 0 || height == 0 {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            "target window has zero width or height.",
        ));
    }
    if width > MAX_CAPTURE_DIMENSION || height > MAX_CAPTURE_DIMENSION {
        return Err(HelperError::refused(
            LINUX_APP_CAPTURE_FAILED,
            format!(
                "captured dimensions {width}x{height} exceed {MAX_CAPTURE_DIMENSION}px ceiling."
            ),
        ));
    }
    Ok(())
}

/// Write adapter that fails fast once an encoded payload would exceed `limit`.
struct BoundedWriter {
    buf: Vec<u8>,
    limit: usize,
}

impl BoundedWriter {
    fn new(limit: usize) -> Self {
        Self {
            buf: Vec::new(),
            limit,
        }
    }
}

impl Write for BoundedWriter {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        let next = self.buf.len().checked_add(data.len()).ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "encoded PNG size overflowed",
            )
        })?;
        if next > self.limit {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("encoded PNG exceeds {} byte ceiling", self.limit),
            ));
        }
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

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
    validate_capture_dimensions(info.width, info.height)?;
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
    validate_capture_dimensions(width, height)?;
    let rgba = x11_pixels_to_rgba(data, width, height, depth)?;
    let mut bounded = BoundedWriter::new(MAX_CAPTURE_BYTES);
    {
        let mut encoder = png::Encoder::new(&mut bounded, width, height);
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
        png_base64: STANDARD.encode(&bounded.buf),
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
    validate_capture_dimensions(width, height)?;
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| {
            HelperError::refused(LINUX_APP_CAPTURE_FAILED, "window dimensions overflow")
        })?;
    let expected_32 = pixels.checked_mul(4).ok_or_else(|| {
        HelperError::refused(LINUX_APP_CAPTURE_FAILED, "window buffer size overflow")
    })?;
    let expected_24 = pixels.checked_mul(3).ok_or_else(|| {
        HelperError::refused(LINUX_APP_CAPTURE_FAILED, "window buffer size overflow")
    })?;

    if data.len() >= expected_32 {
        let mut rgba = Vec::new();
        rgba.try_reserve_exact(expected_32).map_err(|_| {
            HelperError::refused(
                LINUX_APP_CAPTURE_FAILED,
                "insufficient memory for capture buffer",
            )
        })?;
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
        let mut rgba = Vec::new();
        rgba.try_reserve_exact(expected_32).map_err(|_| {
            HelperError::refused(
                LINUX_APP_CAPTURE_FAILED,
                "insufficient memory for capture buffer",
            )
        })?;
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

    #[test]
    fn rejects_oversized_dimensions_and_empty_huge_buffer_without_oom() {
        let too_big = MAX_CAPTURE_DIMENSION + 1;
        assert_eq!(
            encode_x11_zpixmap_png(&[], too_big, 1, 24)
                .unwrap_err()
                .code,
            LINUX_APP_CAPTURE_FAILED
        );
        assert_eq!(
            x11_pixels_to_rgba(&[], 1, too_big, 24).unwrap_err().code,
            LINUX_APP_CAPTURE_FAILED
        );
        // Valid maximum dimensions with empty data must fail on length check before allocating.
        let err =
            x11_pixels_to_rgba(&[], MAX_CAPTURE_DIMENSION, MAX_CAPTURE_DIMENSION, 24).unwrap_err();
        assert_eq!(err.code, LINUX_APP_CAPTURE_FAILED);
    }

    #[test]
    fn bounded_writer_enforces_byte_limit() {
        let mut writer = BoundedWriter::new(4);
        assert_eq!(writer.write(b"ab").unwrap(), 2);
        assert_eq!(writer.write(b"cd").unwrap(), 2);
        assert_eq!(
            writer.write(b"e").unwrap_err().kind(),
            std::io::ErrorKind::InvalidData
        );
        assert_eq!(writer.buf, b"abcd");
    }
}
