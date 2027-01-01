//! Pure-Rust Windows BGRA DIB pixel conversion, size caps, and PNG encoding for
//! `captureWindow` (RFC 0016). Compiles and runs unit tests on every OS.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use browxai_desktop_core::{HelperError, HelperResult};
use browxai_desktop_protocol::{DesktopCaptureResult, WINDOWS_APP_CAPTURE_FAILED};

/// Maximum captured window width or height in physical pixels.
pub const MAX_CAPTURE_DIM: u32 = 8192;

/// Maximum captured pixel count (32 megapixels, bounding allocation size).
pub const MAX_CAPTURE_PIXELS: u64 = 33_554_432;

/// Maximum encoded PNG payload size in bytes (16 MiB) before base64 encoding.
pub const MAX_CAPTURE_PNG_BYTES: usize = 16 * 1024 * 1024;

struct BoundedWriter<'a> {
    inner: &'a mut Vec<u8>,
    max_bytes: usize,
}

impl std::io::Write for BoundedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let new_len = self.inner.len().checked_add(buf.len()).ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "PNG output size overflow")
        })?;
        if new_len > self.max_bytes {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("encoded PNG size exceeds {} byte cap", self.max_bytes),
            ));
        }
        self.inner.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Validate window capture dimensions against zero and upper safety caps.
pub fn validate_capture_dimensions(width: u32, height: u32) -> HelperResult<usize> {
    if width == 0 || height == 0 {
        return Err(HelperError::refused(
            WINDOWS_APP_CAPTURE_FAILED,
            "target window has zero width or height (possibly minimized or occluded).",
        ));
    }
    if width > MAX_CAPTURE_DIM || height > MAX_CAPTURE_DIM {
        return Err(HelperError::refused(
            WINDOWS_APP_CAPTURE_FAILED,
            format!("window dimensions {width}x{height} exceed maximum {MAX_CAPTURE_DIM}px cap."),
        ));
    }
    let pixels = u64::from(width) * u64::from(height);
    if pixels > MAX_CAPTURE_PIXELS {
        return Err(HelperError::refused(
            WINDOWS_APP_CAPTURE_FAILED,
            format!("window pixel count {pixels} exceeds {MAX_CAPTURE_PIXELS} cap."),
        ));
    }
    usize::try_from(pixels * 4).map_err(|_| {
        HelperError::refused(
            WINDOWS_APP_CAPTURE_FAILED,
            "window capture byte length overflow.",
        )
    })
}

/// Convert a tightly packed 32bpp top-down BGRA/BGRX buffer (from
/// `PrintWindow(..., PW_RENDERFULLCONTENT)` or `Windows.Graphics.Capture`) to
/// opaque 8-bit RGBA and encode as a base64 PNG.
pub fn encode_bgra_top_down_png(
    bgra: &[u8],
    width: u32,
    height: u32,
) -> HelperResult<DesktopCaptureResult> {
    let expected = validate_capture_dimensions(width, height)?;
    if bgra.len() < expected {
        return Err(HelperError::refused(
            WINDOWS_APP_CAPTURE_FAILED,
            format!(
                "capture buffer length {} is smaller than expected {} bytes for {width}x{height}.",
                bgra.len(),
                expected
            ),
        ));
    }

    let mut rgba = Vec::with_capacity(expected);
    for px in bgra[..expected].as_chunks::<4>().0 {
        rgba.push(px[2]); // R
        rgba.push(px[1]); // G
        rgba.push(px[0]); // B
        rgba.push(255); // opaque A (GDI/PrintWindow alpha channel is often zeroed)
    }

    let mut png_bytes = Vec::new();
    {
        let bounded = BoundedWriter {
            inner: &mut png_bytes,
            max_bytes: MAX_CAPTURE_PNG_BYTES,
        };
        let mut encoder = png::Encoder::new(bounded, width, height);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        let mut writer = encoder.write_header().map_err(|e| {
            HelperError::refused(
                WINDOWS_APP_CAPTURE_FAILED,
                format!("PNG header failed: {e}"),
            )
        })?;
        writer.write_image_data(&rgba).map_err(|e| {
            HelperError::refused(WINDOWS_APP_CAPTURE_FAILED, format!("PNG write failed: {e}"))
        })?;
    }

    if png_bytes.len() > MAX_CAPTURE_PNG_BYTES {
        return Err(HelperError::refused(
            WINDOWS_APP_CAPTURE_FAILED,
            format!(
                "encoded PNG size {} exceeds {} byte cap.",
                png_bytes.len(),
                MAX_CAPTURE_PNG_BYTES
            ),
        ));
    }

    Ok(DesktopCaptureResult {
        png_base64: STANDARD.encode(&png_bytes),
        width,
        height,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_top_down_bgra_to_valid_opaque_png() {
        // 2x1: pixel 0 red (B=0,G=0,R=255,A=0), pixel 1 blue (B=255,G=0,R=0,A=0).
        let bgra = [0u8, 0, 255, 0, 255, 0, 0, 0];
        let res = encode_bgra_top_down_png(&bgra, 2, 1).unwrap();
        assert_eq!(res.width, 2);
        assert_eq!(res.height, 1);
        let raw = STANDARD.decode(&res.png_base64).unwrap();
        assert_eq!(&raw[..8], b"\x89PNG\r\n\x1a\n");

        let decoder = png::Decoder::new(std::io::Cursor::new(&raw));
        let mut reader = decoder.read_info().unwrap();
        let mut out = vec![0u8; reader.output_buffer_size().unwrap()];
        let info = reader.next_frame(&mut out).unwrap();
        assert_eq!(
            &out[..info.buffer_size()],
            &[255, 0, 0, 255, 0, 0, 255, 255]
        );
    }

    #[test]
    fn rejects_zero_oversized_and_truncated_captures() {
        assert_eq!(
            encode_bgra_top_down_png(&[], 0, 10).unwrap_err().code,
            WINDOWS_APP_CAPTURE_FAILED
        );
        assert_eq!(
            validate_capture_dimensions(MAX_CAPTURE_DIM + 1, 100)
                .unwrap_err()
                .code,
            WINDOWS_APP_CAPTURE_FAILED
        );
        assert_eq!(
            validate_capture_dimensions(8000, 8000).unwrap_err().code,
            WINDOWS_APP_CAPTURE_FAILED
        );
        assert_eq!(
            encode_bgra_top_down_png(&[0u8; 4], 2, 1).unwrap_err().code,
            WINDOWS_APP_CAPTURE_FAILED
        );
    }

    #[test]
    fn bounded_writer_fails_fast_over_cap() {
        use std::io::Write;

        let mut buf = Vec::new();
        let mut writer = BoundedWriter {
            inner: &mut buf,
            max_bytes: 8,
        };
        assert_eq!(writer.write(b"12345").unwrap(), 5);
        let err = writer.write(b"6789").unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        assert_eq!(buf, b"12345");
    }
}
