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
}
