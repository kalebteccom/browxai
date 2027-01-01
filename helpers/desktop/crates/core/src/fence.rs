//! Last-moment guard-rail checks run inside the helper immediately before any
//! synthetic input event (RFC 0016 G5, G7, G8, D11, section 5.2).

use browxai_desktop_protocol::{DesktopForeground, DesktopHit, DesktopInputTarget};

use crate::{HelperError, HelperResult};

/// Default human-first pause in milliseconds (RFC 0016 G8 / D12).
pub const DEFAULT_HUMAN_IDLE_MS: u64 = 1500;

/// Maximum Unicode scalar values sent per text chunk before re-checking focus.
pub const TEXT_CHUNK_SIZE: usize = 32;

/// Environment variable that tunes the human-first pause (0 disables it).
pub const HUMAN_IDLE_ENV: &str = "BROWX_DESKTOP_HUMAN_IDLE_MS";

/// Parse `BROWX_DESKTOP_HUMAN_IDLE_MS` (default 1500 ms, 0 disables pause).
pub fn parse_human_idle_env(raw: Option<&str>) -> u64 {
    raw.and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(DEFAULT_HUMAN_IDLE_MS)
}

/// G5: check that the target process and window are currently frontmost.
/// Never reveals the identity of an unrelated frontmost app.
pub fn check_foreground(target: &DesktopInputTarget, fg: &DesktopForeground) -> HelperResult<()> {
    if target.pid == 0 || fg.pid == 0 {
        return Err(HelperError::not_frontmost(
            "no active foreground process could be verified, so the input was not sent.",
        ));
    }
    if fg.pid != target.pid {
        return Err(HelperError::not_frontmost(
            "another app is frontmost, so the input was not sent.",
        ));
    }
    let Some(focused_id) = fg.focused_window_id.as_deref() else {
        return Err(HelperError::not_frontmost(
            "the focused window could not be verified, so the input was not sent.",
        ));
    };
    if focused_id != target.window_id {
        return Err(HelperError::not_frontmost(
            "another window of the target app has the focus, so the input was not sent.",
        ));
    }
    Ok(())
}

/// G7: check that the screen point hits a window belonging to the target pid.
pub fn check_hit_test(target: &DesktopInputTarget, hit: &DesktopHit) -> HelperResult<()> {
    if target.pid == 0 || hit.pid == 0 {
        return Err(HelperError::point_not_in_target(
            "the point did not resolve to a valid target process, so the pointer event was not sent.",
        ));
    }
    if hit.pid == target.pid {
        return Ok(());
    }
    Err(HelperError::point_not_in_target(
        "the point belongs to another process, so the pointer event was not sent.",
    ))
}

/// G8: refuse input if the person moved the pointer or typed within `pause_ms`.
pub fn check_human_first(idle_ms: u64, pause_ms: u64) -> HelperResult<()> {
    if pause_ms == 0 || idle_ms >= pause_ms {
        return Ok(());
    }
    Err(HelperError::human_active(idle_ms, pause_ms))
}

/// Split `text` into UTF-8 slices of at most `max_chars` Unicode scalar values.
pub fn split_text_chunks(text: &str, max_chars: usize) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let limit = max_chars.max(1);
    let mut chunks = Vec::new();
    let mut start = 0;
    let mut count = 0;
    for (idx, _) in text.char_indices() {
        if count == limit {
            chunks.push(&text[start..idx]);
            start = idx;
            count = 0;
        }
        count += 1;
    }
    if start < text.len() {
        chunks.push(&text[start..]);
    }
    chunks
}

#[cfg(test)]
mod tests {
    use browxai_desktop_protocol::{
        DESKTOP_HUMAN_ACTIVE, DESKTOP_POINT_NOT_IN_TARGET, DESKTOP_TARGET_NOT_FRONTMOST,
    };

    use super::*;

    #[test]
    fn foreground_allows_matching_pid_and_window() {
        let target = DesktopInputTarget {
            pid: 10,
            window_id: "100".into(),
        };
        let fg = DesktopForeground {
            pid: 10,
            identity: Some("exe:/usr/bin/app".into()),
            focused_window_id: Some("100".into()),
        };
        assert!(check_foreground(&target, &fg).is_ok());
    }

