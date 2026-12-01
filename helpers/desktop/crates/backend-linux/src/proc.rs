//! Linux process identity (`exe:` from `/proc/<pid>/exe`) and OS release info.

use std::fs;
use std::path::Path;

/// Resolve a process's canonical executable identity in the RFC 0016 section 2.1
/// allowlist form: `exe:<absolute path of /proc/<pid>/exe>`.
pub fn identity_for_pid(pid: u32) -> Option<String> {
    let link = format!("/proc/{pid}/exe");
    let target = fs::read_link(Path::new(&link)).ok()?;
    let path_str = target.to_str()?;
    // Linux appends " (deleted)" if the binary was replaced after launch;
    // reject uncanonical or non-absolute paths.
    if !path_str.starts_with('/') {
        return None;
    }
    Some(format!("exe:{path_str}"))
}

/// Read a human-readable OS version line from `/etc/os-release`.
pub fn os_version() -> String {
    if let Ok(content) = fs::read_to_string("/etc/os-release") {
        if let Some(pretty) = parse_pretty_name(&content) {
            return pretty;
        }
    }
    "linux".to_string()
}

pub fn parse_pretty_name(content: &str) -> Option<String> {
    for line in content.lines() {
        if let Some(rest) = line.strip_prefix("PRETTY_NAME=") {
            let trimmed = rest.trim().trim_matches('"');
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

/// Returns true when a Linux executable path or `exe:` identity belongs to a
/// protected system authentication, lock-screen, or portal prompt surface
/// (RFC 0016 G9: never acted on, never captured, not overridable).
pub fn is_protected_linux_system_surface(identity_or_path: &str) -> bool {
    let raw = identity_or_path
        .strip_prefix("exe:")
        .unwrap_or(identity_or_path)
        .trim();
    // Linux appends " (deleted)" to /proc/<pid>/exe when a binary is upgraded in place.
    let raw = raw.strip_suffix(" (deleted)").unwrap_or(raw);
    let base = Path::new(raw)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    if base.is_empty() {
        return false;
    }
    base.starts_with("xdg-desktop-portal")
        || base.starts_with("polkit")
        || base.starts_with("pinentry")
        || matches!(
            base.as_str(),
            "gcr-prompter"
                | "gnome-screensaver"
                | "kscreenlocker_greet"
                | "swaylock"
                | "gtklock"
                | "xfce4-screensaver"
                | "mate-screensaver"
                | "lxqt-policykit-agent"
        )
}

/// Check `/proc/<pid>/exe` directly (including upgraded-in-place `" (deleted)"`
/// targets) to determine whether `pid` is a G9 protected Linux system surface.
pub fn is_protected_pid(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    let link = format!("/proc/{pid}/exe");
    let Ok(target) = fs::read_link(Path::new(&link)) else {
        return false;
    };
    is_protected_linux_system_surface(&target.to_string_lossy())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_pretty_name_from_os_release() {
        let sample = "NAME=\"Debian GNU/Linux\"\nPRETTY_NAME=\"Debian GNU/Linux 12 (bookworm)\"\n";
        assert_eq!(
            parse_pretty_name(sample).as_deref(),
            Some("Debian GNU/Linux 12 (bookworm)")
        );
    }

    #[test]
    fn identifies_protected_linux_system_surfaces() {
        assert!(is_protected_linux_system_surface(
            "exe:/usr/libexec/xdg-desktop-portal-gnome"
        ));
        assert!(is_protected_linux_system_surface(
            "exe:/usr/lib/polkit-gnome/polkit-gnome-authentication-agent-1"
        ));
        assert!(is_protected_linux_system_surface("/usr/bin/pinentry-gtk-2"));
        assert!(is_protected_linux_system_surface("exe:/usr/bin/swaylock"));
        assert!(is_protected_linux_system_surface(
            "/usr/bin/swaylock (deleted)"
        ));
        assert!(is_protected_linux_system_surface(
            "exe:/usr/bin/gcr-prompter (deleted)"
        ));
        assert!(!is_protected_linux_system_surface("exe:/usr/bin/gedit"));
        assert!(!is_protected_linux_system_surface(""));
    }
}
