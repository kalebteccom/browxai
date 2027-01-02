//! Scroll deltas in pixels, as the daemon sends them, to wheel notches.

/// Pixels one wheel notch scrolls.
const NOTCH_PX: f64 = 120.0;
const MAX_NOTCHES: f64 = 20.0;

/// Whole wheel notches for a delta in pixels, with its sign: any delta of a pixel
/// or more is at least one notch, and one call sends at most 20.
pub fn scroll_notches(delta_px: f64) -> i32 {
    if !delta_px.is_finite() || delta_px.abs() < 1.0 {
        return 0;
    }
    let count = (delta_px.abs() / NOTCH_PX).ceil().min(MAX_NOTCHES) as i32;
    if delta_px > 0.0 {
        count
    } else {
        -count
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rounds_pixels_up_to_notches_and_clamps() {
        for (px, notches) in [
            (0.0, 0),
            (0.5, 0),
            (24.0, 1),
            (-120.0, -1),
            (121.0, 2),
            (240.0, 2),
            (1e20, 20),
            (-1e20, -20),
            (f64::NAN, 0),
            (f64::INFINITY, 0),
            (f64::NEG_INFINITY, 0),
        ] {
            assert_eq!(scroll_notches(px), notches, "{px}");
        }
    }
}