    #[test]
    fn foreground_refuses_different_pid_or_window() {
        let target = DesktopInputTarget {
            pid: 10,
            window_id: "100".into(),
        };
        let other_app = DesktopForeground {
            pid: 20,
            identity: None,
            focused_window_id: Some("200".into()),
        };
        assert_eq!(
            check_foreground(&target, &other_app).unwrap_err().code,
            DESKTOP_TARGET_NOT_FRONTMOST
        );

        let other_win = DesktopForeground {
            pid: 10,
            identity: None,
            focused_window_id: Some("101".into()),
        };
        assert_eq!(
            check_foreground(&target, &other_win).unwrap_err().code,
            DESKTOP_TARGET_NOT_FRONTMOST
        );
    }

    #[test]
    fn hit_test_checks_pid() {
        let target = DesktopInputTarget {
            pid: 10,
            window_id: "100".into(),
        };
        assert!(check_hit_test(
            &target,
            &DesktopHit {
                pid: 10,
                window_id: Some("101".into()),
                role: None
            }
        )
        .is_ok());
        assert_eq!(
            check_hit_test(
                &target,
                &DesktopHit {
                    pid: 99,
                    window_id: Some("999".into()),
                    role: None
                }
            )
            .unwrap_err()
            .code,
            DESKTOP_POINT_NOT_IN_TARGET
        );
    }

    #[test]
    fn foreground_rejects_zero_pid_and_missing_focused_window() {
        let zero_target = DesktopInputTarget {
            pid: 0,
            window_id: "100".into(),
        };
        let zero_fg = DesktopForeground {
            pid: 0,
            identity: None,
            focused_window_id: Some("100".into()),
        };
        assert_eq!(
            check_foreground(&zero_target, &zero_fg).unwrap_err().code,
            DESKTOP_TARGET_NOT_FRONTMOST
        );

        let target = DesktopInputTarget {
            pid: 10,
            window_id: "100".into(),
        };
        let fg_zero = DesktopForeground {
            pid: 0,
            identity: None,
            focused_window_id: Some("100".into()),
        };
        assert_eq!(
            check_foreground(&target, &fg_zero).unwrap_err().code,
            DESKTOP_TARGET_NOT_FRONTMOST
        );

        let fg_no_window = DesktopForeground {
            pid: 10,
            identity: None,
            focused_window_id: None,
        };
        assert_eq!(
            check_foreground(&target, &fg_no_window).unwrap_err().code,
            DESKTOP_TARGET_NOT_FRONTMOST
        );
    }

    #[test]
    fn hit_test_rejects_zero_pid() {
        let target = DesktopInputTarget {
            pid: 10,
            window_id: "100".into(),
        };
        assert_eq!(
            check_hit_test(
                &target,
                &DesktopHit {
                    pid: 0,
                    window_id: None,
                    role: None,
                }
            )
            .unwrap_err()
            .code,
            DESKTOP_POINT_NOT_IN_TARGET
        );

        let zero_target = DesktopInputTarget {
            pid: 0,
            window_id: "100".into(),
        };
        assert_eq!(
            check_hit_test(
                &zero_target,
                &DesktopHit {
                    pid: 0,
                    window_id: None,
                    role: None,
                }
            )
            .unwrap_err()
            .code,
            DESKTOP_POINT_NOT_IN_TARGET
        );
    }

    #[test]
    fn human_first_honors_zero_and_threshold() {
        assert!(check_human_first(10, 0).is_ok());
        assert!(check_human_first(1500, 1500).is_ok());
        assert_eq!(
            check_human_first(250, 1500).unwrap_err().code,
            DESKTOP_HUMAN_ACTIVE
        );
    }

    #[test]
    fn text_chunks_split_by_unicode_scalar_count() {
        assert!(split_text_chunks("", 32).is_empty());
        let s = "a".repeat(70);
        let chunks = split_text_chunks(&s, 32);
        assert_eq!(chunks.len(), 3);
        assert_eq!(chunks[0].chars().count(), 32);
        assert_eq!(chunks[1].chars().count(), 32);
        assert_eq!(chunks[2].chars().count(), 6);
    }
}
